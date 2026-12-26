using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>A workspace's Deleted list, the last deleted first, for its members who can restore from it.</summary>
public sealed record ListDeletedSimulationsQuery(Guid UserId, string WorkspaceSlug, string? Cursor = null, int? Limit = null)
    : IRequest<ListPage<DeletedSimulation>>;

public sealed class ListDeletedSimulationsQueryHandler(ISimulationRepository simulations, IAccessControlService access, TimeProvider time)
    : IRequestHandler<ListDeletedSimulationsQuery, ListPage<DeletedSimulation>>
{
    public async Task<ListPage<DeletedSimulation>> Handle(ListDeletedSimulationsQuery request, CancellationToken cancellationToken)
    {
        var membership = await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.WorkspaceSlug, WorkspacePermission.EditContent, cancellationToken);
        return await simulations.ListDeletedAsync(
            membership.Workspace.Id, time.GetUtcNow().UtcDateTime, request.Cursor, request.Limit, cancellationToken);
    }
}
