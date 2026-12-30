using System.Security.Cryptography;
using System.Text.Json;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Storage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Workspaces;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Commands;

/// <summary>
/// Starts a server run of a simulation (a member who can edit its workspace), or a <b>scratch run</b> of code in a
/// workspace (<paramref name="WorkspaceSlug"/> instead of <paramref name="SimulationId"/>, with
/// <paramref name="Source"/>), and returns it once the cloudrunner has it (or it ended with an error). The run is
/// tracked: a quick run's wait (<see cref="RunWaiter"/>) reads it again.
/// </summary>
/// <param name="SimulationId">The simulation to run; null for a scratch run in <paramref name="WorkspaceSlug"/>.</param>
/// <param name="Source">The code to run; null runs the simulation's version (required for a scratch run).</param>
/// <param name="Params">Parameter values, a JSON object (see <see cref="RunJson.NormalizeParams"/>); null for none.</param>
/// <param name="Changes">New values of live parameters from a step on (see <see cref="RunJson.NormalizeChanges"/>); null for none.</param>
/// <param name="Seed">Null: a random seed, chosen and recorded here.</param>
/// <param name="Steps">Null: the simulation's <c>cx.settings</c>.</param>
/// <param name="Dt">Null: the simulation's <c>cx.settings</c>.</param>
/// <param name="TimeLimitSeconds">
/// Batch only; null: <c>Runs:Batch:DefaultTimeLimitSeconds</c>, or the workspace's <c>max_run_minutes</c> when that is
/// shorter.
/// </param>
/// <param name="CpuMillicores">Batch only; null: <c>Runs:Batch:DefaultCpuMillicores</c>.</param>
/// <param name="MemoryMb">Batch only; null: <c>Runs:Batch:DefaultMemoryMb</c>.</param>
/// <param name="WorkspaceSlug">A scratch run's workspace (only without <paramref name="SimulationId"/>).</param>
/// <param name="Version">
/// The version number whose code runs (when <paramref name="Source"/> is null) and that the run records when the code
/// is that version's; null: the current version.
/// </param>
/// <param name="ParentSweep">For the scheduler only, the sweep and its immutable input snapshot (C15).</param>
/// <param name="LlmTokenLimit">For the in-app assistant only (<see cref="Run.LlmTokenLimit"/>).</param>
/// <remarks>
/// Before anything runs, the workspace's entitlements are checked (<c>cloud</c>, <c>max_run_minutes</c>,
/// <c>concurrent_cloud_runs</c>) and the run's maximum cost is reserved with the usage meter (402 when there is no
/// budget). The run is then saved, under the workspace's lock so concurrent creations can't pass
/// <c>concurrent_cloud_runs</c>. From that save on, every way the run ends goes through <see cref="RunTransitions"/>,
/// which settles the reservation; a failure before it releases the reservation here.
/// </remarks>
public sealed record CreateRunCommand(
    Guid UserId,
    Guid? SimulationId,
    RunKind Kind,
    RunOrigin Origin = RunOrigin.Web,
    string? Source = null,
    JsonElement? Params = null,
    long? Seed = null,
    int? Steps = null,
    double? Dt = null,
    int? RecordEvery = null,
    int? TimeLimitSeconds = null,
    int? CpuMillicores = null,
    int? MemoryMb = null,
    string? WorkspaceSlug = null,
    int? Version = null,
    Sweep? ParentSweep = null,
    int? SweepIndex = null,
    string? ExpectedInputs = null,
    Guid? ReviewId = null,
    JsonElement? Changes = null,
    long? LlmTokenLimit = null
) : IRequest<Run>;

