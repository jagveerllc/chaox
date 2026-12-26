using Chaox.Domain.Workspaces;
using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Saves the current version's source, with the parameter schema and runtime version the client's runtime read from it
/// (see <see cref="SimulationVersion.UpdateSource"/>: without a schema, a changed source clears the stored one).
/// </summary>
public sealed record UpdateSimulationCurrentVersionCommand(
    Guid SimulationId,
    Guid UserId,
    string SourceCode,
    System.Text.Json.JsonElement? ParamsSchema = null,
    string? RuntimeVersion = null,
    string? ExpectedRevision = null,
    IReadOnlyDictionary<string, string>? ExpectedFiles = null,
    SimulationSaveDetails? Details = null
) : IRequest<string>;

/// <summary>
/// The agent's save also changes shared metadata and can lock the previous private version. Check the
/// values read before the server check, then persist everything in a single SaveChanges call.
/// </summary>
public sealed record SimulationSaveDetails(
    string Name, string? Description, string? Readme, bool NewVersion, string? Notes,
    string ExpectedName, string? ExpectedDescription, string ExpectedReadme, bool ExpectedPublic)
{
    public void Apply(Simulation simulation)
    {
        if (simulation.IsPublic != ExpectedPublic || simulation.Name != ExpectedName ||
            (Description is not null && simulation.Description != ExpectedDescription) ||
            (Readme is not null && simulation.Readme != ExpectedReadme) ||
            (NewVersion && simulation.IsPublic))
            throw new DraftConflictException();

        if (NewVersion)
            simulation.CreateNewVersionFromCurrent(Notes, publish: false);
        simulation.UpdateInfo(Name, Description ?? simulation.Description);
        if (Readme is not null)
            simulation.UpdateReadme(Readme);
    }
}

public sealed class UpdateSimulationCurrentVersionCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    ILogger<UpdateSimulationCurrentVersionCommandHandler> logger
) : IRequestHandler<UpdateSimulationCurrentVersionCommand, string>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<UpdateSimulationCurrentVersionCommandHandler> _logger = logger;

    public async Task<string> Handle(UpdateSimulationCurrentVersionCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            _repository, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);

        _logger.LogInformation("Updating current version for simulation {SimulationId}", request.SimulationId);

        // Publishing, file changes and saves must serialize. Never save a stale tracked draft into a release.
        return await _repository.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            DraftRevision.Require(fresh.GetCurrentVersion(), request.ExpectedRevision, request.ExpectedFiles);
            request.Details?.Apply(fresh);
            fresh.UpdateCurrentVersionSource(
                request.SourceCode, SimulationSchemas.Normalize(request.ParamsSchema), request.RuntimeVersion);
            await _repository.SaveChangesAsync(cancellationToken);
            return DraftRevision.Of(fresh.GetCurrentVersion());
        }, cancellationToken);
    }
}

public sealed class UpdateSimulationCurrentVersionCommandValidator : AbstractValidator<UpdateSimulationCurrentVersionCommand>
{

    public UpdateSimulationCurrentVersionCommandValidator()
    {
        RuleFor(x => x.SimulationId)
            .NotEmpty();

        RuleFor(x => x.UserId)
            .NotEmpty();

        RuleFor(x => x.SourceCode)
            .NotEmpty()
            .WithinSourceLimit();

        RuleFor(x => x.ParamsSchema).MustBeParamsSchema();

        RuleFor(x => x.RuntimeVersion).MustBeRuntimeVersion();

        When(x => x.Details is not null, () =>
        {
            RuleFor(x => x.Details!.Name).NotEmpty().MaximumLength(Simulation.MaxNameLength);
            RuleFor(x => x.Details!.Description).MaximumLength(Simulation.MaxDescriptionLength);
            RuleFor(x => x.Details!.Readme).MaximumLength(Simulation.MaxReadmeLength);
            RuleFor(x => x.Details!.Notes).Must(SimulationVersion.NotesFit);
        });
    }
}


