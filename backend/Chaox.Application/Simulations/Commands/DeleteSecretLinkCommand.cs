using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>Switches a secret link off for good; for the link of a class this is leaving it. One that is gone already is fine.</summary>
public sealed record DeleteSecretLinkCommand(Guid UserId, Guid SimulationId, Guid LinkId) : IRequest;

public sealed class DeleteSecretLinkCommandHandler(
    ISimulationRepository simulations,
    ISecretLinkRepository links,
    IAccessControlService access,
    ILogger<DeleteSecretLinkCommandHandler> logger) : IRequestHandler<DeleteSecretLinkCommand>
{
    public async Task Handle(DeleteSecretLinkCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        if (await links.FindAsync(request.LinkId, cancellationToken) is not { } link || link.SimulationId != request.SimulationId)
            return;
        await links.DeleteAsync(link, cancellationToken);
        logger.LogInformation("A secret link of simulation {SimulationId} is off", request.SimulationId);
    }
}
