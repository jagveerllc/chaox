using Chaox.Application.Entitlements;
using Chaox.Domain.Workspaces;
using MediatR;

namespace Chaox.Application.Workspaces.Queries;

/// <summary>The caller's workspaces with their role and entitlements: personal first, then teams by name.</summary>
public sealed record ListMyWorkspacesQuery(Guid UserId) : IRequest<IReadOnlyList<WorkspaceView>>;

public class ListMyWorkspacesQueryHandler(
    IWorkspaceRepository workspaces,
    TimeProvider time,
    Authorization.ICallerScope? scope = null) : IRequestHandler<ListMyWorkspacesQuery, IReadOnlyList<WorkspaceView>>
{
    public async Task<IReadOnlyList<WorkspaceView>> Handle(ListMyWorkspacesQuery request, CancellationToken cancellationToken)
    {
        var memberships = await workspaces.ListForUserAsync(request.UserId, cancellationToken);
        // A caller limited to one workspace (an API key made for it) sees only that one.
        if (scope?.OnlyWorkspace is { } only)
            memberships = memberships.Where(m => m.Workspace.ExternalId == only).ToList();
        return WorkspaceView.Sorted(memberships.Select(m =>
            WorkspaceView.From(m.Workspace, m.Role, m.Workspace.PlanAt(time))));
    }
}
