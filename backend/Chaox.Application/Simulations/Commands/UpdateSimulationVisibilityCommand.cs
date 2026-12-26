using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>Opens a simulation's published versions to everyone, or only to its workspace.</summary>
/// <param name="Thumbnail">The thumbnail the author was shown; see <see cref="Audience"/>.</param>
public sealed record UpdateSimulationVisibilityCommand(
    Guid SimulationId,
    Guid UserId,
    bool IsPublic,
    string? Thumbnail = null
) : IRequest;

public sealed class UpdateSimulationVisibilityCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    IMakers makers,
    Audience audience,
    ILogger<UpdateSimulationVisibilityCommandHandler> logger
) : IRequestHandler<UpdateSimulationVisibilityCommand>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<UpdateSimulationVisibilityCommandHandler> _logger = logger;

    public async Task Handle(UpdateSimulationVisibilityCommand request, CancellationToken cancellationToken)
    {
        var membership = await ContentAccess.RequireSimulationAsync(
            _repository, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        if (request.IsPublic)
            await makers.RequirePublicAsync(membership.Workspace.Id, cancellationToken);

        _logger.LogInformation(
            "Updating visibility for simulation {SimulationId} to {IsPublic}",
            request.SimulationId,
            request.IsPublic);

        await _repository.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            await audience.ChangeAsync(
                fresh, request.Thumbnail, () => fresh.SetVisibility(request.IsPublic), cancellationToken);
            return true;
        }, cancellationToken);
    }
}

public sealed class UpdateSimulationVisibilityCommandValidator : AbstractValidator<UpdateSimulationVisibilityCommand>
{
    public UpdateSimulationVisibilityCommandValidator()
    {
        RuleFor(x => x.SimulationId)
            .NotEmpty();

        RuleFor(x => x.UserId)
            .NotEmpty();
    }
}


