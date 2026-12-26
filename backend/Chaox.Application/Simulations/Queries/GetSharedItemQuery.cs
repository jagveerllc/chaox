using Chaox.Application.Authorization;
using Chaox.Application.Classes;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>What the secret link that the request came with opens.</summary>
public sealed record GetSharedItemQuery(Guid? UserId) : IRequest<SharedItem>;

/// <param name="Simulation">The simulation it belongs to. Only its name is for everyone with the link.</param>
/// <param name="Class">The class whose copy it is.</param>
public sealed record SharedItem(SecretLink Link, SimulationReference Simulation, SimulationClass? Class);

public sealed class GetSharedItemQueryHandler(ISimulationRepository simulations, IClassRepository classes, IAccessControlService access)
    : IRequestHandler<GetSharedItemQuery, SharedItem>
{
    public async Task<SharedItem> Handle(GetSharedItemQuery request, CancellationToken cancellationToken)
    {
        if (await access.GetSecretLinkAsync(request.UserId, cancellationToken) is not { } link ||
            await simulations.GetWithoutVersionsAsync(link.SimulationId, cancellationToken) is not { } simulation)
            throw new RuleException(404, "This link doesn't work. It may have been switched off.");
        return new SharedItem(
            link, new SimulationReference(simulation.Id, simulation.Name),
            link.ClassId is { } id ? await classes.FindAsync(id, cancellationToken) : null);
    }
}
