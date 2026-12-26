using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Simulations;
using FluentValidation;
using MediatR;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Brings a simulation back from the Deleted list as it was, for someone who can edit in its workspace. It counts toward
/// the plan's <c>simulations</c> limit again, so a full workspace refuses it (402 <c>limit-reached</c>).
/// </summary>
public sealed record RestoreSimulationCommand(Guid SimulationId, Guid UserId) : IRequest;

public sealed class RestoreSimulationCommandHandler(ISimulationRepository simulations, IAccessControlService access, TimeProvider time)
    : IRequestHandler<RestoreSimulationCommand>
{
    public Task Handle(RestoreSimulationCommand request, CancellationToken cancellationToken) =>
        DeletedSimulations.ChangeAsync(
            simulations, access, request.UserId, request.SimulationId, time.GetUtcNow().UtcDateTime, (simulation, membership) =>
                SimulationLimits.SaveWithinLimitAsync(simulations, membership.Workspace.PlanAt(time), simulation.WorkspaceId, () =>
                {
                    simulation.Restore();
                    return simulations.SaveChangesAsync(cancellationToken);
                }, cancellationToken), cancellationToken);
}

public sealed class RestoreSimulationCommandValidator : AbstractValidator<RestoreSimulationCommand>
{
    public RestoreSimulationCommandValidator()
    {
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
    }
}
