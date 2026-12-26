using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Simulations;

/// <summary>What people may do with a simulation in their workspace's Deleted list: restore it, or delete it for good.</summary>
internal static class DeletedSimulations
{
    /// <summary>
    /// Changes a deleted simulation for someone who can edit in its workspace, under its data lock, so that of two people
    /// only the first one's change counts. Not found once it is no longer in the list. <paramref name="change"/> saves.
    /// </summary>
    public static async Task ChangeAsync(
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid userId,
        Guid simulationId,
        DateTime nowUtc,
        Func<Simulation, SimulationMembership, Task> change,
        CancellationToken cancellationToken)
    {
        var deleted = await simulations.GetDeletedAsync(simulationId, nowUtc, cancellationToken) ?? throw NotFound();
        var membership = await ContentAccess.RequireAsync(
            access, userId, deleted, WorkspacePermission.EditContent, cancellationToken);
        await simulations.ExecuteDataLockedAsync(simulationId, async fresh =>
        {
            if (!fresh.CanBeRestored(nowUtc))
                throw NotFound();
            await change(fresh, membership);
            return true;
        }, cancellationToken, evenDeleted: true);
    }

    private static RuleException NotFound() => new(404, "Simulation not found.");
}
