using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>The simulation's secret links, newest first, for those who can switch them off.</summary>
public sealed record ListSecretLinksQuery(Guid UserId, Guid SimulationId) : IRequest<IReadOnlyList<SecretLinkItem>>;

public sealed class ListSecretLinksQueryHandler(
    ISimulationRepository simulations,
    ISecretLinkRepository links,
    IAccessControlService access) : IRequestHandler<ListSecretLinksQuery, IReadOnlyList<SecretLinkItem>>
{
    public async Task<IReadOnlyList<SecretLinkItem>> Handle(ListSecretLinksQuery request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        return await links.ListAsync(request.SimulationId, cancellationToken);
    }
}
