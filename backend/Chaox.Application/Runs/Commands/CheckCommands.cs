using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Commands;

/// <summary>
/// Checks a simulation on the server (C10 <c>/check</c>: import, <c>setup</c> and one step) and returns the C5 result.
/// A member who can edit its workspace may check it. The check gets the data files (C16) of <paramref name="Version"/>
/// (a version number; null is the current version), as a run of it would. When the checked code is the current
/// version's (no <paramref name="Source"/>, or the same text), the result's parameter schema and runtime version are
/// stored only if the same draft, source and files remain current when the check completes.
/// </summary>
/// <param name="Static">
/// Only read the source: none of it runs, and it gets no data files. Parameters of code that can't run aren't stored.
/// </param>
public sealed record CheckSimulationCommand(
    Guid UserId,
    Guid SimulationId,
    string? Source = null,
    JsonElement? Params = null,
    long? Seed = null,
    int? Version = null,
    string? ExpectedRevision = null,
    IReadOnlyDictionary<string, string>? ExpectedFiles = null,
    bool Static = false
) : IRequest<CheckResult>;

/// <summary>
/// Checks source that isn't saved anywhere (the editor's draft, the AI's code) on behalf of a member who can edit the
/// workspace. Nothing is stored.
/// </summary>
public sealed record CheckSourceCommand(
    Guid UserId,
    string WorkspaceSlug,
    string Source,
    JsonElement? Params = null,
    long? Seed = null
) : IRequest<CheckResult>;

public sealed class CheckSimulationCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    RunChecks checks,
    ILogger<CheckSimulationCommandHandler> logger
) : IRequestHandler<CheckSimulationCommand, CheckResult>
{
    public async Task<CheckResult> Handle(CheckSimulationCommand request, CancellationToken cancellationToken)
    {
        var membership = await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        checks.RequireEnabled();
        var simulation = membership.Simulation;
        var version = DataFiles.GetDataFilesQueryHandler.VersionOf(simulation, request.Version);
        await simulations.LoadCodeAsync(version, cancellationToken);
        // A second editor may have changed the draft before this request arrived. Validate the
        // saved snapshot we dispatch even when the caller overrides its source with a local edit.
        DraftRevision.Require(version, request.ExpectedRevision, request.ExpectedFiles);
        var source = request.Source ?? version.SourceCode;
        var files = DraftRevision.FilesOf(version);

        var result = await checks.CheckAsync(
            request.UserId, source, request.Params, request.Seed, cancellationToken,
            request.Static ? null : DataFiles.DataFileObjects.ForRun(simulation.Id, version), request.Static);

        if (string.Equals(source, version.SourceCode, StringComparison.Ordinal) && !version.IsLocked && (result.Ok || !request.Static))
        {
            string? schema = null;
            if (result.Params is { } reported)
            {
                schema = ParamsSchema.Normalize(reported, out var error);
                if (schema is null)
                    logger.LogWarning("The server check of simulation {SimulationId} reported parameters the API can't store: {Error}",
                        request.SimulationId, error);
            }
            var runtime = RunJson.IsRuntimeVersion(result.RuntimeVersion) ? result.RuntimeVersion : null;
            if (schema is not null || runtime is not null)
            {
                // Acquire the lock only after the external call. A file replacement can change the
                // reported parameters even when the source is unchanged. Never modify a release.
                var updated = await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
                {
                    var draft = fresh.GetCurrentVersion();
                    if (draft.Id != version.Id || draft.SourceCode != source || !DraftRevision.MatchesFiles(draft, files))
                        return false;
                    draft.RecordRuntimeResult(schema, runtime);
                    await simulations.SaveChangesAsync(cancellationToken);
                    return true;
                }, cancellationToken);
                if (!updated)
                    logger.LogInformation("Simulation {SimulationId} changed during check. Discarded stale schema",
                        request.SimulationId);
            }
        }
        return result;
    }
}

public sealed class CheckSourceCommandHandler(IAccessControlService access, RunChecks checks)
    : IRequestHandler<CheckSourceCommand, CheckResult>
{
    public async Task<CheckResult> Handle(CheckSourceCommand request, CancellationToken cancellationToken)
    {
        await WorkspaceAccess.RequireMemberAsync(access, request.UserId, request.WorkspaceSlug, WorkspacePermission.EditContent, cancellationToken);
        checks.RequireEnabled();
        return await checks.CheckAsync(request.UserId, request.Source, request.Params, request.Seed, cancellationToken);
    }
}

