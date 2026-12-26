using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Workspaces;
using Chaox.Domain.Simulations;
using FluentValidation;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>
/// The public gallery: public simulations with a published version, narrowed to those whose latest published version
/// imports every one of <paramref name="Packages"/> (C7 names) and, when <paramref name="HasDataFiles"/> is set, has
/// data files (or none), and with <paramref name="Query"/> to those whose name or description has every one of its
/// words, with <paramref name="Author"/> to those of the person or Team with that profile ID, and with
/// <paramref name="Following"/> to those of the people and Teams that the user follows; in <paramref name="Sort"/>'s order
/// (<c>newest</c>, the default, <c>updated</c> or <c>forks</c>). It has only what the user (null: a visitor) may see.
/// </summary>
public sealed record ListSimulationsQuery(
    Guid? UserId = null,
    string? Cursor = null,
    int? Limit = null,
    IReadOnlyList<string>? Packages = null,
    bool? HasDataFiles = null,
    string? Query = null,
    string? Sort = null,
    string? Author = null,
    bool Following = false) : IRequest<ListPage<ListedSimulation>>, ISimulationListRequest;

/// <summary>A simulation in a list, with who made it. Null: they have no handle yet, or left.</summary>
public sealed record ListedSimulation(SimulationListItem Item, ProfileSummary? Author);

/// <summary>
/// The simulations of a workspace the caller belongs to (any role), narrowed and sorted like the gallery by the version
/// each one shows (its latest published one, else its editable one); <c>updated</c> counts saves of any version.
/// </summary>
public sealed record ListSimulationsByWorkspaceQuery(
    Guid UserId,
    string WorkspaceSlug,
    string? Cursor = null,
    int? Limit = null,
    IReadOnlyList<string>? Packages = null,
    bool? HasDataFiles = null,
    string? Query = null,
    string? Sort = null) : IRequest<ListPage<ListedSimulation>>, ISimulationListRequest;

/// <summary>What narrows and orders a list of simulations.</summary>
public interface ISimulationListRequest
{
    IReadOnlyList<string>? Packages { get; }
    bool? HasDataFiles { get; }
    string? Query { get; }
    string? Sort { get; }
}

public sealed class ListSimulationsQueryHandler(
    ISimulationRepository repository,
    IMakers makers
) : IRequestHandler<ListSimulationsQuery, ListPage<ListedSimulation>>
{
    public async Task<ListPage<ListedSimulation>> Handle(ListSimulationsQuery request, CancellationToken cancellationToken)
    {
        var filter = new GalleryFilter(
            request.Packages ?? [], request.HasDataFiles, request.Query,
            string.IsNullOrWhiteSpace(request.Author) ? null : request.Author, request.Following);
        var page = await repository.ListPublicAsync(
            request.UserId, request.Cursor, request.Limit, filter, GallerySorts.Parse(request.Sort), cancellationToken);
        return await page.WithAuthorsAsync(makers, request.UserId, cancellationToken);
    }
}

internal static class ListedSimulations
{
    public static async Task<ListPage<ListedSimulation>> WithAuthorsAsync(
        this ListPage<SimulationListItem> page, IMakers makers, Guid? userId, CancellationToken cancellationToken)
    {
        var authors = await makers.FindAsync(page.Items.Select(i => i.WorkspaceId), userId, cancellationToken);
        return page.With(page.Items.Select(i => new ListedSimulation(i, authors.GetValueOrDefault(i.WorkspaceId))).ToList());
    }
}

public sealed class ListSimulationsQueryValidator : AbstractValidator<ListSimulationsQuery>
{
    public ListSimulationsQueryValidator() => Include(new SimulationListRequestValidator<ListSimulationsQuery>());
}

public sealed class ListSimulationsByWorkspaceQueryValidator : AbstractValidator<ListSimulationsByWorkspaceQuery>
{
    public ListSimulationsByWorkspaceQueryValidator() => Include(new SimulationListRequestValidator<ListSimulationsByWorkspaceQuery>());
}

internal sealed class SimulationListRequestValidator<T> : AbstractValidator<T> where T : ISimulationListRequest
{
    public SimulationListRequestValidator()
    {
        RuleFor(x => x.Packages)
            .Must(PackageFilter.FitsSupported)
            .WithMessage(PackageFilter.TooManyMessage);
        RuleForEach(x => x.Packages)
            .Must(SimulationPackages.IsSupported)
            .WithMessage(_ => PackageFilter.UnknownMessage);
        RuleFor(x => x.Query)
            .MaximumLength(GalleryFilter.MaxQueryLength);
        RuleFor(x => x.Sort)
            .Must(GallerySorts.IsKnown)
            .WithMessage(GallerySorts.UnknownMessage);
    }
}

/// <summary>The <c>sort</c> parameter of simulation lists: <c>newest</c> (the default), <c>updated</c> or <c>forks</c>.</summary>
public static class GallerySorts
{
    private static readonly Dictionary<string, GallerySort> Names = new(StringComparer.OrdinalIgnoreCase)
    {
        ["newest"] = GallerySort.Newest,
        ["updated"] = GallerySort.Updated,
        ["forks"] = GallerySort.Forks,
    };

    public static bool IsKnown(string? name) => string.IsNullOrEmpty(name) || Names.ContainsKey(name);

    /// <summary>The order <paramref name="name"/> names; newest first when it is empty (or unknown).</summary>
    public static GallerySort Parse(string? name) =>
        !string.IsNullOrEmpty(name) && Names.TryGetValue(name, out var sort) ? sort : GallerySort.Newest;

    public const string UnknownMessage = "Sort by newest, updated or forks.";
}

/// <summary>The rules of the <c>packages</c> filter: at most every supported package (C7), each by its name.</summary>
internal static class PackageFilter
{
    public static bool FitsSupported(IReadOnlyList<string>? packages) =>
        packages is null || packages.Count <= SimulationPackages.Supported.Count;

    public static readonly string TooManyMessage = $"Name at most {SimulationPackages.Supported.Count} packages.";

    public static string UnknownMessage => $"Packages are filtered by name: {string.Join(", ", SimulationPackages.Supported)}.";
}

public sealed class ListSimulationsByWorkspaceQueryHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    IMakers makers
) : IRequestHandler<ListSimulationsByWorkspaceQuery, ListPage<ListedSimulation>>
{
    public async Task<ListPage<ListedSimulation>> Handle(ListSimulationsByWorkspaceQuery request, CancellationToken cancellationToken)
    {
        var membership = await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.WorkspaceSlug, WorkspacePermission.Read, cancellationToken);
        var filter = new GalleryFilter(request.Packages ?? [], request.HasDataFiles, request.Query);
        var page = await repository.ListByWorkspaceAsync(
            membership.Workspace.Id, request.Cursor, request.Limit, filter, GallerySorts.Parse(request.Sort), cancellationToken);
        return await page.WithAuthorsAsync(makers, request.UserId, cancellationToken);
    }
}
