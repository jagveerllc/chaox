using Chaox.Application.Runs.Llm;
using Microsoft.Extensions.AI;

namespace Chaox.Infrastructure.Ai;

/// <summary>
/// A simulation's calls to Gemini. Gemini thinks before it answers and stops at the output limit wherever it is, so with the
/// limit a simulation asks for (<c>cx.llm(max_tokens=120)</c>) it often stopped before the first word. A simulation means
/// its answer: this client asks for little thinking and adds room for it. What is used is counted like any output
/// (<see cref="GeminiUsage"/>). The runtime's own client does the same (<c>_llm_providers.py</c>).
/// </summary>
public sealed class GeminiThinking(IChatClient inner) : DelegatingChatClient(inner)
{
    /// <summary>Tokens for the thinking, on top of the answer's.</summary>
    public const int Tokens = LlmOptions.GeminiThinkingTokens;

    public override Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        options = options?.Clone() ?? new ChatOptions();
        options.MaxOutputTokens += Tokens;
        options.Reasoning = new ReasoningOptions { Effort = ReasoningEffort.Low };
        return base.GetResponseAsync(messages, options, cancellationToken);
    }
}