public sealed class CreateRunCommandHandler(
    ISimulationRepository simulationRepository,
    IRunRepository runRepository,
    ISweepRepository sweepRepository,
    IComputeReviewRepository reviews,
    IAccessControlService access,
    IUserRepository userRepository,
    WorkspaceStorage room,
    RunUsageSettlement usage,
    RunSubmitter submitter,
    RunTransitions transitions,
    IOptions<CloudRunnerServiceOptions> cloudRunner,
    IOptions<RunsOptions> runsOptions,
    TimeProvider time,
    ILogger<CreateRunCommandHandler> logger
) : IRequestHandler<CreateRunCommand, Run>
{
    public async Task<Run> Handle(CreateRunCommand request, CancellationToken cancellationToken)
    {
        Simulation? simulation = null;
        Workspace workspace;
        if (request.SimulationId is { } simulationId)
        {
            var membership = await ContentAccess.RequireSimulationAsync(
                simulationRepository, access, request.UserId, simulationId, WorkspacePermission.EditContent, cancellationToken);
            simulation = membership.Simulation;
            workspace = membership.Workspace;
        }
        else
        {
            // A scratch run: any Editor of the workspace, as for creating content there.
            workspace = (await WorkspaceAccess.RequireMemberAsync(
                access, request.UserId, request.WorkspaceSlug!, WorkspacePermission.EditContent, cancellationToken)).Workspace;
        }
        if (!cloudRunner.Value.CanSubmit)
            throw new ServerRunsDisabledException();
        var requester = await userRepository.GetByIdAsync(request.UserId, cancellationToken)
            ?? throw new RuleException(403, "User not found.");

        var plan = workspace.PlanAt(time);
        plan.RequireServerRuns();
        var (timeLimit, cpu, memory) = Resources(request, runsOptions.Value, plan.Limit(EntitlementKeys.Limits.MaxRunMinutes));
        plan.RequireTimeLimit(timeLimit);
        if (request.ParentSweep?.AllowsResources(timeLimit, cpu, memory) == false)
            throw new RuleException(400, "The server now requires more resources than approved for this sweep.");
        // A quick check before anything is reserved; the one that counts runs under the lock below.
        await RequireConcurrentRunAsync(plan, workspace.Id, request.ParentSweep, cancellationToken);
        // How much the run will record isn't known yet: it starts while there is any room.
        await room.RequireRoomAsync(workspace, 1, cancellationToken);

        var (source, versionId, data) = await CodeAsync(request, simulation, workspace.Id, cancellationToken);
        var run = new Run(
            workspace.Id,
            request.UserId,
            simulation?.Id,
            versionId,
            request.Kind,
            request.Origin,
            RunCode.Sha256(source),
            RunJson.NormalizeParams(request.Params, out _) ?? "{}",
            request.Seed ?? RandomSeed(),
            request.Steps,
            request.Dt,
            request.RecordEvery,
            cpu,
            memory,
            timeLimit,
            RunRetention.ExpiresAt(plan, time.GetUtcNow().UtcDateTime),
            publicationVerified: request.ParentSweep is null && versionId is { } id &&
                simulation is { IsPublic: true } && simulation.Versions.Any(v => v.Id == id && v.IsPublished),
            changesJson: RunJson.NormalizeChanges(request.Changes, out _),
            llmTokenLimit: request.LlmTokenLimit);
        if (request.ParentSweep is { } sweep)
            run.BelongToSweep(sweep.Id, request.SweepIndex ?? 0);

        await usage.ReserveAsync(run, workspace, requester, cancellationToken);
        try
        {
            // The session data lock must surround the workspace transaction. Confirm the snapshot
            // after waiting for concurrent mutations, then save pins and the run atomically.
            Task SaveAsync() => SaveWithinConcurrencyLimitAsync(plan, run, request.ParentSweep, request.ReviewId, cancellationToken);
            if (request.ParentSweep is null && simulation is not null && (data.Count > 0 || request.ExpectedInputs is not null))
            {
                await simulationRepository.ExecuteDataLockedAsync(simulation.Id, async fresh =>
                {
                    var (liveSource, liveVersionId, liveData) = await CodeAsync(request, fresh, workspace.Id, cancellationToken);
                    if (liveVersionId != versionId || liveSource != source || !data.SequenceEqual(liveData))
                        throw new DraftConflictException();
                    run.PinInputs(data.Select(file => file.Sha256));
                    await SaveAsync();
                    return true;
                }, cancellationToken);
            }
            else
            {
                await SaveAsync();
            }
        }
        catch (Exception ex)
        {
            await usage.ReleaseUnsavedAsync(run);
            // Its simulation was deleted since it was read: no run can be added to it (Runs.SimulationId refers to it).
            if (ex is ForeignKeyConstraintException)
                throw new RuleException(404, "Simulation not found.");
            throw;
        }

        // From its save on the run exists for everyone else, so it is submitted (or ended) even if the client goes
        // away: an abandoned submission would leave it Queued until the status poller gives up on it.
        try
        {
            var outcome = await submitter.SubmitAsync(run, source, CancellationToken.None, data);
            logger.LogInformation("Run {RunId} ({Kind}, {Origin}) of {Target}: {Outcome}", run.Id, run.Kind, run.Origin,
                simulation is null ? $"workspace {workspace.Id} (scratch)" : $"simulation {simulation.Id}", outcome);
        }
        catch (Exception ex)
        {
            // The run is saved and visible: end it through the transitions, which release its reservation.
            logger.LogError(ex, "Submitting run {RunId} failed", run.Id);
            await transitions.TryApplyAsync(
                run, r => r.Status == RunStatus.Queued && r.SubmittedAtUtc is null &&
                          r.MarkError(RunJson.ErrorMessage("The run could not be started on the server.")),
                CancellationToken.None);
        }

        return run;
    }

    /// <summary>
    /// The code to run, the version it is and the data files it gets (C16): a scratch run's source (no version, no
    /// files); else the request's source, or the chosen version's (the current one by default), recording that version
    /// when the code is its code. Either way the run gets the chosen version's files, so a draft runs with the files it
    /// would have once saved.
    /// </summary>
    private async Task<(string Source, Guid? VersionId, IReadOnlyList<RunDataFile> Data)> CodeAsync(
        CreateRunCommand request, Simulation? simulation, Guid workspaceId, CancellationToken cancellationToken)
    {
        if (request.ParentSweep is { } sweep)
        {
            if (sweep.WorkspaceId != workspaceId || sweep.SimulationId != simulation?.Id ||
                request.UserId != sweep.CreatedByUserId || request.Source != sweep.Source || !sweep.HasPinnedInputs())
                throw new InvalidOperationException("The sweep's inputs do not match this run.");
            return (sweep.Source, sweep.SimulationVersionId, sweep.DataFiles.OrderBy(f => f.Name, StringComparer.Ordinal)
                .Select(f => new RunDataFile(f.Name, f.Size, f.Sha256, DataFileObjects.Key(simulation!.Id, f.Sha256)))
                .ToList());
        }
        if (simulation is null)
            return (request.Source!, null, []);
        var version = request.Version is { } number
            ? simulation.Versions.FirstOrDefault(v => v.VersionNumber == number)
              ?? throw new RuleException(404, $"The simulation has no version {number}.")
            : simulation.GetCurrentVersion();
        await simulationRepository.LoadCodeAsync(version, cancellationToken);
        if (request.ExpectedInputs != null &&
            (request.Source != null || DraftRevision.InputsOf(version) != request.ExpectedInputs))
            throw new DraftConflictException();
        var source = request.Source ?? version.SourceCode;
        return (source, string.Equals(source, version.SourceCode, StringComparison.Ordinal) ? version.Id : null,
            DataFileObjects.ForRun(simulation.Id, version));
    }

    /// <summary>
    /// A quick run's fixed resources, or a batch run's: the request's, else the defaults, with the default time limit
    /// cut to the workspace's <paramref name="maxRunMinutes"/> (a time limit the caller asked for is checked against
    /// it instead).
    /// </summary>
    public static (int TimeLimitSeconds, int CpuMillicores, int MemoryMb) Resources(
        CreateRunCommand request, RunsOptions options, int? maxRunMinutes = null) =>
        request.Kind == RunKind.Quick
            ? (options.Quick.TimeLimitSeconds, options.Quick.CpuMillicores, options.Quick.MemoryMb)
            : (request.TimeLimitSeconds ?? DefaultBatchTimeLimit(options.Batch, maxRunMinutes),
               request.CpuMillicores ?? options.Batch.DefaultCpuMillicores,
               request.MemoryMb ?? options.Batch.DefaultMemoryMb);

    private static int DefaultBatchTimeLimit(BatchRunOptions batch, int? maxRunMinutes) =>
        maxRunMinutes is { } max
            ? (int)Math.Clamp((long)max * 60, 0, batch.DefaultTimeLimitSeconds)
            : batch.DefaultTimeLimitSeconds;

    /// <summary>A seed in 0..2^32-1, as the runtime would choose one, so the run can be reproduced.</summary>
    private static long RandomSeed() => BitConverter.ToUInt32(RandomNumberGenerator.GetBytes(4));

    /// <summary>
    /// Saves the new run, counting the workspace's active runs and inserting under its lock when it has a
    /// <c>concurrent_cloud_runs</c> limit.
    /// </summary>
    private async Task SaveWithinConcurrencyLimitAsync(
        WorkspaceEntitlements plan, Run run, Sweep? parent, Guid? reviewId, CancellationToken cancellationToken)
    {
        if (plan.Limit(EntitlementKeys.Limits.ConcurrentCloudRuns) is null)
        {
            await AddAsync();
            return;
        }

        await simulationRepository.ExecuteLockedAsync(run.WorkspaceId, async () =>
        {
            await RequireConcurrentRunAsync(plan, run.WorkspaceId, parent, cancellationToken);
            await AddAsync();
            return true;
        }, cancellationToken);

        async Task AddAsync()
        {
            if (parent is not null)
            {
                await sweepRepository.SaveChildAsync(parent, run, cancellationToken);
                return;
            }
            if (reviewId is { } review)
                await reviews.StageResultAsync(review, run.SimulationId!.Value, run.CreatedByUserId, run.Id, false, cancellationToken);
            await runRepository.AddAsync(run, cancellationToken);
            await runRepository.SaveChangesAsync(cancellationToken);
        }
    }

    /// <summary>
    /// Refuses a run over the workspace's <c>concurrent_cloud_runs</c>. A person is told when a sweep holds the slots
    /// (the scheduler, starting a sweep's own runs, only tries again).
    /// </summary>
    private async Task RequireConcurrentRunAsync(
        WorkspaceEntitlements plan, Guid workspaceId, Sweep? parent, CancellationToken cancellationToken)
    {
        if (plan.Limit(EntitlementKeys.Limits.ConcurrentCloudRuns) is not { } max)
            return;
        // Another run may have claimed a slot since the scheduler planned this pass.
        var capacity = parent is null ? max : WorkspacePlan.SweepCapacity(max);
        if (await runRepository.CountActiveInWorkspaceAsync(workspaceId, cancellationToken) < capacity)
            return;
        var sweep = parent is null ? await sweepRepository.GetBusiestInWorkspaceAsync(workspaceId, cancellationToken) : null;
        throw WorkspacePlan.NoFreeRun(max, sweep);
    }
}