/// <summary>Server checks through the cloudrunner (C10 <c>/check</c>), shared by the check endpoints and the tool layer.</summary>
public sealed class RunChecks(ICloudRunnerService cloudRunner, IOptions<CloudRunnerServiceOptions> options)
{
    public bool Enabled => options.Value.CanSubmit;

    public void RequireEnabled()
    {
        if (!Enabled)
            throw new ServerRunsDisabledException();
    }

    /// <summary>
    /// The C5 result. A check the cloudrunner timed out (its 504) comes back as a failed result with a <c>limit</c>
    /// problem, so callers handle every outcome of the code the same way.
    /// </summary>
    /// <exception cref="CheckBusyException">Too many checks at once (503 <c>checks-busy</c>).</exception>
    /// <exception cref="CheckTimeUsedException">The person's checks used up their time (429 <c>check-time-used</c>).</exception>
    /// <exception cref="CloudRunnerUnavailableException">The cloudrunner failed (503 <c>cloud-runner-unavailable</c>).</exception>
    /// <param name="personId">Whose check it is: one person's checks can't take every place, nor run for hours.</param>
    /// <param name="data">The data files the check gets (C16): its simulation version's; none for source of no simulation.</param>
    /// <param name="onlyRead">Read the source without running it. One that takes too long says nothing about the code, so it throws.</param>
    public async Task<CheckResult> CheckAsync(
        Guid personId, string source, JsonElement? parameters, long? seed, CancellationToken cancellationToken, IReadOnlyList<RunDataFile>? data = null,
        bool onlyRead = false)
    {
        RequireEnabled();
        var paramsJson = parameters is null ? null : RunJson.NormalizeParams(parameters, out _);
        try
        {
            return await cloudRunner.CheckAsync(
                new CheckRequest(Guid.NewGuid(), personId, source, paramsJson, seed, data is { Count: > 0 } ? data : null, onlyRead), cancellationToken);
        }
        catch (CheckTimedOutException) when (!onlyRead)
        {
            return TimedOut();
        }
    }

    /// <summary>The C5 result of a check that didn't finish in time.</summary>
    public static CheckResult TimedOut()
    {
        var json = new JsonObject
        {
            ["ok"] = false,
            ["problems"] = new JsonArray(new JsonObject
            {
                ["severity"] = "error",
                ["message"] = "The check took too long: importing the simulation, setup() and one step() must finish within the " +
                              "server's check time limit. Look for an endless loop, or make setup lighter.",
                ["phase"] = "limit"
            }),
            ["timedOut"] = true
        };
        using var document = JsonDocument.Parse(json.ToJsonString());
        return new CheckResult(document.RootElement);
    }
}

public sealed class CheckSimulationCommandValidator : AbstractValidator<CheckSimulationCommand>
{
    public CheckSimulationCommandValidator()
    {
        RuleFor(x => x.Source!).NotEmpty().WithinSourceLimit().When(x => x.Source is not null);
        RuleFor(x => x.Params).Custom((value, context) =>
        {
            if (value is not null && RunJson.NormalizeParams(value, out var error) is null)
                context.AddFailure("params", error!);
        });
        RuleFor(x => x.Seed).InclusiveBetween(0, uint.MaxValue).When(x => x.Seed is not null);
        RuleFor(x => x.Version).GreaterThanOrEqualTo(1).When(x => x.Version is not null);
    }
}

public sealed class CheckSourceCommandValidator : AbstractValidator<CheckSourceCommand>
{
    public CheckSourceCommandValidator()
    {
        RuleFor(x => x.WorkspaceSlug).NotEmpty();
        RuleFor(x => x.Source).NotEmpty().WithinSourceLimit();
        RuleFor(x => x.Params).Custom((value, context) =>
        {
            if (value is not null && RunJson.NormalizeParams(value, out var error) is null)
                context.AddFailure("params", error!);
        });
        RuleFor(x => x.Seed).InclusiveBetween(0, uint.MaxValue).When(x => x.Seed is not null);
    }
}
