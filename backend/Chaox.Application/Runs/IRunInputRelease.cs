namespace Chaox.Application.Runs;

/// <summary>Release standalone pins after terminal commit. False keeps the run for recovery.</summary>
public interface IRunInputRelease
{
    Task<bool> ReleaseAsync(Guid runId, CancellationToken ct);
    Task RetryAsync(CancellationToken ct);
}
