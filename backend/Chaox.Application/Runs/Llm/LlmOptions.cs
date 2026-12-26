using System.Text.RegularExpressions;
using Jagveer.Platform.Runtime.Ai;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Llm;

/// <summary>
/// The <c>Ai:Llm</c> section: whether server runs may call the model (<c>cx.llm()</c>, <c>cx.llm_batch()</c>) and the
/// caps per run. Calls are metered as <c>ai_tokens</c> against the run's workspace, which needs the <c>ai</c> feature.
/// </summary>
public sealed class LlmOptions
{
    /// <summary>Extra output authorized on every Gemini and Vertex call, including a one-token answer.</summary>
    public const int GeminiThinkingTokens = 4096;

    public const string SectionName = "Ai:Llm";

    /// <summary>
    /// How long the cloudrunner waits for the answer to one batch (its <c>LLMTimeout</c>, in
    /// <c>cloudrunner/internal/runs/llm.go</c>).
    /// </summary>
    public const int CloudRunnerBatchSeconds = 300;

    /// <summary>
    /// The part of <see cref="CloudRunnerBatchSeconds"/> the model calls may not use: what a batch spends besides them.
    /// Admitting it holds its tokens with the usage meter (a call to Accounts of up to 5 seconds, and one more when it is
    /// busy), and the API reads the run, counts what the batch used and sends the answer back.
    /// </summary>
    public const int BatchHeadroomSeconds = 30;

    /// <summary>
    /// What the model calls of one batch may take: a batch of <see cref="RunLlmCommandValidator.MaxPrompts"/>
    /// prompts, <see cref="MaxConcurrency"/> at a time and each within <see cref="TimeoutSeconds"/>, must answer within it
    /// (the chart's <c>validate.yaml</c> checks the same).
    /// </summary>
    public const int BatchBudgetSeconds = CloudRunnerBatchSeconds - BatchHeadroomSeconds;

    /// <summary>Off unless the operator turns it on (and <c>Ai:Provider</c> isn't <c>none</c>).</summary>
    public bool Enabled { get; set; }

    /// <summary>The model runs call; empty uses <c>Ai:Model</c>. A small, fast model suits agents that decide each step.</summary>
    public string? Model { get; set; }

    /// <summary>Model calls one run may make (every prompt of a batch, and a schema's retry, is one).</summary>
    public int MaxCallsPerRun { get; set; } = 2000;

    /// <summary>Tokens (input and output) one run may use.</summary>
    public int MaxTokensPerRun { get; set; } = 500_000;

    /// <summary>
    /// The most output tokens one call may ask for; a larger <c>max_tokens</c> is cut to it. What Gemini thinks before it
    /// answers comes on top.
    /// </summary>
    public int MaxOutputTokensPerCall { get; set; } = 1024;

    /// <summary>Prompts of one batch in flight at once (a run sends one batch at a time).</summary>
    public int MaxConcurrency { get; set; } = 16;

    /// <summary>How long one model call may take before it fails with <c>timeout</c>.</summary>
    public int TimeoutSeconds { get; set; } = 60;

    /// <summary>
    /// The <c>ai_tokens</c> reserved at a time: at a run's first call, and again whenever its use would pass what is
    /// held (a block covers at least the batch at hand), within <see cref="MaxTokensPerRun"/>.
    /// </summary>
    public int ReserveTokens { get; set; } = 50_000;
}

/// <summary>Fails startup on limits out of range, and on a batch that couldn't answer within the cloudrunner's wait.</summary>
public sealed partial class LlmOptionsValidator(IOptions<AiOptions> provider) : IValidateOptions<LlmOptions>
{
    public ValidateOptionsResult Validate(string? name, LlmOptions options)
    {
        var failures = new List<string>();
        if (options.Model is { Length: > 0 } model)
        {
            var ai = provider.Value;
            if (!ModelId().IsMatch(model) ||
                model != ai.Model?.Trim() && !ai.Models.Any(entry => entry.Id.Trim() == model))
                failures.Add("Ai:Llm:Model must match Ai:Model or an Ai:Models identifier exactly, including case.");
        }
        if (options.MaxCallsPerRun is < 1 or > 1_000_000)
            failures.Add("Ai:Llm:MaxCallsPerRun must be 1 to 1000000.");
        if (options.MaxTokensPerRun is < 1)
            failures.Add("Ai:Llm:MaxTokensPerRun must be at least 1.");
        if (options.MaxOutputTokensPerCall is < 1 or > 16_384)
            failures.Add("Ai:Llm:MaxOutputTokensPerCall must be 1 to 16384.");
        if (options.MaxConcurrency is < 1 or > 64)
            failures.Add("Ai:Llm:MaxConcurrency must be 1 to 64.");
        if (options.TimeoutSeconds is < 1 or > 120)
            failures.Add($"Ai:Llm:TimeoutSeconds must be 1 to 120 (a batch must answer within the cloudrunner's {LlmOptions.CloudRunnerBatchSeconds} seconds).");
        else if (options.MaxConcurrency is >= 1 and <= 64)
        {
            // A full batch runs its prompts MaxConcurrency at a time, each for up to TimeoutSeconds, and must leave the
            // cloudrunner's wait some headroom for the rest of the request.
            const int prompts = RunLlmCommandValidator.MaxPrompts;
            const int budget = LlmOptions.BatchBudgetSeconds;
            var rounds = (prompts + options.MaxConcurrency - 1) / options.MaxConcurrency;
            if (rounds * options.TimeoutSeconds > budget)
                failures.Add(
                    $"Ai:Llm:TimeoutSeconds ({options.TimeoutSeconds}) and Ai:Llm:MaxConcurrency ({options.MaxConcurrency}) let a batch of {prompts} " +
                    $"prompts take up to {rounds} x {options.TimeoutSeconds} = {rounds * options.TimeoutSeconds} seconds, more than the {budget} " +
                    $"seconds its model calls may take ({LlmOptions.CloudRunnerBatchSeconds} the cloudrunner waits, less " +
                    $"{LlmOptions.BatchHeadroomSeconds} for the rest of the request). Lower Ai:Llm:TimeoutSeconds to at most " +
                    $"{budget / rounds}, or raise Ai:Llm:MaxConcurrency.");
        }
        if (options.ReserveTokens is < 1)
            failures.Add("Ai:Llm:ReserveTokens must be at least 1.");
        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }

    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}\z")]
    private static partial Regex ModelId();
}
