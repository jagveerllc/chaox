using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using FluentValidation;
using FluentValidation.Results;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Sweeps;

public sealed class SweepInputsChangedException() : ProblemException(
    "sweep-inputs-changed", 409, "Simulation changed",
    "The simulation's code, version or data files changed while the sweep was checked. Review the inputs and try again.");

/// <summary>
/// Creates a sweep (C15) of a simulation (a member who can edit its workspace), or a <b>scratch sweep</b> of code in a
/// workspace (<paramref name="WorkspaceSlug"/> with <paramref name="Source"/>). The scheduler then starts its runs.
/// </summary>
/// <param name="Spec">The spec, camelCase (<see cref="SweepSpec"/>).</param>
/// <param name="Source">The code to sweep; null sweeps the simulation's version (required for a scratch sweep).</param>
/// <param name="Version">The version whose code runs when <paramref name="Source"/> is null; null: the current one.</param>
/// <param name="ExpectedRuns">The run count the person approved for the editor agent's batch.</param>
/// <remarks>
/// Before anything is saved: the server runs code (<c>CloudRunner:BaseUrl</c>), the workspace has the <c>cloud</c>
/// feature, the spec checks against the code's parameters (the version's stored schema for its own code, else a server
/// check of the code, which also refuses code that doesn't load), the sweep has at most <c>max_sweep_runs</c> and
/// <c>Runs:Sweeps:MaxRuns</c> runs, and its runs' time limit fits <c>max_run_minutes</c>. Nothing is reserved here: each
/// run reserves its own usage when the scheduler starts it.
/// </remarks>
public sealed record CreateSweepCommand(
    Guid UserId,
    Guid? SimulationId,
    JsonObject Spec,
    RunOrigin Origin = RunOrigin.Web,
    string? Source = null,
    string? WorkspaceSlug = null,
    int? Version = null,
    int? ExpectedRuns = null,
    string? ExpectedInputs = null,
    Guid? ReviewId = null
) : IRequest<Sweep>;

