using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Moves a simulation to its workspace's Deleted list, for someone who can edit there. It stays there for
/// <see cref="Simulation.DaysToRestore"/> days. Its runs and sweeps are cancelled.
/// </summary>
/// <param name="Permanent">Erase one that is in the Deleted list now.</param>
public sealed record DeleteSimulationCommand(Guid SimulationId, Guid UserId, bool Permanent = false) : IRequest;

public sealed class DeleteSimulationCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    SimulationDeletion deletion,
    SimulationDeletionSignal deletions,
    TimeProvider time,
    ILogger<DeleteSimulationCommandHandler> logger
) : IRequestHandler<DeleteSimulationCommand>
{
    public async Task Handle(DeleteSimulationCommand request, CancellationToken cancellationToken)
    {
        var now = time.GetUtcNow().UtcDateTime;
        if (request.Permanent)
        {
            await DeletedSimulations.ChangeAsync(simulations, access, request.UserId, request.SimulationId, now, async (simulation, _) =>
            {
                simulation.DeleteForGood(now);
                await simulations.SaveChangesAsync(cancellationToken);
            }, cancellationToken);
            deletions.Wake();
            return;
        }

        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            fresh.Delete(now);
            await simulations.SaveChangesAsync(cancellationToken);
            return true;
        }, cancellationToken);
        logger.LogInformation("Simulation {SimulationId} deleted", request.SimulationId);

        try
        {
            await deletion.StopAsync(request.SimulationId, CancellationToken.None);
        }
        catch (Exception ex)
        {
            // It is deleted. The run status poller stops what is left, and a run that was being created meanwhile.
            logger.LogInformation("Runs of simulation {SimulationId} aren't stopped yet ({Reason})", request.SimulationId, ex.Message);
        }
    }
}

public sealed class DeleteSimulationCommandValidator : AbstractValidator<DeleteSimulationCommand>
{
    public DeleteSimulationCommandValidator()
    {
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
    }
}
