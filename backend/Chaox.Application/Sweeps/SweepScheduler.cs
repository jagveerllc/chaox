using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Storage;
using Chaox.Application.Usage;
using Chaox.Application.Workspaces;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Sweeps;

/// <summary>
/// How many runs each sweep of a workspace may start now. Sweeps never take the workspace's last free
/// <c>concurrent_cloud_runs</c> slot when it has two or more, so the people in it can always start a run while sweeps
/// go; the slots the workspace's other runs don't hold are shared evenly between its sweeps (rotating the
/// remainder after admission), each at most <see cref="SweepsOptions.MaxConcurrentRuns"/> at once.
/// </summary>
public static class SweepPlanner
{
    /// <param name="limit">The workspace's <c>concurrent_cloud_runs</c>; null when unlimited.</param>
    /// <param name="activeRuns">The workspace's server runs that haven't ended (sweeps' runs included).</param>
    /// <param name="going">For each of the workspace's active sweeps, oldest first, its runs that haven't ended.</param>
    /// <param name="perSweep">The most runs one sweep has going.</param>
    /// <param name="remaining">Runs each sweep still has to dispatch, independent of finished recordings.</param>
    /// <param name="first">Where this pass starts when sweeps are tied for the next slot.</param>
    /// <returns>For each sweep, how many runs it may start now.</returns>
    public static int[] Allowances(int? limit, int activeRuns, IReadOnlyList<int> going, int perSweep,
        IReadOnlyList<int>? remaining = null, int first = 0)
    {
        var count = going.Count;
        var allowances = new int[count];
        if (count == 0)
            return allowances;
        int Capacity(int i) => Math.Max(0, Math.Min(perSweep - going[i], remaining?[i] ?? perSweep));
        if (limit is not { } slots)
        {
            for (var i = 0; i < count; i++)
                allowances[i] = Capacity(i);
            return allowances;
        }

        var reserve = slots >= 2 ? 1 : 0;
        var free = Math.Max(0, slots - reserve - activeRuns);
        if (free == 0)
            return allowances;

        // Fill the least busy sweeps first. Find the highest equal share that fits, so a short or already
        // dispatched sweep never leaves slots idle. O(sweeps × log(perSweep)), even for a very large quota.
        int Grant(int i, int level) => Math.Min(Capacity(i), Math.Max(0, level - going[i]));
        var low = 0;
        var high = perSweep;
        while (low < high)
        {
            var middle = low + (high - low + 1) / 2;
            long needed = 0;
            for (var i = 0; i < count && needed <= free; i++)
                needed += Grant(i, middle);
            if (needed <= free)
                low = middle;
            else
                high = middle - 1;
        }
        for (var i = 0; i < count; i++)
        {
            allowances[i] = Grant(i, low);
            free -= allowances[i];
        }
        // Any remainder is smaller than the number of sweeps that can accept the next level.
        for (var n = 0; n < count && free > 0; n++)
        {
            var i = (first + n) % count;
            if (Grant(i, low + 1) <= allowances[i])
                continue;
            allowances[i]++;
            free--;
        }
        return allowances;
    }

