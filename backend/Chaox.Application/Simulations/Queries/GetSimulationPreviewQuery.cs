using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Runtime.Profiles;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>
/// What other sites show of a link to a simulation. One that a visitor can't open has no preview.
/// </summary>
public sealed record GetSimulationPreviewQuery(Guid Id, int? Version = null) : IRequest<SimulationPreview?>;

public sealed record SimulationPreview(
    Guid Id,
    string Name,
    string? Description,
    ProfileSummary? Author,
    string? ThumbnailSha256);

public sealed class GetSimulationPreviewQueryHandler(ISimulationRepository simulations, IMakers makers)
    : IRequestHandler<GetSimulationPreviewQuery, SimulationPreview?>
{
    public async Task<SimulationPreview?> Handle(GetSimulationPreviewQuery request, CancellationToken cancellationToken)
    {
        // Private checkpoints can leave gaps between public version numbers.
        var item = await simulations.GetPublicSummaryAsync(request.Id, request.Version, cancellationToken);
        if (item is null)
            return null;
        var authors = await makers.FindAsync([item.WorkspaceId], null, cancellationToken);
        return new SimulationPreview(item.Id, item.Name, item.Description, authors.GetValueOrDefault(item.WorkspaceId),
            item.ThumbnailSha256);
    }
}
