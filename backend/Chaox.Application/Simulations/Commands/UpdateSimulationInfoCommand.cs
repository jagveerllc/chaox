using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Command to update simulation metadata (name, description, where on GitHub it comes from). What is null is removed.
/// </summary>
public sealed record UpdateSimulationInfoCommand(
    Guid SimulationId,
    Guid UserId,
    string Name,
    string? Description,
    string? GitHubUrl = null
) : IRequest;

public sealed class UpdateSimulationInfoCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    ILogger<UpdateSimulationInfoCommandHandler> logger
) : IRequestHandler<UpdateSimulationInfoCommand>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<UpdateSimulationInfoCommandHandler> _logger = logger;

    public async Task Handle(UpdateSimulationInfoCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            _repository, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);

        // Serialize with a combined code and metadata save, which checks the previous metadata under this lock.
        await _repository.ExecuteDataLockedAsync(request.SimulationId, async simulation =>
        {
            simulation.UpdateInfo(request.Name, request.Description);
            simulation.LinkToGitHub(request.GitHubUrl);
            await _repository.SaveChangesAsync(cancellationToken);
            return true;
        }, cancellationToken);

        _logger.LogInformation(
            "Updated simulation {SimulationId} info: Name={Name}",
            request.SimulationId,
            request.Name);
    }
}

public sealed class UpdateSimulationInfoCommandValidator : AbstractValidator<UpdateSimulationInfoCommand>
{
    public UpdateSimulationInfoCommandValidator()
    {
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.Name)
            .NotEmpty()
            .MaximumLength(Simulation.MaxNameLength);
        // The column holds 1,000 characters, as on create.
        RuleFor(x => x.Description)
            .MaximumLength(Simulation.MaxDescriptionLength);
        RuleFor(x => x.GitHubUrl).MustBeGitHubLink();
    }
}
