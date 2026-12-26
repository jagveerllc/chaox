using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Authorization;

/// <summary>
/// Shared authorization for simulations (and what hangs off them: versions, runs). Content
/// the caller can't see surfaces as not found, so callers can't tell "no such id" from "not yours"; a member whose
/// role doesn't allow the action (a Viewer editing) gets 403. Access through membership also checks that the account
/// is ready and the workspace includes Chaox (<see cref="IAccessControlService.EnsureUsable"/>).
/// </summary>
public static class ContentAccess
{
    public static async Task<SimulationMembership> RequireSimulationAsync(
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid userId,
        Guid simulationId,
        WorkspacePermission permission,
        CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(simulationId, cancellationToken)
                         ?? throw new RuleException(404, "Simulation not found.");
        return await RequireAsync(access, userId, simulation, permission, cancellationToken);
    }

    public static async Task<SimulationMembership> RequireAsync(
        IAccessControlService access,
        Guid userId,
        Simulation simulation,
        WorkspacePermission permission,
        CancellationToken cancellationToken)
    {
        var membership = await access.GetSimulationAccessAsync(userId, simulation, cancellationToken)
                         ?? throw new RuleException(404, "Simulation not found.");
        access.EnsureUsable(membership.Workspace);
        EnsureAllowed(membership.Role, permission);
        return membership;
    }

    /// <summary>
    /// Whether its workspace made it public. Requires a loaded version list: a visibility flag alone never exposes a working
    /// draft. Who may open it then, <see cref="IsOpenToAsync"/> says.
    /// </summary>
    public static bool HasPublicVersion(Simulation simulation) =>
        simulation.IsPublic && simulation.Versions.Any(v => v.IsPublished);

    /// <summary>
    /// Whether <paramref name="userId"/> (null when signed out) finds the simulation without being a member: it has a public
    /// release, no moderator hid it, and they see its maker.
    /// </summary>
    public static async Task<bool> IsOpenToAsync(
        IAccessControlService access, Guid? userId, Simulation simulation, CancellationToken cancellationToken) =>
        HasPublicVersion(simulation) && simulation.HiddenAtUtc is null &&
        await access.SeesMakerAsync(userId, simulation, cancellationToken);

    /// <summary>
    /// Whether <paramref name="userId"/> (null when signed out) may read the simulation: it is open to them, or they are a
    /// member of its workspace. Membership access checks readiness and inclusion, and throws when they fail.
    /// </summary>
    public static async Task<bool> CanReadAsync(
        IAccessControlService access, Guid? userId, Simulation simulation, CancellationToken cancellationToken) =>
        await IsMemberAsync(access, userId, simulation, cancellationToken) ||
        await IsOpenToAsync(access, userId, simulation, cancellationToken);

    /// <summary>Whether the caller is a member (any role) of the simulation's workspace, and that workspace usable.</summary>
    public static async Task<bool> IsMemberAsync(
        IAccessControlService access, Guid? userId, Simulation simulation, CancellationToken cancellationToken)
    {
        if (userId is { } id && await access.GetSimulationAccessAsync(id, simulation, cancellationToken) is { } membership)
        {
            access.EnsureUsable(membership.Workspace);
            return true;
        }
        return false;
    }

    /// <summary>
    /// For reading a run or a sweep, which belongs to a simulation or, without one, to its workspace alone: members may, and
    /// <paramref name="others"/> says who else.
    /// </summary>
    /// <returns>Its simulation, or null when it has none.</returns>
    public static async Task<Simulation?> RequireWorkAsync(
        ISimulationRepository simulations, IAccessControlService access, Guid? userId, Guid workspaceId, Guid? simulationId, string what,
        Func<Simulation, Task<bool>> others, CancellationToken cancellationToken)
    {
        if (simulationId is not { } id)
        {
            if (userId is not { } user || await access.GetMembershipAsync(user, workspaceId, cancellationToken) is not { } membership)
                throw NotFound(what);
            access.EnsureUsable(membership.Workspace);
            return null;
        }
        return await simulations.GetByIdAsync(id, cancellationToken) is { } simulation &&
               (await IsMemberAsync(access, userId, simulation, cancellationToken) || await others(simulation))
            ? simulation
            : throw NotFound(what);
    }

    /// <summary>As <see cref="RequireWorkAsync"/>, for changing it: 404 to those who aren't members, 403 to a Viewer.</summary>
    public static async Task<WorkspaceMembership> RequireEditableWorkAsync(
        ISimulationRepository simulations, IAccessControlService access, Guid userId, Guid workspaceId, Guid? simulationId, string what,
        CancellationToken cancellationToken)
    {
        if (simulationId is { } id)
        {
            var simulation = await simulations.GetByIdAsync(id, cancellationToken) ?? throw NotFound(what);
            var editor = await RequireAsync(access, userId, simulation, WorkspacePermission.EditContent, cancellationToken);
            return new WorkspaceMembership(editor.Workspace, editor.Role);
        }
        var membership = await access.GetMembershipAsync(userId, workspaceId, cancellationToken) ?? throw NotFound(what);
        access.EnsureUsable(membership.Workspace);
        EnsureAllowed(membership.Role, WorkspacePermission.EditContent);
        return membership;
    }

    private static RuleException NotFound(string what) => new(404, $"{what} not found.");

    /// <summary>Whether the request came with a secret link to the simulation's draft, as it is saved now.</summary>
    public static async Task<bool> OpensDraftAsync(
        IAccessControlService access, Guid? userId, Simulation simulation, CancellationToken cancellationToken) =>
        await access.GetSecretLinkAsync(userId, cancellationToken) is { } link && link.OpensDraftOf(simulation);

    private static void EnsureAllowed(WorkspaceRole role, WorkspacePermission permission)
    {
        if (!role.Allows(permission))
            throw new RuleException(403, permission == WorkspacePermission.EditContent
                ? "Viewers can't change content in this workspace."
                : "Your role in this workspace doesn't allow this.");
    }
}
