using System.Text.Json;
using Chaox.Application.Common;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Runs.Llm;

/// <summary>
/// One prompt of a run's batch, as it goes to <paramref name="Model"/>. <paramref name="Schema"/>, when set, is the JSON schema to ask the model to answer in
/// (structured output), where the provider and model take one.
/// </summary>
public sealed record LlmPrompt(
    string? System, string Prompt, int MaxTokens, double? Temperature, string Model, JsonElement? Schema = null);

/// <summary>
/// The model's answer and the tokens the provider reported (each null when it reported none): the input (cached part
/// included), the part of it read from the provider's cache, the output with the model's thinking, and the total. <paramref name="Note"/> is for the
/// run's log.
/// </summary>
public sealed record LlmCompletion(
    string Text, string? Model, long? InputTokens, long? OutputTokens, long? CachedInputTokens = null, long? TotalTokens = null,
    string? Note = null);

/// <summary>Calls the model server runs use. The provider's exceptions pass through (classified by the caller).</summary>
public interface IRunLlmModel
{
    Task<LlmCompletion> CompleteAsync(LlmPrompt prompt, CancellationToken cancellationToken);
}

/// <summary>403 <c>llm-refused</c>: the server or the run may not call a model (cx.LLMError <c>refused</c>).</summary>
public sealed class LlmRefusedException(string detail) : ProblemException(
    "llm-refused", 403, "Model calls refused",
    detail);

/// <summary>403 <c>llm-cap</c>: the run has used its calls or tokens (cx.LLMError <c>cap</c>).</summary>
public sealed class LlmCapException(string detail) : ProblemException(
    "llm-cap", 403, "The run's model calls are used up",
    detail);

/// <summary>409 <c>run-not-active</c>: the run has ended, or isn't a server run, so it can't call a model.</summary>
public sealed class RunNotActiveException(string detail = "The run has ended, so it can't call a model.") : ProblemException(
    "run-not-active", 409, "The run isn't running",
    detail);
