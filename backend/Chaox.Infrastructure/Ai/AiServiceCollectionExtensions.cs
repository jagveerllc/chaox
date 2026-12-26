using System.ClientModel;
using System.Collections.Concurrent;
using Anthropic;
using Chaox.Application.Ai;
using Chaox.Application.Ai.Agent;
using Chaox.Application.Runs.Llm;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Ai;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Ai;

public static class AiServiceCollectionExtensions
{
    /// <summary>
    /// The shared packages' settings and models of <c>Ai:*</c>, with an <see cref="IChatClient"/> for Chaox AI and one for
    /// the calls of server runs (<c>cx.llm()</c>). Chaox AI answers as it writes and calls tools, which the shared client
    /// doesn't do.
    /// </summary>
    public static IServiceCollection AddChaoxAi(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddAi(configuration);
        services.AddOptions<AgentOptions>().Bind(configuration.GetSection(AgentOptions.SectionName)).ValidateOnStart();
        services.AddSingleton<IValidateOptions<AgentOptions>, AgentOptionsValidator>();
        services.AddOptions<LlmOptions>().Bind(configuration.GetSection(LlmOptions.SectionName)).ValidateOnStart();
        services.AddSingleton<IValidateOptions<LlmOptions>, LlmOptionsValidator>();
        services.AddSingleton<IAiProviderErrors, AiProviderErrors>();
        services.AddSingleton<IChatClient>(provider => new ModelChatClients(provider.GetRequiredService<IOptions<AiOptions>>().Value, forRuns: false));
        services.AddKeyedSingleton<IChatClient>(RunLlmModel.ChatClientKey, (provider, _) =>
            new ModelChatClients(provider.GetRequiredService<IOptions<AiOptions>>().Value, forRuns: true));
        services.AddScoped<IRunLlmModel, RunLlmModel>();
        return services;
    }
}

/// <summary>
/// The provider's chat client for the model that a request names (<see cref="ChatOptions.ModelId"/>), which the caller has
/// checked. Each is built on its first request, and again after that failed: Vertex AI's credentials are read then, so a
/// missing one never stops the start.
/// </summary>
/// <param name="forRuns">For the short calls that a simulation makes, rather than Chaox AI's conversations.</param>
public sealed class ModelChatClients(AiOptions options, bool forRuns) : IChatClient
{
    /// <summary>One model request may take this long (large simulations, thinking models).</summary>
    private static readonly TimeSpan Timeout = TimeSpan.FromMinutes(5);

    /// <summary>OpenAI-compatible servers without authentication still get a bearer token (the SDK requires one).</summary>
    private const string NoApiKey = "unused";

    private readonly ConcurrentDictionary<string, IChatClient> _clients = new(StringComparer.Ordinal);

    public IChatClient For(string model) => _clients.GetOrAdd(model, Create);

    public Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null, CancellationToken cancellationToken = default) =>
        For(ModelOf(options)).GetResponseAsync(messages, options, cancellationToken);

    public IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null,
        CancellationToken cancellationToken = default) =>
        For(ModelOf(options)).GetStreamingResponseAsync(messages, options, cancellationToken);

    public object? GetService(Type serviceType, object? serviceKey = null) => serviceType == typeof(ModelChatClients) ? this : null;

    public void Dispose()
    {
        foreach (var client in _clients.Values)
            client.Dispose();
    }

    private static string ModelOf(ChatOptions? options) => options?.ModelId ?? throw new ArgumentException("A request names its model.", nameof(options));

    /// <summary>
    /// The official SDK of each provider. With <c>anthropic</c> prompts are cached (<see cref="AnthropicPromptCaching"/>): the
    /// system message always and, for Chaox AI (whose calls repeat the conversation so far), the last message too. With
    /// <c>gemini</c> and <c>vertex</c> the usage counts the model's thinking as output (<see cref="GeminiUsage"/>), and a
    /// simulation's calls get room for it (<see cref="GeminiThinking"/>).
    /// </summary>
    private IChatClient Create(string model)
    {
        switch (options.Provider)
        {
            case AiProvider.OpenAI:
            {
                var client = new OpenAI.OpenAIClient(
                    new ApiKeyCredential(string.IsNullOrWhiteSpace(options.ApiKey) ? NoApiKey : options.ApiKey),
                    new OpenAI.OpenAIClientOptions { Endpoint = new Uri(options.BaseUrl!), NetworkTimeout = Timeout });
                return client.GetChatClient(model).AsIChatClient();
            }
            case AiProvider.Anthropic:
            {
                var settings = new Anthropic.Core.ClientOptions { ApiKey = options.ApiKey!, Timeout = Timeout };
                if (!string.IsNullOrWhiteSpace(options.BaseUrl))
                    settings.BaseUrl = options.BaseUrl.TrimEnd('/');
                return new AnthropicPromptCaching(new AnthropicClient(settings).AsIChatClient(model), cacheConversation: !forRuns);
            }
            case AiProvider.Gemini or AiProvider.Vertex:
            {
                var http = new Google.GenAI.Types.HttpOptions { Timeout = (int)Timeout.TotalMilliseconds };
                // Vertex signs in with Application Default Credentials: workload identity on GKE, the metadata server,
                // GOOGLE_APPLICATION_CREDENTIALS.
                var client = options.Provider == AiProvider.Gemini
                    ? new Google.GenAI.Client(vertexAI: false, apiKey: options.ApiKey, httpOptions: http)
                    : new Google.GenAI.Client(vertexAI: true, project: options.ProjectId, location: options.Location, httpOptions: http);
                var chat = new GeminiUsage(client.AsIChatClient(model));
                return forRuns ? new GeminiThinking(chat) : chat;
            }
            default:
                throw new FeatureDisabledException("ai");
        }
    }
}
