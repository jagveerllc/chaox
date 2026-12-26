using Chaox.Application.Runs.Llm;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs;

/// <summary>
/// A server run's usage in Accounts: held when the run is created, kept while it is active, and settled once it ended. It
/// changes no run state; <see cref="RunTransitions"/> saves the run's usage fields (and the durable "settled" marker)
/// through the run's row version.
/// </summary>
/// <remarks>
/// Settling twice is harmless: the quantity is fixed in the save that ended the run, and a hold is charged once. So the
/// writer that ended the run and the status poller's retry may both settle it.
/// </remarks>
public sealed class RunUsageSettlement(IUsageMeter meter, ILogger<RunUsageSettlement> logger, RunLlmMetering? llm = null)
{
    /// <summary>How long a hold is kept for with each extension: the most Accounts allows.</summary>
    public const int ExtendMinutes = 15;

    /// <summary>How often holds are extended. It leaves room for a slow poll before they run out.</summary>
    public static readonly TimeSpan ExtendEvery = TimeSpan.FromMinutes(10);

    /// <summary>
    /// Holds <paramref name="run"/>'s maximum cost (its CPU for its time limit) for <paramref name="requester"/>, and
    /// records the hold on the run (before its first save).
    /// </summary>
    /// <exception cref="UsageLimitException">Nothing left (402).</exception>
    /// <exception cref="UsageUnavailableException">Accounts can't be reached (503).</exception>
    public async Task ReserveAsync(Run run, Workspace workspace, User requester, CancellationToken cancellationToken)
    {
        var hold = await meter.ReserveAsync(workspace.ExternalId, requester.Sub, RunUsage.Meter,
            RunUsage.Estimate(run.CpuMillicores, run.TimeLimitSeconds), $"cloud-run:{run.Id}", cancellationToken);
        run.HoldUsage(hold.Id);
    }

    /// <summary>Keeps a run's hold while the run goes on. False when Accounts can't keep it any longer.</summary>
    /// <exception cref="UsageUnavailableException">Accounts can't be reached: try again before the hold runs out.</exception>
    public async Task<bool> ExtendAsync(string hold, CancellationToken cancellationToken) =>
        await meter.ExtendAsync(hold, ExtendMinutes, cancellationToken) is not null;

    /// <summary>Gives back what is held for a run that was never saved (its creation failed), so nothing else ever would.</summary>
    public Task ReleaseUnsavedAsync(Run run) =>
        run.UsageReservationId is { } hold ? meter.ReleaseAsync(hold) : Task.CompletedTask;

    /// <summary>
    /// Settles an ended run: charges what a charged run used and gives back the hold of any other end, and does the same
    /// for its model calls (<see cref="RunLlmMetering"/>). False when that has to be tried again: a model call is still in
    /// flight, or a charge could be neither sent nor stored.
    /// </summary>
    public async Task<bool> SettleAsync(Run run, CancellationToken cancellationToken)
    {
        if (!run.Status.IsTerminal())
            throw new InvalidOperationException($"Run {run.Id} has not ended.");

        var quantity = run.UsageQuantity ?? 0;
        var charged = run.UsageReservationId is not { } hold || await meter.CommitAsync(hold, quantity);
        if (charged)
            logger.LogInformation("Settled run {RunId} ({Status}): {Quantity} {Meter}", run.Id, run.Status, quantity, RunUsage.Meter);
        return (llm is null || await llm.SettleAsync(run, cancellationToken)) && charged;
    }
}
