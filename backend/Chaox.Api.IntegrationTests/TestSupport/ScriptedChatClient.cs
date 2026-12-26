using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Extensions.AI;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// A model that follows a script: model call <c>n</c> (1-based) answers with what the script returns for it, given the
/// messages it was sent. Each call's messages and options are recorded. Answers are streamed as updates, tool calls with
/// their arguments as JSON elements (as the provider SDKs parse them).
/// </summary>
public sealed class ScriptedChatClient(Func<ScriptedChatClient.Turn, Task<IReadOnlyList<AIContent>>> script) : IChatClient
{
    public ScriptedChatClient(params Func<Turn, IReadOnlyList<AIContent>>[] answers)
        : this(turn => Task.FromResult(turn.Call <= answers.Length
            ? answers[turn.Call - 1](turn)
            : (IReadOnlyList<AIContent>)[new TextContent("(the script ended)")]))
    {
    }

    /// <summary>A model call: its number and what it was sent.</summary>
    public sealed record Turn(int Call, IReadOnlyList<ChatMessage> Messages, ChatOptions? Options, CancellationToken CancellationToken)
    {
        /// <summary>The results of the tool calls the model made last, by tool call id.</summary>
        public IReadOnlyList<FunctionResultContent> LastResults =>
            Messages.LastOrDefault(m => m.Role == ChatRole.Tool)?.Contents.OfType<FunctionResultContent>().ToList() ?? [];

        public JsonElement LastResult => (JsonElement)LastResults[^1].Result!;
    }

    public ConcurrentQueue<Turn> Calls { get; } = new();

    private int _calls;

    public static AIContent Text(string text) => new TextContent(text);

    public static AIContent Call(string name, object? arguments = null, string? id = null)
    {
        var element = JsonSerializer.SerializeToElement(arguments ?? new { });
        var args = element.EnumerateObject().ToDictionary(p => p.Name, p => (object?)p.Value.Clone());
        return new FunctionCallContent(id ?? $"call-{Guid.NewGuid():N}"[..13], name, args);
    }

    public static AIContent Tokens(long prompt, long completion) =>
        new UsageContent(new UsageDetails { InputTokenCount = prompt, OutputTokenCount = completion });

    /// <summary>The answer stops in the middle: it reached the output limit.</summary>
    public static AIContent CutOff() => new CutOffContent();

    private sealed class CutOffContent : AIContent;

    /// <summary>The stream breaks off here with <paramref name="exception"/> (what came before it was streamed).</summary>
    public static AIContent Fail(Exception exception) => new FailContent(exception);

    private sealed class FailContent(Exception exception) : AIContent
    {
        public Exception Exception { get; } = exception;
    }

    public Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null, CancellationToken cancellationToken = default) =>
        GetStreamingResponseAsync(messages, options, cancellationToken).ToChatResponseAsync(cancellationToken);

    public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages, ChatOptions? options = null, [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        var turn = new Turn(Interlocked.Increment(ref _calls), messages.Select(m => m.Clone()).ToList(), options, cancellationToken);
        Calls.Enqueue(turn);
        var answer = await script(turn);
        var messageId = $"msg-{turn.Call}";
        foreach (var part in answer)
        {
            await Task.Yield();
            cancellationToken.ThrowIfCancellationRequested();
            if (part is FailContent fail)
                throw fail.Exception;
            yield return part is CutOffContent
                ? new ChatResponseUpdate(ChatRole.Assistant, []) { MessageId = messageId, FinishReason = ChatFinishReason.Length }
                : new ChatResponseUpdate(ChatRole.Assistant, [part]) { MessageId = messageId };
        }
    }

    public object? GetService(Type serviceType, object? serviceKey = null) => null;

    public void Dispose()
    {
    }
}

/// <summary>A server-sent event of an agent turn.</summary>
public sealed record SseEvent(string Name, JsonElement Data)
{
    public string Str(string property) => Data.GetProperty(property).GetString()!;

    /// <summary>Every event in <paramref name="body"/> (comments skipped).</summary>
    public static List<SseEvent> Parse(string body)
    {
        var events = new List<SseEvent>();
        foreach (var block in body.Replace("\r\n", "\n").Split("\n\n", StringSplitOptions.RemoveEmptyEntries))
        {
            string? name = null;
            var data = new List<string>();
            foreach (var line in block.Split('\n'))
            {
                if (line.StartsWith("event: ", StringComparison.Ordinal))
                    name = line[7..];
                else if (line.StartsWith("data: ", StringComparison.Ordinal))
                    data.Add(line[6..]);
            }
            if (name is not null)
                events.Add(new SseEvent(name, JsonDocument.Parse(string.Join('\n', data)).RootElement.Clone()));
        }
        return events;
    }
}
