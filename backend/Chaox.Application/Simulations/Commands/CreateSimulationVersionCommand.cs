using Chaox.Domain.Workspaces;
using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Publishes the current version: it is locked with the publisher's <see cref="Notes"/> (plain text, what changed; at
/// most <see cref="SimulationVersion.MaxNotesLength"/> characters, optional), and a new editable version starts from its
/// source (with its parameter schema, runtime version and data files). A public simulation appears in the gallery once
/// it has a published version. It holds the simulation's data lock, so an upload can't land in the version as it is
/// being locked. Returns the revision of the new draft for guarded follow-up saves.
/// </summary>
/// <param name="CheckpointId">Publishes this private checkpoint instead, and leaves the current version as it is.</param>
/// <param name="IsPublic">Whether everyone can open the simulation from now on; null leaves that as it is.</param>
/// <param name="HideEarlier">The versions published before this one become private checkpoints.</param>
/// <param name="Thumbnail">The thumbnail the author was shown; see <see cref="Audience"/>.</param>
public sealed record CreateSimulationVersionCommand(
    Guid SimulationId,
    Guid UserId,
    string? Notes = null,
    string? ExpectedRevision = null,
    IReadOnlyDictionary<string, string>? ExpectedFiles = null,
    bool? ExpectedPublic = null,
    Guid? CheckpointId = null,
    bool? IsPublic = null,
    bool HideEarlier = false,
    string? Thumbnail = null
) : IRequest<string>;

public sealed class CreateSimulationVersionCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    IMakers makers,
    Audience audience,
    ILogger<CreateSimulationVersionCommandHandler> logger
) : IRequestHandler<CreateSimulationVersionCommand, string>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<CreateSimulationVersionCommandHandler> _logger = logger;

    public async Task<string> Handle(CreateSimulationVersionCommand request, CancellationToken cancellationToken)
    {
        var membership = await ContentAccess.RequireSimulationAsync(
            _repository, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        // Before the lock, because it may ask Accounts. A version for the workspace alone needs no handle.
        if (request.IsPublic ?? membership.Simulation.IsPublic)
            await makers.RequirePublicAsync(membership.Workspace.Id, cancellationToken);

        _logger.LogInformation("Creating new version for simulation {SimulationId}", request.SimulationId);

        return await _repository.ExecuteDataLockedAsync(request.SimulationId, async simulation =>
        {
            if (request.ExpectedPublic is { } expected && expected != simulation.IsPublic)
                throw new DraftConflictException();
            if (request.CheckpointId is { } id)
            {
                // The checkpoint identity binds both source and files because locked versions are immutable.
                var checkpoint = simulation.Versions.SingleOrDefault(v => v.Id == id);
                if (request.ExpectedPublic == null || checkpoint is not { IsLocked: true, IsPublished: false })
                    throw new DraftConflictException();
                await audience.ChangeAsync(simulation, request.Thumbnail, checkpoint.PublishCheckpoint, cancellationToken);
                return DraftRevision.Of(simulation.GetCurrentVersion());
            }
            DraftRevision.Require(simulation.GetCurrentVersion(), request.ExpectedRevision, request.ExpectedFiles);
            await audience.ChangeAsync(simulation, request.Thumbnail, () =>
            {
                if (request.HideEarlier)
                {
                    foreach (var version in simulation.Versions.Where(v => v.IsPublished))
                        version.Hide();
                }
                simulation.CreateNewVersionFromCurrent(request.Notes);
                if (request.IsPublic is { } isPublic)
                    simulation.SetVisibility(isPublic);
            }, cancellationToken);
            return DraftRevision.Of(simulation.GetCurrentVersion());
        }, cancellationToken);
    }
}

public sealed class CreateSimulationVersionCommandValidator : AbstractValidator<CreateSimulationVersionCommand>
{
    public CreateSimulationVersionCommandValidator()
    {
        RuleFor(x => x.SimulationId)
            .NotEmpty();

        RuleFor(x => x.UserId)
            .NotEmpty();

        RuleFor(x => x.Notes)
            .Must(SimulationVersion.NotesFit)
            .WithMessage($"Notes may be at most {SimulationVersion.MaxNotesLength} characters.");
    }
}


