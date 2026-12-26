using Chaox.Application.Classes;
using Chaox.Application.Entitlements;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;

namespace Chaox.Application.Authorization;

/// <inheritdoc />
/// <remarks>
/// A caller limited to one workspace (<see cref="ICallerScope"/>: an API key made for one) is a member of that
/// workspace only: every other membership reads as none, so content there is what anyone may see (public simulations
/// and their runs of saved code) and nothing more, on <c>/api</c> and through the MCP tools alike.
/// </remarks>
public class AccessControlService(
    IWorkspaceRepository workspaces,
    ISecretLinkRepository links,
    IClassRepository classes,
    ISimulationRepository simulations,
    IMakers makers,
    TimeProvider time,
    ICallerScope? scope = null) : IAccessControlService
{
    public async Task<WorkspaceMembership?> GetMembershipAsync(Guid userId, string slug, CancellationToken cancellationToken = default)
    {
        var workspace = await workspaces.GetBySlugAsync(slug, cancellationToken);
        return workspace is null ? null : await MembershipAsync(userId, workspace, cancellationToken);
    }

    public async Task<WorkspaceMembership?> GetMembershipAsync(Guid userId, Guid workspaceId, CancellationToken cancellationToken = default)
    {
        var workspace = await workspaces.GetByIdAsync(workspaceId, cancellationToken);
        return workspace is null ? null : await MembershipAsync(userId, workspace, cancellationToken);
    }

    public async Task<SimulationMembership?> GetSimulationAccessAsync(Guid userId, Simulation simulation, CancellationToken cancellationToken = default) =>
        await GetMembershipAsync(userId, simulation.WorkspaceId, cancellationToken) is { } membership
            ? new SimulationMembership(simulation, membership.Workspace, membership.Role)
            : null;

    public void EnsureUsable(Workspace workspace) => workspace.PlanAt(time).RequireIncluded();

    public async Task<bool> SeesMakerAsync(Guid? userId, Simulation simulation, CancellationToken cancellationToken = default) =>
        (await makers.FindAsync([simulation.WorkspaceId], userId, cancellationToken)).Count > 0;

    public async Task<SecretLink?> GetSecretLinkAsync(Guid? userId, CancellationToken cancellationToken = default)
    {
        if (scope?.SecretLinkId is not { } id || await links.FindAsync(id, cancellationToken) is not { } link ||
            await simulations.GetWithoutVersionsAsync(link.SimulationId, cancellationToken) is not { HiddenAtUtc: null } simulation)
            return null;
        // A link is the same for everyone who has it, signed in or not. One of a class is only for those behind the class.
        var works = link.ClassId is { } classId
            ? await CanOpenCopiesAsync(userId, classId, cancellationToken) && await SeesMakerAsync(userId, simulation, cancellationToken)
            : await SeesMakerAsync(null, simulation, cancellationToken);
        return works ? link : null;
    }

    /// <summary>Whether the person can edit what the class was given: the original, as long as it is there and no moderator hid it.</summary>
    private async Task<bool> CanOpenCopiesAsync(Guid? userId, Guid classId, CancellationToken cancellationToken) =>
        userId is { } id && scope?.OnlyWorkspace is null &&
        await classes.FindAsync(classId, cancellationToken) is { } of &&
        await simulations.GetWithoutVersionsAsync(of.SimulationId, cancellationToken) is { HiddenAtUtc: null } original &&
        await GetSimulationAccessAsync(id, original, cancellationToken) is { } membership &&
        membership.Workspace.PlanAt(time).Included && WorkspacePermissions.CanEditContent(membership.Role);

    private async Task<WorkspaceMembership?> MembershipAsync(Guid userId, Workspace workspace, CancellationToken cancellationToken)
    {
        if (workspace.IsDeleted)
            return null;
        if (scope?.OnlyWorkspace is { } only && workspace.ExternalId != only)
            return null;
        var member = await workspaces.GetMemberAsync(workspace.Id, userId, cancellationToken);
        return member is null ? null : new WorkspaceMembership(workspace, member.Role, member.JoinedAtUtc);
    }
}
