using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;

namespace Chaox.Application.Authorization;

/// <summary>A simulation, its workspace and the caller's role there.</summary>
public sealed record SimulationMembership(Simulation Simulation, Workspace Workspace, WorkspaceRole Role);

/// <summary>
/// Who may see and change what. Content belongs to a workspace and every member of it can see it; what they may
/// change follows their role (<see cref="WorkspacePermissions"/>). Deleted workspaces and their content are hidden.
/// Public simulations (and their runs) can also be read by anyone who sees their maker (<see cref="ContentAccess.IsOpenToAsync"/>).
/// </summary>
public interface IAccessControlService
{
    /// <summary>The caller's membership of the (not deleted) workspace with this slug, or null.</summary>
    Task<WorkspaceMembership?> GetMembershipAsync(Guid userId, string slug, CancellationToken cancellationToken = default);

    /// <summary>The caller's membership of the (not deleted) workspace, or null.</summary>
    Task<WorkspaceMembership?> GetMembershipAsync(Guid userId, Guid workspaceId, CancellationToken cancellationToken = default);

    /// <summary>The simulation with the caller's role in its workspace, or null when they aren't a member there.</summary>
    Task<SimulationMembership?> GetSimulationAccessAsync(Guid userId, Simulation simulation, CancellationToken cancellationToken = default);

    /// <summary>
    /// Throws 403 <c>product-not-included</c> when the workspace's plan doesn't include Chaox. Every use of workspace
    /// content through membership checks this.
    /// </summary>
    void EnsureUsable(Workspace workspace);

    /// <summary>Whether the user (null: a visitor) sees the public work of the simulation's maker (<see cref="IMakers"/>).</summary>
    Task<bool> SeesMakerAsync(Guid? userId, Simulation simulation, CancellationToken cancellationToken = default);

    /// <summary>
    /// The secret link that this request came with, or null when there is none, it was switched off, or a moderator hid the
    /// simulation or its maker. It lets the caller read the one thing it opens and gives no other right. A link of a class
    /// (<see cref="SecretLink.ClassId"/>) is null too, unless the user can edit what the class was given and sees who took the copy.
    /// </summary>
    Task<SecretLink?> GetSecretLinkAsync(Guid? userId, CancellationToken cancellationToken = default);
}

/// <summary>What the current request limits its caller to, and what it opens for them. Background work has neither.</summary>
public interface ICallerScope
{
    /// <summary>The one workspace the caller may act in (an API key, a connected assistant), by its ID in Accounts; null for a person who is signed in.</summary>
    string? OnlyWorkspace { get; }

    /// <summary>The secret link or class link the request came with; null without one, or when its signature is wrong.</summary>
    Guid? SecretLinkId { get; }
}
