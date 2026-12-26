using Chaox.Application.Runs;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Usage;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Simulations;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Runs;

/// <summary>
/// Reconciles server runs that haven't ended, so lost callbacks only delay results (<see cref="RunReconciler"/>: ask
/// the cloudrunner, and end runs that were never submitted, were lost, waited too long or outlived their time limit).
/// It also keeps the usage of runs in order:
/// <list type="bullet">
/// <item>extends the usage reservation of every run that hasn't ended (<see cref="RunUsageSettlement.ExtendEvery"/>:
/// Accounts keeps one for 15 minutes at a time, and runs last up to 60), and the <c>ai_tokens</c> blocks held for runs'
/// model calls (<see cref="RunLlmMetering"/>);</item>
/// <item>settles the usage of runs that ended without it being settled (the writer that ended them failed to, or
/// stopped first): nothing else would ever try again, since callbacks and cancels ignore ended runs.</item>
/// </list>
/// Each poll goes through every run that needs it (one query for their ids, then each run in its own scope).
/// Reservations are extended first, so a slow or hung cloudrunner can't delay them past their expiry: reconciling asks
/// the cloudrunner about each active run, a few at a time (<see cref="ReconcileParallelism"/>), within
/// <see cref="ReconcileBudget"/>, and stops early once the cloudrunner failed to answer
/// <see cref="StopAfterUnanswered"/> times in a row; the runs it didn't get to wait for the next poll. Only registered
/// when server runs are configured (<c>CloudRunner:BaseUrl</c>).
/// </summary>
public sealed class RunStatusPollingService(IServiceScopeFactory scopeFactory, TimeProvider time, ILogger<RunStatusPollingService> logger)
    : BackgroundService
{
    private readonly FailedTries _tries = new(time, logger);

    /// <summary>
    /// The longest one poll spends reconciling; requests still going then are cancelled. With the poll interval it
    /// bounds how long the other steps wait, so reservations (extended every 10 minutes, valid for 15) stay alive.
    /// </summary>
    internal TimeSpan ReconcileBudget { get; init; } = TimeSpan.FromMinutes(1);

    /// <summary>Runs reconciled at once (each asks the cloudrunner once).</summary>
    internal int ReconcileParallelism { get; init; } = 4;

    /// <summary>The cloudrunner not answering this many times in a row ends the poll's reconciling.</summary>
    internal int StopAfterUnanswered { get; init; } = 3;

    /// <summary>
    /// How long after a run ended its usage may stay unsettled before this service settles it: the writer that ended
    /// the run settles it right after its save, and is left to do so.
    /// </summary>
    internal static readonly TimeSpan SettlementRetryDelay = TimeSpan.FromSeconds(60);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("Run status polling service started");
        while (!stoppingToken.IsCancellationRequested)
        {
            await PollOnceAsync(stoppingToken);
            try
            {
                await Task.Delay(RunPolling.PollInterval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        logger.LogInformation("Run status polling service stopped");
    }

    /// <summary>
    /// One poll: extend the reservations of active runs, reconcile them (within the budget), then settle ended runs
    /// whose usage isn't.
    /// </summary>
    internal async Task PollOnceAsync(CancellationToken cancellationToken)
    {
        await StepAsync("extend the usage reservations of active runs", ExtendReservationsAsync, cancellationToken);
        await StepAsync("extend the ai_tokens reservations of runs' model calls", ExtendLlmReservationsAsync, cancellationToken);
        await StepAsync("reconcile active runs", ReconcileAsync, cancellationToken);
        await StepAsync("settle the usage of ended runs", SettleUnsettledRunsAsync, cancellationToken);
    }

    private async Task StepAsync(string what, Func<CancellationToken, Task> step, CancellationToken cancellationToken)
    {
        try
        {
            await step(cancellationToken);
            _tries.Worked(what);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _tries.Failed(what, ex);
        }
    }

    /// <summary>
    /// Reconciles active runs, oldest first, <see cref="ReconcileParallelism"/> at a time, for at most
    /// <see cref="ReconcileBudget"/>, stopping once the cloudrunner failed to answer <see cref="StopAfterUnanswered"/>
    /// times in a row (it is down or hung: asking about the rest would only wait for its timeouts). The budget only stops
    /// new reconciles and cancels status requests still waiting for an answer; a reconcile that got its answer finishes
    /// what follows its save (settling usage, reading the recording's manifest, stopping a run it ended) under
    /// <paramref name="cancellationToken"/>, the service's own.
    /// </summary>
    private async Task ReconcileAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<Guid> ids;
        using (var scope = scopeFactory.CreateScope())
            ids = await scope.ServiceProvider.GetRequiredService<IRunRepository>()
                .GetActiveRunIdsAsync(DateTime.UtcNow - RunPolling.MinAge, cancellationToken);
        if (ids.Count == 0)
            return;

        using var pass = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        pass.CancelAfter(ReconcileBudget);
        var done = 0;
        var unansweredInARow = 0;
        var gaveUp = false;
        try
        {
            var parallel = new ParallelOptions { MaxDegreeOfParallelism = ReconcileParallelism, CancellationToken = pass.Token };
            // The loop's own token (cancelled with the pass) is not used for the work: see the summary.
            await Parallel.ForEachAsync(ids, parallel, async (id, _) =>
            {
                if (pass.IsCancellationRequested)
                    return;
                RunReconcileResult? result = null;
                try
                {
                    using var scope = scopeFactory.CreateScope();
                    var run = await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(id, cancellationToken);
                    if (run is null)
                        return;
                    if (await IsDeletedAsync(scope.ServiceProvider, run, cancellationToken))
                    {
                        await scope.ServiceProvider.GetRequiredService<Chaox.Application.Runs.Commands.RunCanceller>()
                            .CancelAsync(run, cancellationToken);
                        return;
                    }
                    result = await scope.ServiceProvider.GetRequiredService<RunReconciler>()
                        .ReconcileAsync(run, cancellationToken, statusRequestToken: pass.Token);
                }
                catch (OperationCanceledException) when (pass.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
                {
                    return; // its status request was cut off by the budget; nothing was saved
                }
                catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
                {
                    logger.LogWarning(ex, "Could not reconcile run {RunId}; trying again next poll", id);
                }

                Interlocked.Increment(ref done);
                if (result == RunReconcileResult.Unanswered)
                {
                    if (Interlocked.Increment(ref unansweredInARow) >= StopAfterUnanswered && !Volatile.Read(ref gaveUp))
                    {
                        Volatile.Write(ref gaveUp, true);
                        await pass.CancelAsync();
                    }
                }
                else if (result is not null)
                {
                    Interlocked.Exchange(ref unansweredInARow, 0);
                }
            });
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            if (gaveUp)
                throw new TimeoutException(
                    $"The cloudrunner didn't answer {StopAfterUnanswered} times in a row, after {done} of {ids.Count} active runs");
            logger.LogWarning("Reconciling took longer than {Budget}; reconciled {Done} of {Total} active runs, the rest next poll",
                ReconcileBudget, done, ids.Count);
        }
    }

    /// <summary>Whether its workspace or simulation is deleted, so nobody waits for the run any more.</summary>
    private static async Task<bool> IsDeletedAsync(IServiceProvider services, Run run, CancellationToken cancellationToken) =>
        services.GetService<IWorkspaceRepository>() is { } workspaces
        && await workspaces.GetByIdAsync(run.WorkspaceId, cancellationToken) is { IsDeleted: true }
        || run.SimulationId is { } simulationId && services.GetService<ISimulationRepository>() is { } simulations
        && await simulations.GetWithoutVersionsAsync(simulationId, cancellationToken) is null;

    private Task ExtendReservationsAsync(CancellationToken cancellationToken) =>
        ForEachRunAsync(
            repository => repository.GetActiveRunIdsWithReservationsRenewedBeforeAsync(
                DateTime.UtcNow - RunUsageSettlement.ExtendEvery, cancellationToken),
            (scope, run) => scope.ServiceProvider.GetRequiredService<RunTransitions>().ExtendReservationAsync(run, cancellationToken),
            "extend the usage reservation of",
            cancellationToken);

    /// <summary>The token blocks of runs whose model usage is still open (C18), extended like run reservations.</summary>
    private async Task ExtendLlmReservationsAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<Guid> ids;
        using (var scope = scopeFactory.CreateScope())
        {
            ids = await scope.ServiceProvider.GetRequiredService<IRunLlmUsageRepository>()
                .GetOpenWithReservationsRenewedBeforeAsync(DateTime.UtcNow - RunUsageSettlement.ExtendEvery, cancellationToken);
        }
        foreach (var id in ids)
        {
            try
            {
                using var scope = scopeFactory.CreateScope();
                await scope.ServiceProvider.GetRequiredService<RunLlmMetering>().ExtendAsync(id, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Could not extend the ai_tokens reservations of run {RunId}; trying again next poll", id);
            }
        }
    }

    /// <summary>
    /// Settles the usage of runs that ended without it being settled. Repeating it is safe: the quantity was fixed when
    /// the run ended, and a hold is charged once.
    /// </summary>
    private Task SettleUnsettledRunsAsync(CancellationToken cancellationToken) =>
        ForEachRunAsync(
            repository => repository.GetUnsettledEndedRunIdsAsync(DateTime.UtcNow - SettlementRetryDelay, cancellationToken),
            (scope, run) => scope.ServiceProvider.GetRequiredService<RunTransitions>().RetrySettlementAsync(run, cancellationToken),
            "settle the usage of",
            cancellationToken);

    /// <summary>Lists run ids in one scope, then handles each run in its own scope (fresh tracking), one failure not stopping the rest.</summary>
    private async Task ForEachRunAsync(
        Func<IRunRepository, Task<IReadOnlyList<Guid>>> list,
        Func<IServiceScope, Run, Task> handle,
        string what,
        CancellationToken cancellationToken)
    {
        IReadOnlyList<Guid> ids;
        using (var scope = scopeFactory.CreateScope())
            ids = await list(scope.ServiceProvider.GetRequiredService<IRunRepository>());

        foreach (var id in ids)
        {
            try
            {
                using var scope = scopeFactory.CreateScope();
                var run = await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(id, cancellationToken);
                if (run is not null)
                    await handle(scope, run);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Could not {What} run {RunId}; trying again next poll", what, id);
            }
        }
    }
}
