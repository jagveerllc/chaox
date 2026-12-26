using Chaox.Application.Authorization;
using Chaox.Application.Classes;
using Chaox.Application.Common;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Profiles;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>
/// What a simulation's page says about where it comes from: its author, how many forks it has, and the simulation it
/// was forked from when <paramref name="CallerId"/> (null: anonymous) may read that one. The caller must already be
/// allowed to read the simulation itself.
/// </summary>
public sealed record GetSimulationAttributionQuery(
    Guid SimulationId,
    Guid WorkspaceId,
    Guid? ForkedFromId,
    Guid? CallerId) : IRequest<SimulationAttribution>;

/// <param name="ForkedFrom">The simulation it was forked from; null when it wasn't, that one is gone, or the caller may not read it.</param>
/// <param name="Class">The name of the class it is a copy of. Only for its workspace.</param>
public sealed record SimulationAttribution(ProfileSummary? Author, int ForkCount, SimulationReference? ForkedFrom, string? Class);

/// <summary>Another simulation, by id and name.</summary>
public sealed record SimulationReference(Guid Id, string Name);

public sealed class GetSimulationAttributionQueryHandler(
    ISimulationRepository simulations,
    IClassRepository classes,
    IAccessControlService access,
    IMakers makers
) : IRequestHandler<GetSimulationAttributionQuery, SimulationAttribution>
{
    public async Task<SimulationAttribution> Handle(GetSimulationAttributionQuery request, CancellationToken cancellationToken)
    {
        var authors = await makers.FindAsync([request.WorkspaceId], request.CallerId, cancellationToken);
        var forks = await simulations.CountForksAsync(request.SimulationId, cancellationToken);
        return new SimulationAttribution(
            authors.GetValueOrDefault(request.WorkspaceId),
            forks,
            await ForkedFromAsync(request, cancellationToken),
            await classes.FindNameByCopyAsync(request.SimulationId, cancellationToken));
    }

    private async Task<SimulationReference?> ForkedFromAsync(GetSimulationAttributionQuery request, CancellationToken cancellationToken)
    {
        if (request.ForkedFromId is not { } sourceId)
            return null;
        var source = await simulations.GetByIdAsync(sourceId, cancellationToken);
        if (source is null)
            return null;
        if (await ContentAccess.IsOpenToAsync(access, request.CallerId, source, cancellationToken))
            return new SimulationReference(source.Id, source.Name);
        if (request.CallerId is not { } callerId
            || await access.GetSimulationAccessAsync(callerId, source, cancellationToken) is not { } membership)
            return null;
        try
        {
            access.EnsureUsable(membership.Workspace);
        }
        catch (ProblemException)
        {
            // A workspace the caller can't use now (not ready, or without Chaox): its names stay unshown.
            return null;
        }
        return new SimulationReference(source.Id, source.Name);
    }
}
