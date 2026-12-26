using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Takes a published version back to a private checkpoint. Outside the workspace nobody can open it any more, nor the
/// runs of it and the links pinned to it. Hiding a hidden version changes nothing, and it can be published again.
/// </summary>
public sealed record HideSimulationVersionCommand(Guid SimulationId, Guid VersionId, Guid UserId) : IRequest;

public sealed class HideSimulationVersionCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    ILogger<HideSimulationVersionCommandHandler> logger
) : IRequestHandler<HideSimulationVersionCommand>
{
    public async Task Handle(HideSimulationVersionCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);

        await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            // The draft was never published.
            var version = fresh.Versions.SingleOrDefault(v => v.Id == request.VersionId && v.IsLocked)
                ?? throw new RuleException(404, "Version not found.");
            version.Hide();
            await simulations.SaveChangesAsync(cancellationToken);
            return true;
        }, cancellationToken);
        logger.LogInformation("Version {VersionId} of simulation {SimulationId} is hidden", request.VersionId, request.SimulationId);
    }
}

public sealed class HideSimulationVersionCommandValidator : AbstractValidator<HideSimulationVersionCommand>
{
    public HideSimulationVersionCommandValidator()
    {
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.VersionId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
    }
}