public sealed class CreateSweepCommandHandler(
    ISimulationRepository simulations,
    ISweepRepository sweeps,
    IComputeReviewRepository reviews,
    IAccessControlService access,
    RunChecks checks,
    SweepSignals signals,
    IOptions<CloudRunnerServiceOptions> cloudRunner,
    IOptions<RunsOptions> runsOptions,
    IOptions<SweepsOptions> sweepsOptions,
    TimeProvider time,
    ILogger<CreateSweepCommandHandler> logger
) : IRequestHandler<CreateSweepCommand, Sweep>
{
    public async Task<Sweep> Handle(CreateSweepCommand request, CancellationToken cancellationToken)
    {
        Simulation? simulation = null;
        Workspace workspace;
        if (request.SimulationId is { } simulationId)
        {
            var membership = await ContentAccess.RequireSimulationAsync(
                simulations, access, request.UserId, simulationId, WorkspacePermission.EditContent, cancellationToken);
            simulation = membership.Simulation;
            workspace = membership.Workspace;
        }
        else
        {
            workspace = (await WorkspaceAccess.RequireMemberAsync(
                access, request.UserId, request.WorkspaceSlug!, WorkspacePermission.EditContent, cancellationToken)).Workspace;
        }
        if (!cloudRunner.Value.CanSubmit)
            throw new ServerRunsDisabledException();

        var plan = workspace.PlanAt(time);
        plan.RequireServerRuns();

        var (source, version, ofVersion) = await CodeAsync(request, simulation, cancellationToken);
        var data = simulation is null || version is null ? [] : DataFiles.DataFileObjects.ForRun(simulation.Id, version);
        var schema = await SchemaAsync(request.UserId, source, ofVersion ? version : null, data, cancellationToken);
        var spec = SweepSpec.Parse(request.Spec, schema, sweepsOptions.Value.MaxRuns, runsOptions.Value.Batch);

        // A preview has no schema. Integer rounding can merge *or split* values that were distinct or
        // equal at the preview's floating-point precision. Bind consent to the final count before saving.
        if (request.Origin == RunOrigin.Ai && request.ExpectedRuns is null)
            throw new ValidationException([new ValidationFailure("axes", "The editor agent needs approval for this batch.")]);
        if (request.ExpectedRuns is { } expected && expected != spec.Total)
            throw new ValidationException([new ValidationFailure("axes",
                $"The resolved run count is {spec.Total}, but the approved count was {expected}. No sweep was started. " +
                "Propose explicit lists of axis values and ask for approval again.")]);

        plan.RequireSweepRuns(spec.Total);
        // Every run gets the same time limit; refuse now what each run would be refused.
        var (timeLimit, cpu, memory) = CreateRunCommandHandler.Resources(
            new CreateRunCommand(request.UserId, null, spec.Kind, TimeLimitSeconds: spec.TimeLimitSeconds,
                CpuMillicores: spec.CpuMillicores, MemoryMb: spec.MemoryMb), runsOptions.Value,
            plan.Limit(EntitlementKeys.Limits.MaxRunMinutes));
        plan.RequireTimeLimit(timeLimit);

        var sweep = new Sweep(
            workspace.Id,
            request.UserId,
            simulation?.Id,
            ofVersion ? version!.Id : null,
            request.Origin,
            spec.Kind,
            source,
            RunCode.Sha256(source),
            spec.ToJson().ToJsonString(),
            spec.Total,
            RunRetention.ExpiresAt(plan, time.GetUtcNow().UtcDateTime),
            version?.DataFiles ?? [])
        {
            ApprovedTimeLimitSeconds = request.ExpectedInputs == null ? null : timeLimit,
            ApprovedCpuMillicores = request.ExpectedInputs == null ? null : cpu,
            ApprovedMemoryMb = request.ExpectedInputs == null ? null : memory
        };

        async Task<bool> SaveAsync()
        {
            if (request.ReviewId is { } review)
                await reviews.StageResultAsync(review, request.SimulationId!.Value, request.UserId, sweep.Id, true, cancellationToken);
            await sweeps.AddAsync(sweep, cancellationToken);
            await sweeps.SaveChangesAsync(cancellationToken);
            return true;
        }

        if (simulation is null)
            await SaveAsync();
        else
        {
            // A server check may take seconds. Don't hold a lock across it. Re-read under the same lock as
            // uploads, publication and deletion, and commit the sweep and all its references together.
            await simulations.ExecuteDataLockedAsync(simulation.Id, async fresh =>
            {
                var (current, selected, saved) = await CodeAsync(request, fresh, cancellationToken);
                if (fresh.WorkspaceId != workspace.Id || selected?.Id != version!.Id || saved != ofVersion ||
                    current != source || !data.SequenceEqual(DataFiles.DataFileObjects.ForRun(fresh.Id, selected!)))
                    throw new SweepInputsChangedException();
                return await SaveAsync();
            }, cancellationToken);
        }
        logger.LogInformation("Sweep {SweepId} ({Total} runs, {Kind}, {Origin}) of {Target}", sweep.Id, sweep.Total, sweep.Kind,
            sweep.Origin, simulation is null ? $"workspace {workspace.Id} (scratch)" : $"simulation {simulation.Id}");
        signals.Wake();
        return sweep;
    }

    /// <summary>The code to sweep, the version it comes from, and whether it is that version's code.</summary>
    private async Task<(string Source, SimulationVersion? Version, bool OfVersion)> CodeAsync(
        CreateSweepCommand request, Simulation? simulation, CancellationToken cancellationToken)
    {
        if (simulation is null)
            return (request.Source!, null, false);
        var version = request.Version is { } number
            ? simulation.Versions.FirstOrDefault(v => v.VersionNumber == number)
              ?? throw new RuleException(404, $"The simulation has no version {number}.")
            : simulation.GetCurrentVersion();
        await simulations.LoadCodeAsync(version, cancellationToken);
        if (request.ExpectedInputs != null &&
            (request.Source != null || DraftRevision.InputsOf(version) != request.ExpectedInputs))
            throw new DraftConflictException();
        var source = request.Source ?? version.SourceCode;
        return (source, version, string.Equals(source, version.SourceCode, StringComparison.Ordinal));
    }

    /// <summary>
    /// The parameters the spec is checked against: the version's stored schema for its own code, else what a server
    /// check of the code (with the version's data files) finds. Code that doesn't load, or declares parameters the runtime refuses, can't be swept.
    /// </summary>
    private async Task<IReadOnlyList<SweepParam>> SchemaAsync(
        Guid userId, string source, SimulationVersion? version, IReadOnlyList<Runs.Services.RunDataFile> data, CancellationToken cancellationToken)
    {
        if (version?.ParamsSchemaJson is { } stored)
            return SweepParam.FromSchema(JsonNode.Parse(stored));

        // With the simulation's files, as its runs get them: code may read them when it loads.
        var check = await checks.CheckAsync(userId, source, null, null, cancellationToken, data);
        var blocking = new List<string>();
        if (check.Json.TryGetProperty("problems", out var problems) && problems.ValueKind == JsonValueKind.Array)
        {
            foreach (var problem in problems.EnumerateArray())
            {
                if (Text(problem, "severity") != "error" || Text(problem, "phase") is not ("load" or "params" or "limit"))
                    continue;
                var line = problem.TryGetProperty("line", out var l) && l.ValueKind == JsonValueKind.Number ? $"line {l}: " : string.Empty;
                blocking.Add(line + Text(problem, "message"));
            }
        }
        if (blocking.Count > 0 || check.Params is null)
            throw new ValidationException([new ValidationFailure("source",
                $"The code can't be swept: {(blocking.Count > 0 ? string.Join("; ", blocking.Take(5)) : "the server check found no parameters")}. Check it and fix it first.")]);
        return SweepParam.FromSchema(JsonNode.Parse(check.Params.Value.GetRawText()));
    }

    private static string? Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}

