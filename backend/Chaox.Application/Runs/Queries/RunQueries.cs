using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Runs.Queries;

/// <summary>A run, for anyone who can read its simulation (<paramref name="UserId"/> is null when signed out).</summary>
public sealed record GetRunQuery(Guid? UserId, Guid RunId) : IRequest<Run>;

public sealed class GetRunQueryHandler(IRunRepository runs, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<GetRunQuery, Run>
{
    public async Task<Run> Handle(GetRunQuery request, CancellationToken cancellationToken) =>
        (await RunAccess.RequireReadableAsync(runs, simulations, access, request.UserId, request.RunId, cancellationToken)).Run;
}

/// <summary>
/// What a run list may keep, as the caller wrote it (the C11 wire names, each list empty or null for all):
/// <c>status</c>, <c>kind</c> and <c>origin</c> keep runs with one of the values given, <c>q</c> those whose name or
/// note contains it (case ignored). <see cref="RunListRequestValidator"/> checks the values.
/// </summary>
public interface IRunListRequest
{
    IReadOnlyList<string>? Statuses { get; }
    IReadOnlyList<string>? Kinds { get; }
    IReadOnlyList<string>? Origins { get; }
    string? Search { get; }
}

/// <summary>
/// A simulation's runs, newest first, for anyone who can read it: every run for members of its workspace, only the
/// verified runs of published inputs for others (see <see cref="RunAccess"/>), narrowed by the filters (<see cref="IRunListRequest"/>).
/// </summary>
/// <param name="SweepId">Only this sweep's runs; null: the runs of no sweep.</param>
public sealed record ListRunsQuery(
    Guid? UserId,
    Guid SimulationId,
    string? Cursor = null,
    int? Limit = null,
    Guid? SweepId = null,
    IReadOnlyList<string>? Statuses = null,
    IReadOnlyList<string>? Kinds = null,
    IReadOnlyList<string>? Origins = null,
    string? Search = null)
    : IRequest<ListPage<Run>>, IRunListRequest;

public sealed class ListRunsQueryHandler(IRunRepository runs, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<ListRunsQuery, ListPage<Run>>
{
    public async Task<ListPage<Run>> Handle(ListRunsQuery request, CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(request.SimulationId, cancellationToken)
                         ?? throw new RuleException(404, "Simulation not found.");
        var member = await ContentAccess.IsMemberAsync(access, request.UserId, simulation, cancellationToken);
        if (!member && !await ContentAccess.IsOpenToAsync(access, request.UserId, simulation, cancellationToken))
            throw new RuleException(404, "Simulation not found.");
        return await runs.ListBySimulationAsync(
            request.SimulationId, request.Cursor, request.Limit, savedCodeOnly: !member, request.SweepId,
            RunListFilters.From(request), cancellationToken);
    }
}

public sealed class ListRunsQueryValidator : AbstractValidator<ListRunsQuery>
{
    public ListRunsQueryValidator()
    {
        Include(new RunListRequestValidator());
    }
}

/// <summary>
/// A workspace's runs, newest first, for its members (any role): every run, or with <paramref name="ScratchOnly"/> only
/// the scratch runs (code run without a simulation), narrowed by the filters (<see cref="IRunListRequest"/>).
/// </summary>
/// <param name="SweepId">Only this sweep's runs; null: the runs of no sweep.</param>
public sealed record ListWorkspaceRunsQuery(
    Guid UserId,
    string WorkspaceSlug,
    bool ScratchOnly,
    string? Cursor = null,
    int? Limit = null,
    Guid? SweepId = null,
    IReadOnlyList<string>? Statuses = null,
    IReadOnlyList<string>? Kinds = null,
    IReadOnlyList<string>? Origins = null,
    string? Search = null)
    : IRequest<ListPage<Run>>, IRunListRequest;

public sealed class ListWorkspaceRunsQueryHandler(IRunRepository runs, IAccessControlService access)
    : IRequestHandler<ListWorkspaceRunsQuery, ListPage<Run>>
{
    public async Task<ListPage<Run>> Handle(ListWorkspaceRunsQuery request, CancellationToken cancellationToken)
    {
        var membership = await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.WorkspaceSlug, WorkspacePermission.Read, cancellationToken);
        return await runs.ListByWorkspaceAsync(
            membership.Workspace.Id, request.ScratchOnly, request.Cursor, request.Limit, request.SweepId,
            RunListFilters.From(request), cancellationToken);
    }
}

public sealed class ListWorkspaceRunsQueryValidator : AbstractValidator<ListWorkspaceRunsQuery>
{
    public ListWorkspaceRunsQueryValidator()
    {
        Include(new RunListRequestValidator());
    }
}

/// <summary>
/// The filters of both run lists, named as in the query string: every value a wire name (<c>status</c>: the seven
/// statuses; <c>kind</c>: quick, batch, browser; <c>origin</c>: web, mcp, ai), at most as many as there are, and a
/// search (<c>q</c>) of at most <see cref="RunListFilter.MaxSearchLength"/> characters.
/// </summary>
public sealed class RunListRequestValidator : AbstractValidator<IRunListRequest>
{
    public RunListRequestValidator()
    {
        RuleFor(x => x.Statuses)
            .Must(values => values is null || values.Count <= Enum.GetValues<RunStatus>().Length)
            .WithMessage("status lists at most the seven statuses.")
            .OverridePropertyName("status");
        RuleForEach(x => x.Statuses)
            .Must(value => RunStatusExtensions.TryParseWire(value, out _))
            .WithMessage("status must be queued, running, completed, time_limit, failed, canceled or error.")
            .OverridePropertyName("status");
        RuleFor(x => x.Kinds)
            .Must(values => values is null || values.Count <= Enum.GetValues<RunKind>().Length)
            .WithMessage("kind lists at most the three kinds.")
            .OverridePropertyName("kind");
        RuleForEach(x => x.Kinds)
            .Must(value => RunStatusExtensions.TryParseKind(value, out _))
            .WithMessage("kind must be quick, batch or browser.")
            .OverridePropertyName("kind");
        RuleFor(x => x.Origins)
            .Must(values => values is null || values.Count <= Enum.GetValues<RunOrigin>().Length)
            .WithMessage("origin lists at most the three origins.")
            .OverridePropertyName("origin");
        RuleForEach(x => x.Origins)
            .Must(value => RunStatusExtensions.TryParseOrigin(value, out _))
            .WithMessage("origin must be web, mcp or ai.")
            .OverridePropertyName("origin");
        RuleFor(x => x.Search)
            .MaximumLength(RunListFilter.MaxSearchLength)
            .OverridePropertyName("q");
    }
}

/// <summary>Turns a checked <see cref="IRunListRequest"/> into the repository's <see cref="RunListFilter"/>.</summary>
public static class RunListFilters
{
    public static RunListFilter From(IRunListRequest request) =>
        new(
            Parse<RunStatus>(request.Statuses, RunStatusExtensions.TryParseWire),
            Parse<RunKind>(request.Kinds, RunStatusExtensions.TryParseKind),
            Parse<RunOrigin>(request.Origins, RunStatusExtensions.TryParseOrigin),
            string.IsNullOrWhiteSpace(request.Search) ? null : request.Search.Trim());

    private delegate bool TryParse<T>(string? value, out T parsed);

    private static IReadOnlyCollection<T>? Parse<T>(IReadOnlyList<string>? values, TryParse<T> parse)
    {
        if (values is null || values.Count == 0)
            return null;
        var parsed = new HashSet<T>();
        foreach (var value in values)
            if (parse(value, out var item))
                parsed.Add(item);
        return parsed;
    }
}
