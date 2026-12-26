using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Jagveer.Platform.Runtime.Ai;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Startup;

/// <summary>
/// Chaox's own part of <c>GET /api/config</c> (its <c>settings</c>): what this installation has and its limits. A
/// workspace's plan can allow less. Anyone can read it.
/// </summary>
public sealed record AppSettings(AiSettings Ai, RunSettings Runs, DataSettings Data, PlayerSettings Player)
{
    public static AppSettings Read(IServiceProvider services)
    {
        var runs = Of<RunsOptions>();
        var data = Of<DataFilesOptions>();
        var storage = Of<StorageOptions>();
        return new AppSettings(
            new(services.GetRequiredService<AiModels>().Offered),
            new(Of<CloudRunnerServiceOptions>().CanSubmit, storage.IsConfigured, runs.Quick.TimeLimitSeconds, runs.Batch.MaxCpuMillicores,
                runs.Batch.MaxMemoryMb, runs.Batch.MaxTimeLimitSeconds, runs.Upload.MaxBytes, Of<SweepsOptions>().MaxRuns),
            new(storage.IsConfigured, data.MaxFileBytes, data.MaxFiles, data.MaxTotalBytes),
            new(Of<PlayerOptions>().PageUrl("")));

        T Of<T>() where T : class => services.GetRequiredService<IOptions<T>>().Value;
    }
}

/// <param name="Models">What people can choose from. None: this installation has no AI.</param>
public sealed record AiSettings(IReadOnlyList<AiModel> Models);

/// <param name="OnServer">Server runs and checks work.</param>
/// <param name="Saved">Runs in the browser can be saved, and recordings played.</param>
/// <param name="QuickTimeLimitSeconds">A quick run's fixed time limit.</param>
/// <param name="MaxUploadBytes">The largest recording of a browser run that can be saved.</param>
/// <param name="MaxSweepRuns">The most runs in one sweep.</param>
public sealed record RunSettings(
    bool OnServer, bool Saved, int QuickTimeLimitSeconds, int MaxCpuMillicores, int MaxMemoryMb, int MaxTimeLimitSeconds, long MaxUploadBytes,
    int MaxSweepRuns);

/// <summary>Data files (C16), per file and per version. The same total goes for the files that a browser runs with.</summary>
public sealed record DataSettings(bool Enabled, long MaxFileBytes, int MaxFiles, long MaxTotalBytes);

/// <param name="Url">The player page (C9): a path of the app, or a URL when it has an origin of its own.</param>
public sealed record PlayerSettings(string Url);
