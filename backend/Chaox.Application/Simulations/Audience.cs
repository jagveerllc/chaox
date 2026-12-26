using Chaox.Application.Authorization;
using Chaox.Application.Simulations.Thumbnails;
using Chaox.Domain.Simulations;

namespace Chaox.Application.Simulations;

/// <summary>Saves a change of who can open a simulation: its visibility, or which of its versions are published.</summary>
public sealed class Audience(ISimulationRepository simulations, ThumbnailObjects thumbnails)
{
    /// <summary>
    /// Makes the change and saves it. A thumbnail may show a draft that nobody outside the workspace has seen, so a
    /// simulation that opens to everyone keeps it only when the author saw it first: when it is
    /// <paramref name="reviewedThumbnail"/>. Call it with the simulation's data lock held.
    /// </summary>
    /// <param name="reviewedThumbnail">The sha256 of the thumbnail the author was shown, or null when none was.</param>
    public async Task ChangeAsync(
        Simulation simulation, string? reviewedThumbnail, Action change, CancellationToken cancellationToken)
    {
        var wasOpen = ContentAccess.HasPublicVersion(simulation);
        change();
        var opens = !wasOpen && ContentAccess.HasPublicVersion(simulation);
        var removed = opens && simulation.ThumbnailSha256 != reviewedThumbnail ? simulation.RemoveThumbnail() : null;
        await simulations.SaveChangesAsync(cancellationToken);
        if (removed is not null)
            await thumbnails.DeleteQuietlyAsync(simulation.Id, removed);
    }
}
