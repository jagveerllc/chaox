using Chaox.Application.Authorization;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// A secret link to one of the simulation's runs or sweeps, or without either to its draft. The one that is there already, when
/// there is one: a thing has one address until that is switched off.
/// </summary>
public sealed record CreateSecretLinkCommand(Guid UserId, Guid SimulationId, Guid? RunId, Guid? SweepId) : IRequest<SecretLinkItem>;

public sealed class CreateSecretLinkCommandHandler(
    ISimulationRepository simulations,
    IRunRepository runs,
    ISweepRepository sweeps,
    ISecretLinkRepository links,
    IAccessControlService access,
    IMakers makers,
    TimeProvider time,
    ILogger<CreateSecretLinkCommandHandler> logger) : IRequestHandler<CreateSecretLinkCommand, SecretLinkItem>
{
    public async Task<SecretLinkItem> Handle(CreateSecretLinkCommand request, CancellationToken cancellationToken)
    {
        var membership = await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        await makers.RequirePublicAsync(membership.Workspace.Id, cancellationToken);
        if (request.RunId is { } runId && (await runs.GetByIdAsync(runId, cancellationToken))?.SimulationId != request.SimulationId)
            throw new RuleException(404, "Run not found.");
        if (request.SweepId is { } sweepId && (await sweeps.FindAsync(sweepId, cancellationToken))?.SimulationId != request.SimulationId)
            throw new RuleException(404, "Sweep not found.");

        if (await FindAsync(request, cancellationToken) is { } existing)
            return existing;
        await links.AddAsync(
            new SecretLink(request.SimulationId, request.RunId, request.SweepId, time.GetUtcNow().UtcDateTime), cancellationToken);
        logger.LogInformation("Simulation {SimulationId} has a new secret link", request.SimulationId);
        return (await FindAsync(request, cancellationToken))!;
    }

    private async Task<SecretLinkItem?> FindAsync(CreateSecretLinkCommand request, CancellationToken cancellationToken) =>
        (await links.ListAsync(request.SimulationId, cancellationToken))
        .FirstOrDefault(item => item.Link.ClassId is null && item.Link.RunId == request.RunId && item.Link.SweepId == request.SweepId);
}

public sealed class CreateSecretLinkCommandValidator : AbstractValidator<CreateSecretLinkCommand>
{
    public CreateSecretLinkCommandValidator() =>
        RuleFor(x => x.SweepId).Null().When(x => x.RunId is not null).WithMessage("A link opens a run or a sweep, not both.");
}
