using Microsoft.Extensions.Options;

namespace Chaox.Application.Sweeps;

/// <summary>
/// The <c>Runs:Sweeps</c> section: the server's caps on sweeps (C15). A workspace's own cap is its <c>max_sweep_runs</c>
/// entitlement; its runs also count towards <c>concurrent_cloud_runs</c> like any server run.
/// </summary>
public sealed class SweepsOptions
{
    public const string SectionName = "Runs:Sweeps";

    /// <summary>The most runs (points × seeds) one sweep may have on this server, whatever its workspace allows.</summary>
    public int MaxRuns { get; set; } = 10_000;

    /// <summary>
    /// The most runs one sweep has going at once. A workspace with a <c>concurrent_cloud_runs</c> limit shares that
    /// limit between its sweeps too, leaving one slot free for its other runs.
    /// </summary>
    public int MaxConcurrentRuns { get; set; } = 8;

    /// <summary>How often the sweep scheduler looks for free slots and ended runs (it also wakes when a sweep's run ends here).</summary>
    public int SchedulerIntervalSeconds { get; set; } = 3;
}

public sealed class SweepsOptionsValidator : IValidateOptions<SweepsOptions>
{
    public ValidateOptionsResult Validate(string? name, SweepsOptions options)
    {
        var failures = new List<string>();
        if (options.MaxRuns is < 1 or > 1_000_000)
            failures.Add("Runs:Sweeps:MaxRuns must be 1 to 1000000.");
        if (options.MaxConcurrentRuns is < 1 or > 1000)
            failures.Add("Runs:Sweeps:MaxConcurrentRuns must be 1 to 1000.");
        if (options.SchedulerIntervalSeconds is < 1 or > 300)
            failures.Add("Runs:Sweeps:SchedulerIntervalSeconds must be 1 to 300.");
        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }
}

/// <summary>
/// Wakes the sweep scheduler early: a sweep was created, or one of its runs ended (on this replica). Only a shortcut:
/// the scheduler also looks every <see cref="SweepsOptions.SchedulerIntervalSeconds"/>.
/// </summary>
public sealed class SweepSignals : WakeSignal;

/// <summary>Wakes the sweep retention sweeper early: someone deleted a sweep. It also looks every <c>Runs:RetentionSweepInterval</c>.</summary>
public sealed class SweepDeletionSignal : WakeSignal;

/// <summary>Ends a background service's wait for its next pass.</summary>
public abstract class WakeSignal
{
    private readonly SemaphoreSlim _wake = new(0, 1);

    public void Wake()
    {
        try
        {
            if (_wake.CurrentCount == 0)
                _wake.Release();
        }
        catch (SemaphoreFullException)
        {
            // Already woken.
        }
    }

    /// <summary>Waits for <see cref="Wake"/> or <paramref name="timeout"/>.</summary>
    public async Task WaitAsync(TimeSpan timeout, CancellationToken cancellationToken) =>
        await _wake.WaitAsync(timeout, cancellationToken);
}