    /// <summary>The allowances of one workspace's pending sweeps (ended ones get none), by sweep id.</summary>
    public static async Task<Dictionary<Guid, int>> ForWorkspaceAsync(
        Guid workspaceId,
        IReadOnlyList<SweepWork> pending,
        IWorkspaceRepository workspaces,
        TimeProvider time,
        IRunRepository runs,
        ISweepRepository sweeps,
        int perSweep,
        CancellationToken cancellationToken)
    {
        var active = pending.Where(p => p.HasRunsToStart)
            .OrderBy(p => p.CreatedAtUtc).ThenBy(p => p.Id).ToList();
        var result = pending.ToDictionary(p => p.Id, _ => 0);
        if (active.Count == 0)
            return result;

        var workspace = await workspaces.GetByIdAsync(workspaceId, cancellationToken);
        if (workspace is null || workspace.IsDeleted)
        {
            // The workspace is gone: one attempt each, which ends the sweep with the reason.
            foreach (var sweep in active)
                result[sweep.Id] = 1;
            return result;
        }

        var limit = workspace.PlanAt(time).Limit(EntitlementKeys.Limits.ConcurrentCloudRuns);
        var going = await sweeps.CountActiveChildrenAsync(active.Select(a => a.Id).ToList(), cancellationToken);
        var allowances = Allowances(
            limit,
            limit is null ? 0 : await runs.CountActiveInWorkspaceAsync(workspaceId, cancellationToken),
            active.Select(a => going.GetValueOrDefault(a.Id)).ToList(),
            perSweep,
            active.Select(a => a.Total - a.NextIndex).ToList(),
            // Rotate by persisted admissions, never by polls or wall time. Replicas reading the same
            // snapshot agree, and a workspace with only one available slot still shares it.
            first: (int)(active.Sum(a => (long)a.NextIndex) % active.Count));
        for (var i = 0; i < active.Count; i++)
            result[active[i].Id] = allowances[i];
        return result;
    }
}

