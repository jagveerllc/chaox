using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Profiles;

namespace Chaox.Application.Classes;

/// <summary>
/// Who does what with a class: everyone who can edit the simulation runs it, and whoever has its address takes a copy, as long as
/// they see whose simulation it is. Only people who are signed in: an API key or an assistant has no part in it.
/// </summary>
public sealed class ClassAccess(
    ISimulationRepository simulations, IClassRepository classes, IAccessControlService access, IMakers makers,
    IWorkspaceRepository workspaces, TimeProvider time, ICallerScope? scope = null)
{
    public async Task<SimulationClass> RequireOwnAsync(Guid userId, Guid simulationId, Guid classId, CancellationToken cancellationToken)
    {
        await RequireEditorAsync(userId, simulationId, cancellationToken);
        return await classes.FindAsync(classId, cancellationToken) is { } found && found.SimulationId == simulationId
            ? found
            : throw new RuleException(404, "Class not found.");
    }

    public Task<SimulationMembership> RequireEditorAsync(Guid userId, Guid simulationId, CancellationToken cancellationToken) =>
        ContentAccess.RequireSimulationAsync(simulations, access, userId, simulationId, WorkspacePermission.EditContent, cancellationToken);

    /// <summary>The class whose address the request came with, and whose simulation it is.</summary>
    /// <param name="userId">Null for someone who isn't signed in.</param>
    public async Task<(SimulationClass Class, Simulation Simulation, ProfileSummary Maker)> RequireInvitationAsync(
        Guid? userId, CancellationToken cancellationToken)
    {
        if (scope?.SecretLinkId is { } id && await classes.FindAsync(id, cancellationToken) is { } found &&
            await simulations.GetWithoutVersionsAsync(found.SimulationId, cancellationToken) is { HiddenAtUtc: null } simulation &&
            await workspaces.GetByIdAsync(simulation.WorkspaceId, cancellationToken) is { IsDeleted: false } workspace &&
            workspace.PlanAt(time).Included &&
            (await makers.FindAsync([simulation.WorkspaceId], userId, cancellationToken)).GetValueOrDefault(simulation.WorkspaceId) is { } maker)
            return (found, simulation, maker);
        throw new RuleException(404, "This link doesn't work. The class may have ended.");
    }
}
