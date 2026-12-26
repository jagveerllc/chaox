using Chaox.Application.Authorization;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Runs.EndNotices;

/// <summary>
/// Turns the email about the end of a run, or of a sweep, on or off. For a member of its workspace, whatever their role; a public
/// simulation or a secret link isn't enough.
/// </summary>
public sealed record SetEndNoticeCommand(Guid UserId, Guid? RunId, Guid? SweepId, bool Wanted) : IRequest;

public sealed class SetEndNoticeCommandHandler(
    IEndNoticeRepository notices,
    IRunRepository runs,
    ISweepRepository sweeps,
    ISimulationRepository simulations,
    IAccessControlService access) : IRequestHandler<SetEndNoticeCommand>
{
    public async Task Handle(SetEndNoticeCommand request, CancellationToken cancellationToken)
    {
        if (!request.Wanted)
        {
            await notices.RemoveAsync(request.UserId, request.RunId, request.SweepId, cancellationToken);
        }
        else if (request.RunId is { } runId)
        {
            var (run, _) = await RunAccess.RequireReadableAsync(runs, simulations, access, request.UserId, runId, cancellationToken);
            await RequireAsync(request.UserId, run.WorkspaceId, "Run", run.Status.IsTerminal(), cancellationToken);
            await notices.AddAsync(EndNotice.OfRun(request.UserId, runId), cancellationToken);
        }
        else if (request.SweepId is { } sweepId)
        {
            var (sweep, _) = await SweepAccess.RequireReadableAsync(sweeps, simulations, access, request.UserId, sweepId, cancellationToken);
            await RequireAsync(request.UserId, sweep.WorkspaceId, "Sweep", sweep.Status.IsTerminal(), cancellationToken);
            await notices.AddAsync(EndNotice.OfSweep(request.UserId, sweepId), cancellationToken);
        }
    }

    private async Task RequireAsync(Guid userId, Guid workspaceId, string what, bool ended, CancellationToken cancellationToken)
    {
        if (await access.GetMembershipAsync(userId, workspaceId, cancellationToken) is null)
            throw new RuleException(404, $"{what} not found.");
        if (ended)
            throw new RuleException(409, $"This {what.ToLowerInvariant()} has already ended.");
    }
}

/// <summary>The runs and sweeps whose end the person gets an email about.</summary>
public sealed record ListEndNoticesQuery(Guid UserId) : IRequest<IReadOnlyList<EndNotice>>;

public sealed class ListEndNoticesQueryHandler(IEndNoticeRepository notices)
    : IRequestHandler<ListEndNoticesQuery, IReadOnlyList<EndNotice>>
{
    public Task<IReadOnlyList<EndNotice>> Handle(ListEndNoticesQuery request, CancellationToken cancellationToken) =>
        notices.ListAsync(request.UserId, cancellationToken);
}
