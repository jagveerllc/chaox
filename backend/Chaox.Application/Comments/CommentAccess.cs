using Chaox.Application.Authorization;
using Chaox.Domain.Comments;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Comments;

/// <summary>What someone wants to read or comment on.</summary>
/// <param name="Id">Of the simulation (for its draft), the run or the sweep.</param>
public sealed record CommentTarget(CommentTargetKind Kind, Guid Id);

public enum CommentTargetKind
{
    Draft,
    Run,
    Sweep
}

/// <param name="Simulation">The simulation, without its versions.</param>
/// <param name="MakerId">Who made the simulation, run or sweep.</param>
/// <param name="Editor">Whether the reader may delete anyone's comment.</param>
/// <param name="LinkId">The secret link that let them in; null for a member of the workspace.</param>
public sealed record CommentReader(CommentPlace Place, Simulation Simulation, Guid MakerId, bool Editor, Guid? LinkId);

/// <summary>
/// Who reads comments, and who writes them once signed in: every member of the workspace, and whoever has the secret link to
/// exactly this draft, run or sweep. Nobody else, also where a simulation or its run is public.
/// </summary>
public sealed class CommentAccess(
    ISimulationRepository simulations, IRunRepository runs, ISweepRepository sweeps, IAccessControlService access)
{
    public async Task<CommentReader> RequireAsync(CommentTarget target, Guid? userId, CancellationToken cancellationToken)
    {
        if (await FindAsync(target, cancellationToken) is not var (place, makerId, simulation))
            throw new RuleException(404);
        if (userId is { } id && await access.GetSimulationAccessAsync(id, simulation, cancellationToken) is { } membership)
        {
            access.EnsureUsable(membership.Workspace);
            return new CommentReader(place, simulation, makerId, WorkspacePermissions.CanEditContent(membership.Role), null);
        }
        if (await access.GetSecretLinkAsync(userId, cancellationToken) is { } link && CommentPlace.Of(link) == place)
            return new CommentReader(place, simulation, makerId, Editor: false, link.Id);
        throw new RuleException(404);
    }

    /// <summary>What has no simulation, such as an assistant's own run, has no comments.</summary>
    private async Task<(CommentPlace Place, Guid MakerId, Simulation Simulation)?> FindAsync(CommentTarget target, CancellationToken cancellationToken)
    {
        var (place, makerId) = target.Kind switch
        {
            CommentTargetKind.Run => await runs.GetByIdAsync(target.Id, cancellationToken) is { SimulationId: { } of } run
                ? (new CommentPlace(of, RunId: run.Id), run.CreatedByUserId) : default,
            CommentTargetKind.Sweep => await sweeps.FindAsync(target.Id, cancellationToken) is { SimulationId: { } of } sweep
                ? (new CommentPlace(of, SweepId: sweep.Id), sweep.CreatedByUserId) : default,
            _ => (new CommentPlace(target.Id), (Guid?)null)
        };
        return place is not null && await simulations.GetWithoutVersionsAsync(place.SimulationId, cancellationToken) is { } simulation
            ? (place, makerId ?? simulation.CreatedByUserId, simulation)
            : null;
    }
}
