using Chaox.Application.Ai;
using Chaox.Application.Runs.Llm;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Ai;

/// <summary>
/// The model of server runs, through the provider's chat client: one system and one user message, no tools, the run's output
/// cap and temperature. A prompt with a schema asks for structured output (the chat client's JSON schema response format,
/// which each provider's client turns into its own: OpenAI's <c>response_format</c>, Anthropic's
/// <c>output_config.format</c>, Gemini's <c>responseJsonSchema</c>). What a model refuses is left out: a temperature, which
/// the newer Anthropic models and OpenAI's reasoning models don't take, or the schema (the system text carries it too, and
/// the runtime checks every answer). The prompt goes again without it, and so does the rest of the batch. The runtime's own
/// client does the same (<c>_llm_providers.py</c>).
/// </summary>
/// <remarks>Scoped: one instance answers one batch, so a refusal is remembered for that batch only.</remarks>
public sealed class RunLlmModel(
    [FromKeyedServices(RunLlmModel.ChatClientKey)] IChatClient chat,
    IAiProviderErrors providerErrors,
    ILogger<RunLlmModel> logger) : IRunLlmModel
{
    /// <summary>The keyed <see cref="IChatClient"/> for runs' calls.</summary>
    public const string ChatClientKey = "run-llm";

    /// <summary>The name a JSON schema response format carries (OpenAI requires one).</summary>
    public const string SchemaName = "answer";

    private volatile bool _formatRefused;
    private volatile bool _temperatureRefused;

    public async Task<LlmCompletion> CompleteAsync(LlmPrompt prompt, CancellationToken cancellationToken)
    {
        var messages = new List<ChatMessage>(2);
        if (!string.IsNullOrEmpty(prompt.System))
            messages.Add(new ChatMessage(ChatRole.System, prompt.System));
        messages.Add(new ChatMessage(ChatRole.User, prompt.Prompt));
        while (true)
        {
            var options = new ChatOptions
            {
                ModelId = prompt.Model,
                MaxOutputTokens = prompt.MaxTokens,
                Temperature = _temperatureRefused ? null : (float?)prompt.Temperature,
                ResponseFormat = prompt.Schema is { } schema && !_formatRefused ? ChatResponseFormat.ForJsonSchema(schema, SchemaName) : null
            };
            try
            {
                var note = prompt.Temperature is not null && options.Temperature is null
                    ? $"{prompt.Model} takes no temperature: it answers without one"
                    : null;
                return Completion(await chat.GetResponseAsync(messages, options, cancellationToken)) with { Note = note };
            }
            catch (Exception ex) when (options.Temperature is not null && providerErrors.RefusesSetting(ex, "temperature"))
            {
                _temperatureRefused = true;
            }
            catch (Exception ex) when (options.ResponseFormat is not null && ex is not OperationCanceledException &&
                                       providerErrors.Classify(ex) == AiProviderFailure.Other)
            {
                // Not a quota, credential, model or availability problem: most likely the format (a model without
                // structured output, a server that doesn't know it, a schema past the provider's limits).
                _formatRefused = true;
                logger.LogInformation("The model refused a run's JSON schema response format ({Error}); asking without it", ex.Message);
            }
        }
    }

    private static LlmCompletion Completion(ChatResponse response) =>
        new(response.Text, response.ModelId, response.Usage?.InputTokenCount, response.Usage?.OutputTokenCount,
            response.Usage?.CachedInputTokenCount, response.Usage?.TotalTokenCount);
}
