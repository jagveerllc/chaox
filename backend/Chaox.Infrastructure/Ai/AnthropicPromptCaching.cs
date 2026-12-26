using Anthropic.Models.Messages;
using Microsoft.Extensions.AI;

namespace Chaox.Infrastructure.Ai;

/// <summary>
/// Anthropic prompt caching for the requests through the <c>anthropic</c> provider's chat client (Anthropic caches only
/// what a request marks; OpenAI-compatible servers and Gemini cache prefixes on their own). Two breakpoints:
/// <list type="bullet">
///   <item>after the system message, so the tool definitions and the system prompt (the runtime's guide, about 15 KB)
///   are read from the cache by every later call within five minutes, in this turn or the next one;</item>
///   <item>with <paramref name="cacheConversation"/>, after the request's last message: each call of an agent turn
///   writes the conversation so far, and the next call, which repeats it and adds the answer and the tool results,
///   reads it back.</item>
/// </list>
/// Both are block markers, which every server that speaks the Messages API (a gateway at <c>Ai:BaseUrl</c>) accepts,
/// rather than the newer top-level field. Cached tokens are still input tokens (<see cref="UsageDetails.InputTokenCount"/>
/// includes them, and <see cref="UsageDetails.CachedInputTokenCount"/> says how many were read from the cache: they count
/// at the model's <c>CachedInputMultiplier</c>). The caller's messages are never changed: marked copies are sent.
/// </summary>
public sealed class AnthropicPromptCaching(IChatClient inner, bool cacheConversation) : DelegatingChatClient(inner)
{
    /// <summary>Whether requests also mark their last message (the agent's client), not only the system message.</summary>
    public bool CachesConversation => cacheConversation;

    /// <summary>The SDK's chat client this one sends through.</summary>
    public IChatClient Sdk => InnerClient;

    public override Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null,
        CancellationToken cancellationToken = default) =>
        base.GetResponseAsync(Marked(messages, cacheConversation), options, cancellationToken);

    public override IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(IEnumerable<ChatMessage> messages,
        ChatOptions? options = null, CancellationToken cancellationToken = default) =>
        base.GetStreamingResponseAsync(Marked(messages, cacheConversation), options, cancellationToken);

    /// <summary>
    /// The messages, with the last text of the leading system messages and, with <paramref name="conversation"/>, the
    /// last text or tool result of the last message replaced by copies that carry a cache breakpoint. Everything else
    /// is the caller's own object.
    /// </summary>
    public static List<ChatMessage> Marked(IEnumerable<ChatMessage> messages, bool conversation)
    {
        var list = messages.ToList();
        var system = 0;
        while (system < list.Count && list[system].Role == ChatRole.System)
            system++;
        for (var m = system - 1; m >= 0; m--)
            if (TryMark(list, m))
                break;
        if (conversation && list.Count > system)
            TryMark(list, list.Count - 1);
        return list;
    }

    private static bool TryMark(List<ChatMessage> list, int m)
    {
        var contents = list[m].Contents;
        for (var index = contents.Count - 1; index >= 0; index--)
        {
            if (MarkedCopy(contents[index]) is not { } copy)
                continue;
            var message = list[m].Clone();
            message.Contents = new List<AIContent>(contents) { [index] = copy };
            list[m] = message;
            return true;
        }
        return false;
    }

    private static AIContent? MarkedCopy(AIContent content)
    {
        AIContent? copy = content switch
        {
            TextContent text when !string.IsNullOrEmpty(text.Text) => new TextContent(text.Text),
            FunctionResultContent result => new FunctionResultContent(result.CallId, result.Result) { Exception = result.Exception },
            _ => null
        };
        if (copy is null)
            return null;
        copy.AdditionalProperties = content.AdditionalProperties?.Clone();
        return copy.WithCacheControl(new CacheControlEphemeral());
    }
}
