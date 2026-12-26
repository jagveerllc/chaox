using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Chaox.Application.Ai;
using Chaox.Application.Entitlements;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Ai;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Llm;

/// <summary>
/// One batch of a server run's <c>cx.llm()</c> prompts (C18), from the cloudrunner (signed; the run id is the task's
/// own): prompts that share the system text, the output cap, the temperature, the schema (the JSON schema the model
/// is asked to answer in, where the provider takes one; the system text holds it too, and the runtime checks the answer)
/// and the model (<see cref="Model"/>: one the server offers, or null for <c>Ai:Llm:Model</c>).
/// </summary>
public sealed record RunLlmCommand(
    Guid RunId, string? System, int MaxTokens, double? Temperature, IReadOnlyList<string> Prompts, JsonElement? Schema = null,
    string? Model = null)
    : IRequest<RunLlmAnswer>;

/// <summary>One prompt's answer: its text, or an error with cx.LLMError's code.</summary>
public sealed record RunLlmResult(string? Text, string? Model, long InputTokens, long OutputTokens, RunLlmItemError? Error)
{
    /// <summary>Something the run's log should say about this answer.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Note { get; init; }

    public static RunLlmResult Failed(string code, string message) => new(null, null, 0, 0, new RunLlmItemError(code, message));
}

public sealed record RunLlmItemError(string Code, string Message);

/// <summary>The answers, one per prompt, in order.</summary>
public sealed record RunLlmAnswer(IReadOnlyList<RunLlmResult> Results);

public sealed class RunLlmCommandValidator : AbstractValidator<RunLlmCommand>
{
    /// <summary>Prompts per batch (the runtime and the cloudrunner split longer lists).</summary>
    public const int MaxPrompts = 64;

    /// <summary>Characters (code points, <see cref="LlmText.CodePoints"/>) per prompt and in the system text.</summary>
    public const int MaxTextChars = 32_000;

    /// <summary>The schema's size as compact UTF-8 JSON (the run worker's and the cloudrunner's cap).</summary>
    public const int MaxSchemaBytes = 32 * 1024;

    public RunLlmCommandValidator()
    {
        RuleFor(x => x.Prompts).NotNull().Must(p => p.Count is >= 1 and <= MaxPrompts)
            .WithMessage($"'Prompts' must have 1 to {MaxPrompts} prompts.");
        RuleForEach(x => x.Prompts).NotNull().Must(WithinLimit)
            .WithMessage($"Each prompt must be at most {MaxTextChars} characters.");
        RuleFor(x => x.System).Must(s => s is null || WithinLimit(s))
            .WithMessage($"'System' must be at most {MaxTextChars} characters.");
        RuleFor(x => x.MaxTokens).InclusiveBetween(1, 16_384);
        RuleFor(x => x.Temperature).InclusiveBetween(0, 2).When(x => x.Temperature is not null);
        RuleFor(x => x.Schema).Must(s => s is not { } schema || (schema.ValueKind == JsonValueKind.Object && SchemaBytes(schema) <= MaxSchemaBytes))
            .WithMessage($"'Schema' must be a JSON object of at most {MaxSchemaBytes} bytes.");
    }

    private static int SchemaBytes(JsonElement schema) => JsonSerializer.SerializeToUtf8Bytes(schema).Length;

    // A text has at most as many code points as UTF-16 units, so only a longer one needs counting.
    private static bool WithinLimit(string text) => text.Length <= MaxTextChars || LlmText.CodePoints(text) <= MaxTextChars;
}

/// <summary>
/// Lengths of a run's model texts as the rest of the path counts them: in code points, like the runtime's and the
/// worker's <c>len(str)</c> and the cloudrunner's <c>utf8.RuneCountInString</c>, not UTF-16 units
/// (<see cref="string.Length"/>), in which an emoji or another character past U+FFFF counts twice.
/// </summary>
public static class LlmText
{
    /// <summary>
    /// The code points in <paramref name="text"/>: a surrogate pair is one, and so is a lone surrogate (the cloudrunner
    /// forwards valid UTF-8 only, so none arrives from it).
    /// </summary>
    public static int CodePoints(string text)
    {
        var count = text.Length;
        for (var i = 0; i < text.Length - 1; i++)
        {
            if (char.IsHighSurrogate(text[i]) && char.IsLowSurrogate(text[i + 1]))
            {
                count--;
                i++;
            }
        }
        return count;
    }
}