/// <summary>
/// One sweep's share of a scheduler pass (C15): records the runs that ended (their summary numbers and their metrics'
/// last values), starts up to its allowance of new runs as the person who created the sweep, ends the sweep once every
/// run has ended, and writes its results to <c>sweeps/{id}/results.csv</c> and <c>points.csv</c> (at most every
/// <see cref="ResultsEvery"/> while it goes, and once it is over).
/// </summary>
/// <remarks>
/// <para>Runs are started through <see cref="CreateRunCommand"/>, so each one is checked, limited and metered exactly
/// like a person's run (and counts towards <c>concurrent_cloud_runs</c>). When the usage meter refuses one, the sweep
/// ends <c>partial</c>: no more runs start, and the runs going finish and are recorded. When a run can't be started for
/// good (the person can't run code there any more, the plan lost server runs), the sweep ends <c>failed</c>. Anything
/// that may pass (no free slot after all, Accounts unreachable) is tried again next pass.</para>
/// <para>Several API replicas can run schedulers: a sweep is worked on under a lease (<see cref="Sweep.TryLease"/>), and a
/// run's index is unique within its sweep, so no run starts twice.</para>
/// </remarks>
public sealed class SweepScheduler(
    ISweepRepository sweeps,
    IWorkspaceRepository workspaces,
    ISender sender,
    SweepOperations operations,
    SweepRunValues values,
    IObjectStorage storage,
    IOptions<StorageOptions> storageOptions,
    TimeProvider time,
    ILogger<SweepScheduler> logger)
{
    public static readonly TimeSpan LeaseFor = TimeSpan.FromMinutes(2);

    /// <summary>How often the results are rewritten while a sweep goes.</summary>
    public static readonly TimeSpan ResultsEvery = TimeSpan.FromSeconds(30);

    /// <summary>Ended runs recorded per pass (each reads its metrics).</summary>
    public const int RecordPerPass = 50;

    /// <summary>A run whose recording can't be read is recorded without its metrics once it ended this long ago.</summary>
    public static readonly TimeSpan RecordingGrace = TimeSpan.FromMinutes(10);

    /// <param name="sweepId">The sweep.</param>
    /// <param name="allowance">How many runs it may start (<see cref="SweepPlanner"/>).</param>
    /// <param name="plannedNextIndex">The sweep's <see cref="Sweep.NextIndex"/> the allowance was planned with.</param>
    /// <param name="cancellationToken">Stops the pass.</param>
    public async Task ProcessAsync(Guid sweepId, int allowance, int plannedNextIndex, CancellationToken cancellationToken)
    {
        var sweep = await sweeps.GetByIdAsync(sweepId, cancellationToken);
        if (sweep is null || sweep.ResultsComplete)
            return;
        var now = time.GetUtcNow().UtcDateTime;
        // PostgreSQL timestamps keep microseconds. A later scheduler may take over an expired lease
        // during a slow submission. Only the holder may release that lease or continue dispatching.
        var until = now.AddTicks(-(now.Ticks % TimeSpan.TicksPerMicrosecond)) + LeaseFor;
        if (!await operations.ApplyAsync(sweep, s => s.TryLease(now, until), cancellationToken))
            return; // another scheduler has it
        // Another scheduler may have held the lease, started runs and let it go since this pass planned: those runs
        // hold slots the plan counted as free.
        allowance = Math.Max(0, allowance - Math.Max(0, sweep.NextIndex - plannedNextIndex));

        try
        {
            var spec = SweepSpec.FromStored(sweep.SpecJson);
            await RecordEndedAsync(sweep, spec, cancellationToken);
            if (!sweep.Status.IsTerminal() && allowance > 0)
            {
                await StartRunsAsync(sweep, spec, allowance, until, cancellationToken);
                if (!await sweeps.ReloadAsync(sweep, cancellationToken) || sweep.LeaseUntilUtc != until)
                    return;
            }
            await FinishAsync(sweep, spec, cancellationToken);
        }
        finally
        {
            try
            {
                await operations.ApplyAsync(sweep, s =>
                {
                    if (s.LeaseUntilUtc != until)
                        return false;
                    s.ReleaseLease();
                    return true;
                }, CancellationToken.None);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Couldn't release the lease on sweep {SweepId}; it expires on its own", sweepId);
            }
        }
    }

    private async Task RecordEndedAsync(Sweep sweep, SweepSpec spec, CancellationToken cancellationToken)
    {
        foreach (var run in await sweeps.GetUnrecordedEndedChildrenAsync(sweep.Id, RecordPerPass, cancellationToken))
        {
            JsonObject runValues;
            try
            {
                runValues = await values.ReadAsync(run, spec.RecordedMetrics, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                if (run.CompletedAtUtc is { } ended && time.GetUtcNow().UtcDateTime - ended < RecordingGrace)
                {
                    logger.LogInformation(ex, "Couldn't read the recording of run {RunId} of sweep {SweepId} yet", run.Id, sweep.Id);
                    continue;
                }
                logger.LogWarning(ex, "Recording run {RunId} of sweep {SweepId} without its metrics: its recording can't be read", run.Id, sweep.Id);
                runValues = SweepRunValues.WithHorizon(SweepTables.RunValues(run.SummaryJson, new Dictionary<string, double?>()), run);
            }

            var result = new SweepResult(sweep.Id, run.SweepIndex!.Value, run.Id, run.Status, runValues.ToJsonString());
            for (var attempt = 1; attempt <= 5; attempt++)
            {
                sweeps.AddResult(result);
                sweep.CountEnded(withoutResult: !result.HasResult);
                try
                {
                    await sweeps.SaveChangesAsync(cancellationToken);
                    break;
                }
                catch (ConcurrencyConflictException)
                {
                    // The sweep changed (a cancel); it was reloaded and the result dropped: count it again.
                    if (!await sweeps.ReloadAsync(sweep, cancellationToken))
                        return;
                }
                catch (UniqueConstraintException)
                {
                    await sweeps.ReloadAsync(sweep, cancellationToken); // recorded by another scheduler
                    break;
                }
            }
        }
    }

    private async Task StartRunsAsync(
        Sweep sweep, SweepSpec spec, int allowance, DateTime leaseUntilUtc, CancellationToken cancellationToken)
    {
        var next = await sweeps.NextIndexAsync(sweep.Id, cancellationToken);
        if (next >= spec.Total)
            return;
        // A search chooses a round from what the rounds before it reached, so it waits for every run of theirs.
        var roundEnd = spec.Total;
        double[] distances = [];
        if (spec.Mode == SweepMode.Search)
        {
            roundEnd = Math.Min(roundEnd, (next / spec.RoundRuns + 1) * spec.RoundRuns);
            var newRound = next > 0 && next % spec.RoundRuns == 0;
            if (newRound && await OpenRunsAsync(sweep, cancellationToken))
                return;
            var results = await sweeps.GetResultsAsync(sweep.Id, cancellationToken);
            distances = SweepSearch.Distances(spec, results, next);
            if (newRound && distances.All(double.IsPositiveInfinity))
            {
                await EndAimlessAsync(sweep, spec, results, cancellationToken);
                return;
            }
        }

        string? slug = null;
        if (sweep.IsScratch)
        {
            slug = (await workspaces.GetByIdAsync(sweep.WorkspaceId, cancellationToken))?.Slug;
            if (slug is null)
            {
                await EndAsync(sweep, SweepStatus.Failed, "The workspace of this sweep no longer exists.", "not-found", cancellationToken);
                return;
            }
        }
        // Never infer yesterday's inputs from today's version. Keep any children already dispatched and
        // their results, but do not reserve or start another run with unknown inputs.
        if (!sweep.HasPinnedInputs() || RunCode.Sha256(sweep.Source) != sweep.CodeSha256)
        {
            await EndAsync(sweep, next > 0 ? SweepStatus.Partial : SweepStatus.Failed,
                "The original source or data manifest cannot be verified. Review the current inputs and start a new sweep.",
                "sweep-inputs-unverified", cancellationToken);
            return;
        }

        var points = spec.Points(distances);
        var started = 0;
        while (started < allowance && next < roundEnd && sweep.LeaseUntilUtc == leaseUntilUtc && !sweep.Status.IsTerminal())
        {
            var (point, seed) = spec.Child(next);
            var command = new CreateRunCommand(
                sweep.CreatedByUserId,
                sweep.SimulationId,
                spec.Kind,
                sweep.Origin,
                sweep.Source,
                JsonSerializer.SerializeToElement(spec.RunParams(points[point])),
                seed,
                spec.Steps,
                spec.Dt,
                null,
                spec.TimeLimitSeconds,
                spec.CpuMillicores,
                spec.MemoryMb,
                slug,
                ParentSweep: sweep,
                SweepIndex: next);

            Run run;
            try
            {
                // Once asked for, a run is created whatever happens to this pass (as a person's would be).
                run = await sender.Send(command, CancellationToken.None);
            }
            catch (LimitReachedException limit) when (limit.Limit == EntitlementKeys.Limits.ConcurrentCloudRuns)
            {
                return; // no slot after all (another run started meanwhile): next pass
            }
            catch (Exception ex) when (ex is UniqueConstraintException or ConcurrencyConflictException)
            {
                // A cancel, delete or another scheduler won. Its decision stands. A later pass can re-plan.
                return;
            }
            catch (Exception ex) when (Refusal(ex) is { } end)
            {
                logger.LogInformation("Sweep {SweepId} ends {Status}: run {Index} was refused ({Code})", sweep.Id, end.Status, next, end.Code);
                var message = end.Status == SweepStatus.Partial
                    ? $"The sweep stopped early, keeping its results: {ex.Message}"
                    : $"The sweep couldn't start its runs: {ex.Message}";
                await EndAsync(sweep, end.Status, message, end.Code, cancellationToken);
                return;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // Usage can't be checked right now, the cloudrunner is busy, anything else: next pass.
                logger.Log(ex is TemporarilyUnavailableException or UsageUnavailableException or AccountsUnavailableException
                    ? LogLevel.Information : LogLevel.Error, ex, "Sweep {SweepId} couldn't start run {Index}; trying again", sweep.Id, next);
                return;
            }

            var index = next;
            started++;
            next++;
            // A cancel or a delete may have come in while the run was being started: it stops the runs it sees, not this one.
            if (!await sweeps.ReloadAsync(sweep, cancellationToken))
            {
                await operations.StopStrayRunAsync(run, sweepDeleted: true, cancellationToken);
                return;
            }
            if (sweep.Status.IsTerminal())
            {
                await operations.StopStrayRunAsync(run, sweepDeleted: false, cancellationToken);
                return;
            }
            // The run and its index were committed together before submission.
            if (index == 0 && sweep.StartedAtUtc is { } startedAt)
                logger.LogInformation("Sweep {SweepId} admitted its first run after {QueueDelayMs} ms",
                    sweep.Id, Math.Max(0L, (long)(startedAt - sweep.CreatedAtUtc).TotalMilliseconds));
        }
    }

    /// <summary>Whether a run of the sweep is going, or ended and isn't recorded yet.</summary>
    private async Task<bool> OpenRunsAsync(Sweep sweep, CancellationToken cancellationToken) =>
        (await sweeps.CountActiveChildrenAsync([sweep.Id], cancellationToken)).GetValueOrDefault(sweep.Id) > 0 ||
        (await sweeps.GetUnrecordedEndedChildrenAsync(sweep.Id, 1, cancellationToken)).Count > 0;

    /// <summary>
    /// Ends a search none of whose runs gave the number it looks for: more tries would only cost. Its message names the
    /// numbers they did give, for the likely case of a misspelt goal.
    /// </summary>
    private async Task EndAimlessAsync(Sweep sweep, SweepSpec spec, IReadOnlyList<SweepResult> results, CancellationToken cancellationToken)
    {
        if (sweep.Done == sweep.Failed)
        {
            await EndAsync(sweep, SweepStatus.Failed, await NoResultMessageAsync(sweep, cancellationToken), "no-results", cancellationToken);
            return;
        }
        var names = results.SelectMany(r => SweepTables.Values(r.ValuesJson)).Where(v => v.Value is JsonValue)
            .Select(v => v.Key.StartsWith(SweepTables.SummaryPrefix, StringComparison.Ordinal) ? v.Key[SweepTables.SummaryPrefix.Length..] : v.Key)
            .Distinct().Take(20).ToList();
        var why = results.All(r => r.Status != RunStatus.Completed) ? "none of them completed in the time limit."
            : $"none of them gave the number {spec.Goal!.Metric}. " + (names.Count > 0 ? $"They gave {string.Join(", ", names)}." : "They gave no numbers.");
        await EndAsync(sweep, SweepStatus.Partial, $"The search stopped after {results.Count} runs: {why}", "no-goal", cancellationToken);
    }

    /// <summary>
    /// Ends a sweep whose runs have all ended (completed, or failed when none has a result), writes its results when they
    /// are due, and marks it done once it is over and its final results are written.
    /// </summary>
    private async Task FinishAsync(Sweep sweep, SweepSpec spec, CancellationToken cancellationToken)
    {
        var open = await OpenRunsAsync(sweep, cancellationToken);
        if (!sweep.Status.IsTerminal() && !open &&
            await sweeps.NextIndexAsync(sweep.Id, cancellationToken) >= spec.Total)
        {
            if (sweep.Done > sweep.Failed)
                await EndAsync(sweep, SweepStatus.Completed, null, null, cancellationToken);
            else
                await EndAsync(sweep, SweepStatus.Failed, await NoResultMessageAsync(sweep, cancellationToken), "no-results", cancellationToken);
        }

        var over = sweep.Status.IsTerminal() && !open;
        var now = time.GetUtcNow().UtcDateTime;
        if (sweep.ResultsDirty && (over || sweep.ResultsWrittenAtUtc is not { } written || now - written >= ResultsEvery))
            await WriteResultsAsync(sweep, cancellationToken);
        if (over && !sweep.ResultsDirty && await operations.ApplyAsync(sweep, s => s.MarkResultsComplete(), cancellationToken))
            logger.LogInformation("Sweep {SweepId} is {Status}: {Done} of {Total} runs ended, {Failed} without a result",
                sweep.Id, sweep.Status.ToWire(), sweep.Done, sweep.Total, sweep.Failed);
    }

    private async Task<string> NoResultMessageAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        var message = "None of the sweep's runs ended with a result.";
        var first = (await sweeps.GetResultsAsync(sweep.Id, cancellationToken)).FirstOrDefault(r => !r.HasResult);
        if (first is not null)
            message += $" Run {first.RunId:D} ended {first.Status.ToWire()}. Open it to see why.";
        return message;
    }

    private async Task WriteResultsAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        var options = storageOptions.Value;
        string? uri = null;
        if (options.IsConfigured)
        {
            try
            {
                var table = await SweepViews.TableAsync(sweeps, sweep, cancellationToken);
                var prefix = SweepOperations.ObjectPrefix(sweep.Id);
                uri = options.UriFor(prefix + "results.csv");
                await UploadAsync(uri, table, points: false, cancellationToken);
                await UploadAsync(options.UriFor(prefix + "points.csv"), table, points: true, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Couldn't write the results of sweep {SweepId}; trying again next pass", sweep.Id);
                return;
            }
        }
        if (!await operations.ApplyAsync(sweep, s =>
            {
                s.MarkResultsWritten(uri);
                return true;
            }, cancellationToken) && uri is not null)
        {
            // The sweep was deleted while its results were written (a person, the retention sweeper, or its workspace's
            // erasure): what this pass just uploaded may have landed after the deletion removed sweeps/{id}/, so it goes.
            await operations.DeleteObjectsAsync(sweep.Id, cancellationToken);
        }
    }

    /// <summary>
    /// Writes the CSV to a temporary file a line at a time, then uploads the file: a large sweep's results are never one
    /// string in memory, and storage still gets a stream of known length.
    /// </summary>
    private async Task UploadAsync(string uri, SweepTable table, bool points, CancellationToken cancellationToken)
    {
        var path = Path.Combine(Path.GetTempPath(), "chaox-sweep-" + Guid.NewGuid().ToString("N"));
        await using var content = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 64 * 1024,
            FileOptions.DeleteOnClose | FileOptions.Asynchronous);
        await SweepTables.WriteCsvAsync(table, points, content, cancellationToken);
        content.Position = 0;
        await storage.UploadAsync(uri, content, "text/csv; charset=utf-8", cancellationToken);
    }

    private async Task EndAsync(Sweep sweep, SweepStatus status, string? message, string? code, CancellationToken cancellationToken)
    {
        string? error = null;
        if (message is not null)
        {
            var json = new JsonObject { ["message"] = message };
            if (code is not null)
                json["code"] = code;
            error = json.ToJsonString();
        }
        await operations.ApplyAsync(sweep, s => s.End(status, error), cancellationToken);
    }

    /// <summary>How a refusal to start a run ends the sweep, or null when it may pass.</summary>
    private static (SweepStatus Status, string Code)? Refusal(Exception exception) => exception switch
    {
        UsageLimitException => (SweepStatus.Partial, "usage-limit"),
        UsageForbiddenException => (SweepStatus.Partial, "usage-forbidden"),
        UsageRejectedException => (SweepStatus.Partial, "usage-rejected"),
        LimitReachedException { Limit: EntitlementKeys.Limits.StorageMb } => (SweepStatus.Partial, "limit-reached"),
        LimitReachedException => (SweepStatus.Failed, "limit-reached"),
        FeatureNotIncludedException => (SweepStatus.Failed, "feature-not-included"),
        ServerRunsDisabledException => (SweepStatus.Failed, "unavailable"),
        ValidationException => (SweepStatus.Failed, "invalid-input"),
        ProblemException { Status: 404 } => (SweepStatus.Failed, "not-found"),
        ProblemException { Status: >= 400 and < 500 } => (SweepStatus.Failed, "forbidden"),
        _ => null
    };
}
