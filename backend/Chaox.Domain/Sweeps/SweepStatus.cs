namespace Chaox.Domain.Sweeps;

/// <summary>A sweep's status (C15). Queued, then Running once its first run exists, then one of the four ends.</summary>
public enum SweepStatus
{
    /// <summary>Created; no run started yet.</summary>
    Queued = 0,

    /// <summary>Its runs are being created and run.</summary>
    Running = 1,

    /// <summary>Every run ran; at least one ended with a result (completed or time_limit).</summary>
    Completed = 2,

    /// <summary>
    /// Stopped early, keeping the results it has: the usage meter refused a run (no budget left). Runs already going
    /// finish and are recorded.
    /// </summary>
    Partial = 3,

    /// <summary>A person cancelled it; its runs that were going are cancelled.</summary>
    Canceled = 4,

    /// <summary>
    /// Every run ended without a result (the code fails), or the sweep couldn't go on: the person who started it can no
    /// longer run code there, its simulation is gone, server runs aren't included any more.
    /// </summary>
    Failed = 5
}

public static class SweepStatusExtensions
{
    public static bool IsTerminal(this SweepStatus status) => status >= SweepStatus.Completed;

    public static string ToWire(this SweepStatus status) => status switch
    {
        SweepStatus.Queued => "queued",
        SweepStatus.Running => "running",
        SweepStatus.Completed => "completed",
        SweepStatus.Partial => "partial",
        SweepStatus.Canceled => "canceled",
        SweepStatus.Failed => "failed",
        _ => throw new ArgumentOutOfRangeException(nameof(status), status, null)
    };
}
