using Chaox.Domain.Runs;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs;

/// <summary>
/// The <c>CloudRunner</c> section. Server runs and checks are optional: with <see cref="BaseUrl"/> empty they are off
/// (<c>settings.runs.onServer=false</c> in <c>GET /api/config</c>) and requests for them answer 404 <c>feature-disabled</c>.
/// </summary>
public sealed class CloudRunnerServiceOptions
{
    public const string SectionName = "CloudRunner";

    public string BaseUrl { get; set; } = string.Empty;

    /// <summary>Per request, but a check (<see cref="CheckTimeoutSeconds"/>).</summary>
    public int TimeoutSeconds { get; set; } = 30;

    /// <summary>
    /// How long a check request may take. The cloudrunner waits up to <c>JOB_START_ALLOWANCE_SECONDS</c> (120 in
    /// Kubernetes) for the check to start, then <c>CHECK_TIMEOUT_SECONDS</c> (20): keep this above their sum.
    /// </summary>
    public int CheckTimeoutSeconds { get; set; } = 180;

    public bool IsConfigured => !string.IsNullOrWhiteSpace(BaseUrl);

    /// <summary>Keep the runner connection for status, settlement and cancellation during a shutdown.</summary>
    public bool ExecutionEnabled { get; set; } = true;
    public bool CanSubmit => IsConfigured && ExecutionEnabled;
}

/// <summary>The <c>Runs</c> section: limits and defaults for server runs and uploaded browser runs.</summary>
public sealed class RunsOptions
{
    public const string SectionName = "Runs";

    /// <summary>The most frames a run records (C2 <c>max_frames</c>); <c>record_every</c> is chosen to stay under it.</summary>
    public const int MaxFrames = 2000;

    public QuickRunOptions Quick { get; set; } = new();

    public BatchRunOptions Batch { get; set; } = new();

    public RunUploadOptions Upload { get; set; } = new();

    /// <summary>How often the retention sweeper deletes expired runs.</summary>
    public TimeSpan RetentionSweepInterval { get; set; } = TimeSpan.FromHours(1);
}

/// <summary>Quick runs: short, fixed resources; the API waits for them.</summary>
public sealed class QuickRunOptions
{
    /// <summary>How long <c>POST .../runs</c> waits for a quick run to end before answering 202.</summary>
    public int WaitSeconds { get; set; } = 25;

    public int TimeLimitSeconds { get; set; } = 60;

    public int CpuMillicores { get; set; } = 1000;

    public int MemoryMb { get; set; } = 1024;
}

/// <summary>
/// Batch runs: the caller chooses resources up to these caps (and the workspace's <c>max_run_minutes</c>). The chart
/// sets the caps from the cloudrunner's own (<c>cloudrunner.jobs.limits.batch</c>). A default is never over its cap.
/// </summary>
public sealed class BatchRunOptions
{
    public int DefaultTimeLimitSeconds { get => Math.Min(field, MaxTimeLimitSeconds); set; } = 600;

    public int DefaultCpuMillicores { get => Math.Min(field, MaxCpuMillicores); set; } = 1000;

    public int DefaultMemoryMb { get => Math.Min(field, MaxMemoryMb); set; } = 2048;

    public int MaxTimeLimitSeconds { get; set; } = Run.MaxTimeLimitSeconds;

    public int MaxCpuMillicores { get; set; } = 4000;

    public int MaxMemoryMb { get; set; } = 8192;
}

/// <summary>Uploaded browser runs (<c>POST /api/simulations/{id}/runs/upload</c>).</summary>
public sealed class RunUploadOptions
{
    /// <summary>
    /// The most a recording may hold, all files together. The default stays under the bundled nginx's
    /// <c>client_max_body_size 32m</c> with room for the multipart framing.
    /// </summary>
    public int MaxMegabytes { get; set; } = 30;

    public long MaxBytes => (long)MaxMegabytes * 1024 * 1024;
}

/// <summary>Fails startup on <c>Runs</c> settings no run could satisfy.</summary>
public sealed class RunsOptionsValidator : IValidateOptions<RunsOptions>
{
    public const int MinCpuMillicores = 100;
    public const int MinMemoryMb = 128;

    public ValidateOptionsResult Validate(string? name, RunsOptions options)
    {
        var failures = new List<string>();
        var quick = options.Quick;
        var batch = options.Batch;

        if (quick.WaitSeconds is < 0 or > 60)
            failures.Add("Runs:Quick:WaitSeconds must be 0 to 60.");
        if (quick.TimeLimitSeconds is < Run.MinTimeLimitSeconds or > Run.MaxTimeLimitSeconds)
            failures.Add($"Runs:Quick:TimeLimitSeconds must be {Run.MinTimeLimitSeconds} to {Run.MaxTimeLimitSeconds}.");
        if (quick.CpuMillicores < MinCpuMillicores)
            failures.Add($"Runs:Quick:CpuMillicores must be at least {MinCpuMillicores}.");
        if (quick.MemoryMb < MinMemoryMb)
            failures.Add($"Runs:Quick:MemoryMb must be at least {MinMemoryMb}.");
        if (batch.MaxTimeLimitSeconds is < Run.MinTimeLimitSeconds or > Run.MaxTimeLimitSeconds)
            failures.Add($"Runs:Batch:MaxTimeLimitSeconds must be {Run.MinTimeLimitSeconds} to {Run.MaxTimeLimitSeconds}.");
        if (batch.MaxCpuMillicores < MinCpuMillicores)
            failures.Add($"Runs:Batch:MaxCpuMillicores must be at least {MinCpuMillicores}.");
        if (batch.MaxMemoryMb < MinMemoryMb)
            failures.Add($"Runs:Batch:MaxMemoryMb must be at least {MinMemoryMb}.");
        if (batch.DefaultCpuMillicores < MinCpuMillicores)
            failures.Add($"Runs:Batch:DefaultCpuMillicores must be at least {MinCpuMillicores}.");
        if (batch.DefaultMemoryMb < MinMemoryMb)
            failures.Add($"Runs:Batch:DefaultMemoryMb must be at least {MinMemoryMb}.");
        if (batch.DefaultTimeLimitSeconds < Run.MinTimeLimitSeconds)
            failures.Add($"Runs:Batch:DefaultTimeLimitSeconds must be at least {Run.MinTimeLimitSeconds}.");
        if (options.Upload.MaxMegabytes is < 1 or > 1024)
            failures.Add("Runs:Upload:MaxMegabytes must be 1 to 1024.");
        if (options.RetentionSweepInterval < TimeSpan.FromMinutes(1))
            failures.Add("Runs:RetentionSweepInterval must be at least a minute.");

        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }
}
