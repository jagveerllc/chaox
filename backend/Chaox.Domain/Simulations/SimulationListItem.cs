namespace Chaox.Domain.Simulations;

/// <summary>
/// Public or workspace simulation summary. Does not include source code. <paramref name="Packages"/> and
/// <paramref name="HasDataFiles"/> describe the version the gallery shows: the latest published one, or the editable one
/// while none is published.
/// </summary>
/// <param name="Packages">The supported packages that version imports, stored form (<see cref="SimulationPackages.Format"/>).</param>
/// <param name="ThumbnailSha256">Its thumbnail's sha256, or null when it has none.</param>
/// <param name="Description">Its description, or null when it has none.</param>
/// <param name="ForkCount">How many simulations were forked from it (private ones included: only the number is shown).</param>
/// <param name="UpdatedAtUtc">
/// When the code lists show was last saved: in the gallery the latest published version's, in a workspace's list any
/// version's. Null where a list doesn't say.
/// </param>
/// <param name="Hidden">A moderator hid it. Only a workspace's own list has such a simulation.</param>
public sealed record SimulationListItem(
    Guid Id,
    Guid WorkspaceId,
    Guid CreatedByUserId,
    string Name,
    DateTime CreatedAtUtc,
    int VersionCount,
    bool IsPublic,
    string Packages = "",
    bool HasDataFiles = false,
    string? ThumbnailSha256 = null,
    string? Description = null,
    int ForkCount = 0,
    DateTime? UpdatedAtUtc = null,
    int PublishedVersionCount = 0,
    bool Hidden = false);

/// <summary>The orders a simulation list can come in.</summary>
public enum GallerySort
{
    /// <summary>Newest first (by creation).</summary>
    Newest,

    /// <summary>Most recently saved first (see <see cref="SimulationListItem.UpdatedAtUtc"/>).</summary>
    Updated,

    /// <summary>Most forked first, then newest.</summary>
    Forks,
}

/// <summary>
/// What the public gallery and a workspace's list may be narrowed to: simulations whose shown version (see
/// <see cref="SimulationListItem"/>) imports every one of <paramref name="Packages"/> (supported names), and, when
/// <paramref name="HasDataFiles"/> is set, that has data files (true) or none (false); with <paramref name="Query"/>,
/// those whose name or description contains every one of its words (case-insensitive); with <paramref name="Author"/>, those
/// of the person or Team with that ID in Accounts. <paramref name="Following"/> keeps, in the gallery only, those of the people
/// and Teams that the viewer follows.
/// </summary>
public sealed record GalleryFilter(
    IReadOnlyList<string> Packages, bool? HasDataFiles, string? Query = null, string? Author = null, bool Following = false)
{
    public static readonly GalleryFilter None = new([], null);

    /// <summary>The most words of a query that are matched; the rest are left out.</summary>
    public const int MaxQueryWords = 10;

    /// <summary>The longest query accepted, in characters.</summary>
    public const int MaxQueryLength = 200;

    /// <summary>The query's words, lower-cased, at most <see cref="MaxQueryWords"/> of them.</summary>
    public static IReadOnlyList<string> Words(string? query) =>
        (query ?? string.Empty).ToLowerInvariant()
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal)
            .Take(MaxQueryWords)
            .ToList();
}

/// <summary>
/// A simulation as agents list it (<c>list_simulations</c>): with its description, when any of its versions was last
/// updated, and its thumbnail's sha256 (null when it has none).
/// </summary>
public sealed record SimulationSearchItem(
    Guid Id,
    Guid WorkspaceId,
    string Name,
    string? Description,
    bool IsPublic,
    DateTime UpdatedAtUtc,
    string? ThumbnailSha256 = null);
