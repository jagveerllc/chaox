using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Sweeps;

/// <summary>
/// Sweep specifications, results and child runs are workspace content. Publishing a model does not
/// publish its experiments: only a <see cref="SecretLink"/> opens one to others. Members, Admins and Owners may cancel and delete a sweep.
/// </summary>
public static class SweepAccess
{
    public static async Task<(Sweep Sweep, Simulation? Simulation)> RequireReadableAsync(
        ISweepRepository sweeps,
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid? userId,
        Guid sweepId,
        CancellationToken cancellationToken)
    {
        var sweep = await sweeps.FindAsync(sweepId, cancellationToken) ?? throw new RuleException(404, "Sweep not found.");
        var simulation = await ContentAccess.RequireWorkAsync(simulations, access, userId, sweep.WorkspaceId, sweep.SimulationId, "Sweep", async _ =>
            await access.GetSecretLinkAsync(userId, cancellationToken) is { } link && link.OpensSweep(sweep.Id), cancellationToken);
        return (sweep, simulation);
    }

    public static async Task<(Sweep Sweep, WorkspaceMembership Membership)> RequireEditableAsync(
        ISweepRepository sweeps,
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid userId,
        Guid sweepId,
        CancellationToken cancellationToken)
    {
        var sweep = await sweeps.FindAsync(sweepId, cancellationToken) ?? throw new RuleException(404, "Sweep not found.");
        return (sweep, await ContentAccess.RequireEditableWorkAsync(
            simulations, access, userId, sweep.WorkspaceId, sweep.SimulationId, "Sweep", cancellationToken));
    }
}
