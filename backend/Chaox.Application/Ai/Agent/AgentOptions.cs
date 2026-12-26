using Microsoft.Extensions.Options;

namespace Chaox.Application.Ai.Agent;

/// <summary>
/// The <c>Ai:Agent</c> section: what one turn of the in-app agent (one message from the person) may use.
/// </summary>
public sealed class AgentOptions
{
    public const string SectionName = "Ai:Agent";

    /// <summary>Tool calls one model answer may make; the rest aren't made and the model is told so.</summary>
    public const int MaxToolCallsPerAnswer = 6;

    /// <summary>Model calls per turn. Each is metered (<c>ai_tokens</c>); at the limit the turn ends.</summary>
    public int MaxModelCalls { get; set; } = 12;

    /// <summary>
    /// Upper bound on generated tokens per model call, a model's thinking included. Writing a simulation took Gemini Helium
    /// up to 8,000 tokens of thinking before 2,000 of code (see <c>eval/results</c>), so a small limit cuts code off.
    /// </summary>
    public int MaxOutputTokens { get; set; } = 32_768;

    /// <summary>The most steps an agent test run (a quick run) may take; longer requests are cut to it.</summary>
    public int MaxRunSteps { get; set; } = 2000;

    /// <summary>Wall time per turn, model calls and runs together. At the limit the turn ends and its runs and sweeps are cancelled.</summary>
    public int TimeBudgetSeconds { get; set; } = 300;

    /// <summary>Tool calls per turn (<c>propose_code</c> aside); calls past it aren't made and the model is told so.</summary>
    public int MaxToolCalls { get; set; } = 24;

    /// <summary>
    /// Runs (points × seeds) the sweeps of one turn may start together; a sweep that would pass it is refused before it
    /// starts. Sweeps outlive a turn that finishes, so this bounds what text the model reads (a fork's code, a data file)
    /// can make it spend in one turn. The workspace's <c>max_sweep_runs</c> applies too.
    /// </summary>
    public int MaxSweepRuns { get; set; } = 50;
}

public sealed class AgentOptionsValidator : IValidateOptions<AgentOptions>
{
    public ValidateOptionsResult Validate(string? name, AgentOptions options)
    {
        var failures = new List<string>();
        if (options.MaxModelCalls is < 1 or > 100)
            failures.Add("Ai:Agent:MaxModelCalls must be 1 to 100.");
        if (options.MaxOutputTokens < 1)
            failures.Add("Ai:Agent:MaxOutputTokens must be at least 1.");
        if (options.MaxRunSteps is < 1 or > 1_000_000)
            failures.Add("Ai:Agent:MaxRunSteps must be 1 to 1000000.");
        if (options.TimeBudgetSeconds is < 30 or > 3600)
            failures.Add("Ai:Agent:TimeBudgetSeconds must be 30 to 3600.");
        if (options.MaxToolCalls is < 1 or > 200)
            failures.Add("Ai:Agent:MaxToolCalls must be 1 to 200.");
        if (options.MaxSweepRuns is < 1 or > 100_000)
            failures.Add("Ai:Agent:MaxSweepRuns must be 1 to 100000.");
        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }
}