/// <summary>
/// Answers a run's batch: the run must be a server run that hasn't ended, the server must have AI with
/// <c>Ai:Llm:Enabled</c>, and its workspace the <c>ai</c> feature. The batch is admitted within the run's caps and its
/// <c>ai_tokens</c> held (<see cref="RunLlmMetering"/>, its tokens weighed by the model: <see cref="AiModel.Reserve"/>); then each prompt
/// goes to the model it names (an offered one) or <c>Ai:Llm:Model</c>, at most
/// <c>Ai:Llm:MaxConcurrency</c> at once and <c>Ai:Llm:TimeoutSeconds</c> each, with <c>max_tokens</c> cut to
/// <c>Ai:Llm:MaxOutputTokensPerCall</c>; and what the batch used is counted, whatever became of the request.
/// </summary>
/// <remarks>
/// Charging follows the in-app agent's: a call is charged what the provider reported, weighed by the model
/// (<see cref="AiModel.Weigh"/>: input, its cached part and output with thinking; else its text at four characters per
/// token as output); a call that failed, timed out or was stopped before it was answered is free.
/// </remarks>
public sealed class RunLlmCommandHandler(
    IRunRepository runs,
    IWorkspaceRepository workspaces,
    RunLlmMetering metering,
    IRunLlmModel model,
    IAiProviderErrors providerErrors,
    AiModels models,
    IOptions<AiOptions> ai,
    IOptions<LlmOptions> options,
    TimeProvider time,
    ILogger<RunLlmCommandHandler> logger) : IRequestHandler<RunLlmCommand, RunLlmAnswer>
{
    public async Task<RunLlmAnswer> Handle(RunLlmCommand request, CancellationToken cancellationToken)
    {
        var limits = options.Value;
        if (!models.Enabled || !limits.Enabled)
            throw new LlmRefusedException(
                "Model calls from runs are off on this server: an administrator can turn them on with Ai:Llm:Enabled (and an Ai:Provider).");

        var run = await runs.GetByIdAsync(request.RunId, cancellationToken)
                  ?? throw new RuleException(404, $"Run {request.RunId} not found.");
        if (!run.IsServerRun || run.Status.IsTerminal())
            throw new RunNotActiveException();
        var workspace = await workspaces.GetByIdAsync(run.WorkspaceId, cancellationToken) ?? throw new RunNotActiveException();
        if (workspace.IsDeleted)
            throw new RunNotActiveException();
        workspace.PlanAt(time).RequireAi();
        // An offered model (400 invalid-request, cx.LLMError "invalid", otherwise), else Ai:Llm:Model.
        var chosen = Choose(request.Model);

        var maxTokens = Math.Min(request.MaxTokens, limits.MaxOutputTokensPerCall);
        var prompts = request.Prompts
            .Select(p => new LlmPrompt(request.System, p, maxTokens, request.Temperature, chosen.Id, request.Schema))
            .ToList();
        var promptTokens = prompts.Select(p => (long)FallbackInputTokens(p)).ToList();
        // Admission and the workspace hold both cover the full output limit the provider receives.
        // Budget a token per UTF-8 byte of each user-controlled input, including any native schema.
        // This upper estimate is separate from the fallback for providers that omit usage data.
        var schemaBytes = request.Schema is { } schema ? JsonSerializer.SerializeToUtf8Bytes(schema).Length : 0;
        var commonBytes = Encoding.UTF8.GetByteCount(request.System ?? "") + schemaBytes;
        var thinking = ai.Value.Provider is AiProvider.Gemini or AiProvider.Vertex ? LlmOptions.GeminiThinkingTokens : 0;
        // Billing rounds each response up independently, including for fractional model weights.
        var estimate = request.Prompts.Sum(p => chosen.Reserve(
            (long)Encoding.UTF8.GetByteCount(p) + commonBytes, maxTokens + thinking));

        await metering.AdmitAsync(run, workspace, prompts.Count, estimate, cancellationToken);

        var results = new RunLlmResult[prompts.Count];
        long input = 0, output = 0, charged = 0;
        try
        {
            var parallel = new ParallelOptions { MaxDegreeOfParallelism = limits.MaxConcurrency, CancellationToken = cancellationToken };
            await Parallel.ForEachAsync(Enumerable.Range(0, prompts.Count), parallel, async (i, _) =>
            {
                var (result, used) = await CallAsync(run.Id, prompts[i], promptTokens[i], limits.TimeoutSeconds, cancellationToken);
                results[i] = result.Error is null ? result with { Model = result.Model ?? chosen.Id } : result;
                Interlocked.Add(ref input, used.Input);
                Interlocked.Add(ref output, used.Output);
                Interlocked.Add(ref charged, chosen.Weigh(used)!.Value);
            });
        }
        finally
        {
            await metering.CompleteAsync(run.Id, estimate, Interlocked.Read(ref input), Interlocked.Read(ref output),
                Interlocked.Read(ref charged));
        }
        return new RunLlmAnswer(results);
    }

    private static readonly AiUsage Nothing = new(0, 0, 0);

    /// <summary>
    /// The model a run asks: <c>Ai:Llm:Model</c> (else <c>Ai:Model</c>) when the call names none, or one that people may choose.
    /// </summary>
    private AiModel Choose(string? id)
    {
        var own = string.IsNullOrWhiteSpace(options.Value.Model) ? models.Default : models.Choose(options.Value.Model);
        if (id is null || id == own.Id)
            return own;
        return models.Find(id) ?? throw new RuleException(400,
            $"model '{(id.Length <= 60 ? id : id[..60] + "…")}' isn't offered on this server. Choose one of: " +
            $"{string.Join(", ", models.Offered.Select(model => model.Id).Prepend(own.Id).Distinct())} (or leave it out for the server's default).");
    }

    /// <summary>Four characters (code points, as the caps count them) per token, as the agent estimates (system text and prompt).</summary>
    private static int FallbackInputTokens(LlmPrompt prompt) =>
        (int)Math.Min(int.MaxValue, ((long)(prompt.System is null ? 0 : LlmText.CodePoints(prompt.System)) + LlmText.CodePoints(prompt.Prompt) + 3) / 4);

    private async Task<(RunLlmResult Result, AiUsage Used)> CallAsync(
        Guid runId, LlmPrompt prompt, long promptTokens, int timeoutSeconds, CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        try
        {
            var completion = await model.CompleteAsync(prompt, timeout.Token);
            var used = AiTokenEstimate.Fill(completion.InputTokens, completion.CachedInputTokens, completion.OutputTokens,
                completion.TotalTokens, promptTokens, ((long)LlmText.CodePoints(completion.Text) + 3) / 4);
            return (new RunLlmResult(completion.Text, completion.Model, used.Input, used.Output, null) { Note = completion.Note }, used);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return (RunLlmResult.Failed("timeout", $"The model didn't answer within {timeoutSeconds} seconds."), Nothing);
        }
        catch (OperationCanceledException)
        {
            return (RunLlmResult.Failed("unavailable", "The call was stopped: the run stopped waiting for it."), Nothing);
        }
        catch (Exception ex)
        {
            // The provider's own words go to the log.
            var failure = providerErrors.Classify(ex);
            logger.LogWarning(ex, "A model call of run {RunId} failed ({Failure})", runId, failure.ToWire());
            var code = failure switch
            {
                AiProviderFailure.Authentication => "refused",
                AiProviderFailure.Unavailable => "unavailable",
                _ => "provider"
            };
            return (RunLlmResult.Failed(code, failure.Describe()), Nothing);
        }
    }
}
