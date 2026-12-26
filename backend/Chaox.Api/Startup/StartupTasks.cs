using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Jagveer.Platform.Runtime.Ai;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Startup;

/// <summary>
/// Work done after the host is built and before it starts serving.
/// </summary>
public static class StartupTasks
{
    /// <summary>
    /// Optional integrations never stop startup. Each reports whether it is on; disabled ones log a warning and
    /// show as disabled in <c>GET /api/config</c>.
    /// </summary>
    public static void LogOptionalIntegrations(this WebApplication app)
    {
        var models = app.Services.GetRequiredService<AiModels>();
        var storage = app.Services.GetRequiredService<IOptions<StorageOptions>>().Value;
        var cloudRunner = app.Services.GetRequiredService<IOptions<CloudRunnerServiceOptions>>().Value;

        if (models.Enabled)
            app.Logger.LogInformation("AI: {AiModels}", string.Join(", ", models.Offered.Select(model => model.Id)));
        else
            app.Logger.LogWarning("AI is disabled (Ai:Provider is 'none'); the AI simulation builder is unavailable");

        if (storage.IsConfigured)
            app.Logger.LogInformation("Storage: {StorageProvider} bucket {Bucket}", storage.Provider.ToString().ToLowerInvariant(), storage.Bucket);
        else
            app.Logger.LogWarning("Storage:Bucket is not set; run recordings can't be served or saved until it is");

        if (!cloudRunner.IsConfigured)
            app.Logger.LogWarning("Server runs and checks are disabled (CloudRunner:BaseUrl is empty)");
    }
}
