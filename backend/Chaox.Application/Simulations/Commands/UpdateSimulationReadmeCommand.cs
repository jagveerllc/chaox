using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>Saves a simulation's readme.</summary>
/// <param name="ExpectedReadme">The readme that the change started from. When somebody saved another one since, nothing is saved.</param>
public sealed record UpdateSimulationReadmeCommand(Guid SimulationId, Guid UserId, string Readme, string? ExpectedReadme = null) : IRequest;

public sealed class UpdateSimulationReadmeCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    ILogger<UpdateSimulationReadmeCommandHandler> logger
) : IRequestHandler<UpdateSimulationReadmeCommand>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<UpdateSimulationReadmeCommandHandler> _logger = logger;

    public async Task Handle(UpdateSimulationReadmeCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            _repository, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);

        // Serialize with a combined code and metadata save, which checks the previous metadata under this lock.
        await _repository.ExecuteDataLockedAsync(request.SimulationId, async simulation =>
        {
            if (request.ExpectedReadme is { } expected && simulation.Readme != expected)
                throw new DraftConflictException();
            simulation.UpdateReadme(request.Readme);
            await _repository.SaveChangesAsync(cancellationToken);
            return true;
        }, cancellationToken);

        _logger.LogInformation(
            "Updated readme for simulation {SimulationId}",
            request.SimulationId);
    }
}

public sealed class UpdateSimulationReadmeCommandValidator : AbstractValidator<UpdateSimulationReadmeCommand>
{
    public UpdateSimulationReadmeCommandValidator()
    {
        RuleFor(x => x.SimulationId)
            .NotEmpty();

        RuleFor(x => x.UserId)
            .NotEmpty();

        RuleFor(x => x.Readme)
            .MaximumLength(Simulation.MaxReadmeLength)
            .WithMessage($"Readme must be at most {Simulation.MaxReadmeLength} characters");
    }
}
