using System.Text.Json.Serialization;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Ai.Agent;

/// <summary>
/// What a turn reports as it goes (docs/CONTRACTS.md, "AI agent API"). <see cref="Name"/> is the event's name; the rest is
/// its data. A turn that fails throws a <see cref="ProblemException"/> instead.
/// </summary>
public abstract record AgentEvent([property: JsonIgnore] string Name);

/// <summary>A piece of the assistant's text.</summary>
public sealed record AgentTextEvent(string Delta) : AgentEvent("text");

/// <summary>
/// A tool call: <c>started</c>, then <c>ok</c> or <c>error</c> with the same <see cref="Id"/>. <see cref="Summary"/> is a
/// short line for people ("checked ✓", "ran 600 steps: prey 300 → 0 at t = 40").
/// </summary>
public sealed record AgentStepEvent(string Id, string Tool, string Status, string Summary) : AgentEvent("step")
{
    public AgentSweepPlan? ProposedSweep { get; init; }
    public IReadOnlyList<AgentObservation>? Evidence { get; init; }

    public const string Started = "started";
    public const string Ok = "ok";
    public const string Failed = "error";
}

/// <summary>A measurement verified against a recording. No signed file or data links.</summary>
public sealed record AgentObservation(string Label, string Url);

/// <summary>The latest run the agent started: once when it is created, again when it has ended.</summary>
public sealed record AgentRunEvent(Guid RunId, string Status) : AgentEvent("run");

/// <summary>
/// Code for the editor (from <c>propose_code</c>, or the last code the agent tried when a limit ended the turn).
/// <see cref="Verified"/>: <c>ran</c> (this exact code passed a check and a run that didn't fail, in this turn),
/// <c>checked</c> (it passed a check) or <c>none</c>.
/// </summary>
public sealed record AgentCodeEvent(string Source, string Explanation, string Verified, bool Final) : AgentEvent("code");

/// <summary>
/// The tokens the turn has used so far, over its model calls: the provider's (<see cref="PromptTokens"/>,
/// <see cref="CompletionTokens"/>) and what they count as (<see cref="AiTokens"/>: times the model's usage multiplier,
/// <c>Ai:Models</c>), and the model that answered (<see cref="Model"/>).
/// </summary>
public sealed record AgentUsageEvent(long PromptTokens, long CompletionTokens, int ModelCalls) : AgentEvent("usage")
{
    public string? Model { get; init; }

    public long AiTokens { get; init; }
}

/// <summary>The turn ended: <see cref="Reason"/> is one of <see cref="AgentDoneReasons"/>.</summary>
public sealed record AgentDoneEvent(string Reason) : AgentEvent("done");

public static class AgentDoneReasons
{
    /// <summary>The agent handed over code (<c>propose_code</c>).</summary>
    public const string Code = "code";

    /// <summary>The agent answered in text without code.</summary>
    public const string Answer = "answer";

    /// <summary><c>Ai:Agent:MaxModelCalls</c> ended the turn.</summary>
    public const string MaxModelCalls = "max-model-calls";

    /// <summary><c>Ai:Agent:TimeBudgetSeconds</c> ended the turn.</summary>
    public const string TimeBudget = "time-budget";

    /// <summary>The model's last answer reached <c>Ai:Agent:MaxOutputTokens</c> and stops in the middle.</summary>
    public const string OutputLimit = "output-limit";
}