public sealed class CreateRunCommandValidator : AbstractValidator<CreateRunCommand>
{
    public const int MaxSteps = 1_000_000;

    public CreateRunCommandValidator(IOptions<RunsOptions> options)
    {
        var batch = options.Value.Batch;

        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty().When(x => x.WorkspaceSlug is null);
        RuleFor(x => x.WorkspaceSlug)
            .Null().When(x => x.SimulationId is not null)
            .WithMessage("Give a simulation or a workspace, not both.");
        RuleFor(x => x.Source)
            .NotNull().When(x => x.SimulationId is null)
            .WithMessage("A scratch run needs source.");
        RuleFor(x => x.Version).Null().When(x => x.SimulationId is null).WithMessage("A scratch run has no version.");
        RuleFor(x => x.Version).GreaterThanOrEqualTo(1).When(x => x.Version is not null);
        RuleFor(x => x.SweepIndex).NotNull().GreaterThanOrEqualTo(0).When(x => x.ParentSweep is not null);
        RuleFor(x => x.Kind).Must(k => k is RunKind.Quick or RunKind.Batch).WithMessage("kind must be quick or batch.");
        RuleFor(x => x.Source!)
            .NotEmpty().WithMessage("source can't be empty; leave it out to run the current version.")
            .WithinSourceLimit()
            .When(x => x.Source is not null);
        RuleFor(x => x.Params).Custom((value, context) =>
        {
            if (RunJson.NormalizeParams(value, out var error) is null)
                context.AddFailure("params", error!);
        });
        RuleFor(x => x.Changes).Custom((value, context) =>
        {
            RunJson.NormalizeChanges(value, out var error);
            if (error is not null)
                context.AddFailure("changes", error);
        });
        RuleFor(x => x.Seed).InclusiveBetween(0, uint.MaxValue).When(x => x.Seed is not null);
        RuleFor(x => x.Steps).InclusiveBetween(1, MaxSteps).When(x => x.Steps is not null);
        RuleFor(x => x.Dt)
            .Must(dt => dt is > 0 and < 1e12 && double.IsFinite(dt.Value)).When(x => x.Dt is not null)
            .WithMessage("dt must be a positive number.");
        RuleFor(x => x.RecordEvery).InclusiveBetween(1, MaxSteps).When(x => x.RecordEvery is not null);

        RuleFor(x => x)
            .Must(x => x.TimeLimitSeconds is null && x.CpuMillicores is null && x.MemoryMb is null)
            .When(x => x.Kind == RunKind.Quick)
            .WithName("kind")
            .WithMessage("Quick runs have fixed resources; use a batch run to choose timeLimitSeconds, cpuMillicores or memoryMb.");
        RuleFor(x => x.TimeLimitSeconds)
            .InclusiveBetween(Run.MinTimeLimitSeconds, batch.MaxTimeLimitSeconds).When(x => x.TimeLimitSeconds is not null);
        RuleFor(x => x.CpuMillicores)
            .InclusiveBetween(RunsOptionsValidator.MinCpuMillicores, batch.MaxCpuMillicores).When(x => x.CpuMillicores is not null);
        RuleFor(x => x.MemoryMb)
            .InclusiveBetween(RunsOptionsValidator.MinMemoryMb, batch.MaxMemoryMb).When(x => x.MemoryMb is not null);
    }
}

/// <summary>
/// When a run expires: <c>run_retention_days</c> after it was created; never when the limit is unset or
/// <see cref="KeepForeverDays"/> or more (as long as a calendar can count). A negative limit counts as 0.
/// </summary>
public static class RunRetention
{
    /// <summary>100 years: a retention this long or longer keeps runs.</summary>
    public const int KeepForeverDays = 36_500;

    /// <summary>
    /// Null keeps the run. So does 0, which is a plan that has ended (<see cref="WorkspaceEntitlements.ValidUntil"/>), not
    /// a wish to delete what people save meanwhile.
    /// </summary>
    public static DateTime? ExpiresAt(WorkspaceEntitlements plan, DateTime createdAtUtc) =>
        plan.Limit(EntitlementKeys.Limits.RunRetentionDays) is { } days and > 0 and < KeepForeverDays
            ? createdAtUtc.AddDays(days)
            : null;
}
