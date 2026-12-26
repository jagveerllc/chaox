using System.Runtime.CompilerServices;
using Microsoft.Extensions.AI;

namespace Chaox.Infrastructure.Ai;

/// <summary>
/// Gemini's token usage in Microsoft.Extensions.AI's terms, where the output counts the model's thinking and the input
/// the whole prompt. Google.GenAI's chat client reports Gemini's <c>thoughtsTokenCount</c> as
/// <see cref="UsageDetails.ReasoningTokenCount"/> beside <see cref="UsageDetails.OutputTokenCount"/>
/// (<c>candidatesTokenCount</c>), and <c>toolUsePromptTokenCount</c> only in <see cref="UsageDetails.AdditionalCounts"/>;
/// Gemini bills both (thinking as output). This client adds them in, so the agent and runs meter them like every
/// other provider's tokens. The cached part (<c>cachedContentTokenCount</c>) is already inside the input.
/// </summary>
public sealed class GeminiUsage(IChatClient inner) : DelegatingChatClient(inner)
{
    /// <summary>Where Google.GenAI puts <c>toolUsePromptTokenCount</c>.</summary>
    public const string ToolUsePromptKey = "ToolUsePromptTokenCount";

    /// <summary>The SDK's chat client this one asks.</summary>
    public IChatClient Sdk => InnerClient;

    public override async Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        var response = await base.GetResponseAsync(messages, options, cancellationToken);
        if (response.Usage is { } usage)
            response.Usage = Counted(usage);
        foreach (var message in response.Messages)
            CountIn(message.Contents);
        return response;
    }

    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(IEnumerable<ChatMessage> messages,
        ChatOptions? options = null, [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        await foreach (var update in base.GetStreamingResponseAsync(messages, options, cancellationToken))
        {
            CountIn(update.Contents);
            yield return update;
        }
    }

    /// <summary>
    /// <paramref name="usage"/> with the thinking inside the output and the tool-use prompt inside the input. A total that
    /// can't hold them on top says the client counted them already (a later SDK): then <paramref name="usage"/> as it is.
    /// </summary>
    public static UsageDetails Counted(UsageDetails usage)
    {
        var thinking = Math.Max(0, usage.ReasoningTokenCount ?? 0);
        var toolUse = usage.AdditionalCounts is { } counts && counts.TryGetValue(ToolUsePromptKey, out var t) ? Math.Max(0, t) : 0;
        if (thinking == 0 && toolUse == 0)
            return usage;
        if (usage.TotalTokenCount is { } total && (usage.InputTokenCount ?? 0) + (usage.OutputTokenCount ?? 0) + thinking + toolUse > total)
            return usage;
        return new UsageDetails
        {
            InputTokenCount = toolUse == 0 ? usage.InputTokenCount : (usage.InputTokenCount ?? 0) + toolUse,
            CachedInputTokenCount = usage.CachedInputTokenCount,
            OutputTokenCount = thinking == 0 ? usage.OutputTokenCount : (usage.OutputTokenCount ?? 0) + thinking,
            ReasoningTokenCount = usage.ReasoningTokenCount,
            TotalTokenCount = usage.TotalTokenCount,
            AdditionalCounts = usage.AdditionalCounts
        };
    }

    private static void CountIn(IList<AIContent> contents)
    {
        foreach (var content in contents)
        {
            if (content is UsageContent reported)
                reported.Details = Counted(reported.Details);
        }
    }
}