public sealed class CreateSweepCommandValidator : AbstractValidator<CreateSweepCommand>
{
    public CreateSweepCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty().When(x => x.WorkspaceSlug is null);
        RuleFor(x => x.WorkspaceSlug)
            .Null().When(x => x.SimulationId is not null)
            .WithMessage("Give a simulation or a workspace, not both.");
        RuleFor(x => x.Source)
            .NotNull().When(x => x.SimulationId is null)
            .WithMessage("A scratch sweep needs source.");
        RuleFor(x => x.Version).Null().When(x => x.SimulationId is null).WithMessage("A scratch sweep has no version.");
        RuleFor(x => x.Version).GreaterThanOrEqualTo(1).When(x => x.Version is not null);
        RuleFor(x => x.Source!)
            .NotEmpty().WithMessage("source can't be empty; leave it out to sweep the current version.")
            .WithinSourceLimit()
            .When(x => x.Source is not null);
        RuleFor(x => x.Spec).NotNull();
        RuleFor(x => x.Spec)
            .Must(spec => spec.ToJsonString().Length <= 256 * 1024)
            .When(x => x.Spec is not null)
            .WithName("spec")
            .WithMessage("A sweep spec is at most 256 KB of JSON.");
    }
}

/// <summary>
/// Cancels a sweep (an Editor of its workspace): see <see cref="SweepOperations.CancelAsync"/>. Whoever cancels it gets no email
/// about its end.
/// </summary>
public sealed record CancelSweepCommand(Guid UserId, Guid SweepId) : IRequest<Sweep>;

public sealed class CancelSweepCommandHandler(
    ISweepRepository sweeps, ISimulationRepository simulations, IAccessControlService access, SweepOperations operations,
    IEndNoticeRepository notices)
    : IRequestHandler<CancelSweepCommand, Sweep>
{
    public async Task<Sweep> Handle(CancelSweepCommand request, CancellationToken cancellationToken)
    {
        var (sweep, _) = await SweepAccess.RequireEditableAsync(sweeps, simulations, access, request.UserId, request.SweepId, cancellationToken);
        await operations.CancelAsync(sweep, cancellationToken);
        await notices.RemoveAsync(request.UserId, null, sweep.Id, cancellationToken);
        return sweep;
    }
}

/// <summary>Deletes a sweep with its runs and results (an Editor of its workspace): see <see cref="SweepOperations.DeleteSoonAsync"/>.</summary>
public sealed record DeleteSweepCommand(Guid UserId, Guid SweepId) : IRequest;

public sealed class DeleteSweepCommandHandler(
    ISweepRepository sweeps, ISimulationRepository simulations, IAccessControlService access, SweepOperations operations)
    : IRequestHandler<DeleteSweepCommand>
{
    public async Task Handle(DeleteSweepCommand request, CancellationToken cancellationToken)
    {
        var (sweep, _) = await SweepAccess.RequireEditableAsync(sweeps, simulations, access, request.UserId, request.SweepId, cancellationToken);
        await operations.DeleteSoonAsync(sweep, cancellationToken);
    }
}
