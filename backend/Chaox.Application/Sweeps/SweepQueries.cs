using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Sweeps;

/// <summary>A sweep as the API shows it: the record, and how many of its runs are going.</summary>
public sealed record SweepView(Sweep Sweep, int Running);

/// <summary>A sweep, for anyone who may read it (<paramref name="UserId"/> is null when signed out).</summary>
public sealed record GetSweepQuery(Guid? UserId, Guid SweepId) : IRequest<SweepView>;

public sealed class GetSweepQueryHandler(ISweepRepository sweeps, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<GetSweepQuery, SweepView>
{
    public async Task<SweepView> Handle(GetSweepQuery request, CancellationToken cancellationToken)
    {
        var (sweep, _) = await SweepAccess.RequireReadableAsync(sweeps, simulations, access, request.UserId, request.SweepId, cancellationToken);
        return (await SweepViews.ForAsync(sweeps, [sweep], cancellationToken))[0];
    }
}

/// <summary>A simulation's sweeps, newest first: available only to workspace members.</summary>
public sealed record ListSweepsQuery(Guid? UserId, Guid SimulationId, string? Cursor = null, int? Limit = null)
    : IRequest<ListPage<SweepView>>;

public sealed class ListSweepsQueryHandler(ISweepRepository sweeps, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<ListSweepsQuery, ListPage<SweepView>>
{
    public async Task<ListPage<SweepView>> Handle(ListSweepsQuery request, CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(request.SimulationId, cancellationToken)
                         ?? throw new RuleException(404, "Simulation not found.");
        var member = await ContentAccess.IsMemberAsync(access, request.UserId, simulation, cancellationToken);
        if (!member && !await ContentAccess.IsOpenToAsync(access, request.UserId, simulation, cancellationToken))
            throw new RuleException(404, "Simulation not found.");
        if (!member)
            return new ListPage<SweepView>([], null);
        var page = await sweeps.ListBySimulationAsync(request.SimulationId, request.Cursor, request.Limit, savedCodeOnly: false, cancellationToken);
        return page.With(await SweepViews.ForAsync(sweeps, page.Items, cancellationToken));
    }
}

/// <summary>A workspace's sweeps, newest first, for its members; with <paramref name="ScratchOnly"/> only its scratch sweeps.</summary>
public sealed record ListWorkspaceSweepsQuery(Guid UserId, string WorkspaceSlug, bool ScratchOnly, string? Cursor = null, int? Limit = null)
    : IRequest<ListPage<SweepView>>;

public sealed class ListWorkspaceSweepsQueryHandler(ISweepRepository sweeps, IAccessControlService access)
    : IRequestHandler<ListWorkspaceSweepsQuery, ListPage<SweepView>>
{
    public async Task<ListPage<SweepView>> Handle(ListWorkspaceSweepsQuery request, CancellationToken cancellationToken)
    {
        var membership = await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.WorkspaceSlug, WorkspacePermission.Read, cancellationToken);
        var page = await sweeps.ListByWorkspaceAsync(membership.Workspace.Id, request.ScratchOnly, request.Cursor, request.Limit, cancellationToken);
        return page.With(await SweepViews.ForAsync(sweeps, page.Items, cancellationToken));
    }
}

/// <summary>A sweep's results (C15), for anyone who may read it.</summary>
public sealed record GetSweepResultsQuery(Guid? UserId, Guid SweepId) : IRequest<(SweepView View, SweepTable Table)>;

public sealed class GetSweepResultsQueryHandler(ISweepRepository sweeps, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<GetSweepResultsQuery, (SweepView View, SweepTable Table)>
{
    public async Task<(SweepView View, SweepTable Table)> Handle(GetSweepResultsQuery request, CancellationToken cancellationToken)
    {
        var (sweep, _) = await SweepAccess.RequireReadableAsync(sweeps, simulations, access, request.UserId, request.SweepId, cancellationToken);
        var view = (await SweepViews.ForAsync(sweeps, [sweep], cancellationToken))[0];
        return (view, await SweepViews.TableAsync(sweeps, sweep, cancellationToken));
    }
}

public static class SweepViews
{
    public static async Task<IReadOnlyList<SweepView>> ForAsync(ISweepRepository sweeps, IReadOnlyList<Sweep> list, CancellationToken cancellationToken)
    {
        var running = await sweeps.CountActiveChildrenAsync(list.Select(s => s.Id).ToList(), cancellationToken);
        return list.Select(s => new SweepView(s, running.GetValueOrDefault(s.Id))).ToList();
    }

    /// <summary>The sweep's results as they are now: its runs, and the ends recorded so far.</summary>
    public static async Task<SweepTable> TableAsync(ISweepRepository sweeps, Sweep sweep, CancellationToken cancellationToken) =>
        SweepTables.Build(
            SweepSpec.FromStored(sweep.SpecJson),
            await sweeps.GetChildrenAsync(sweep.Id, cancellationToken),
            await sweeps.GetResultsAsync(sweep.Id, cancellationToken));
}
