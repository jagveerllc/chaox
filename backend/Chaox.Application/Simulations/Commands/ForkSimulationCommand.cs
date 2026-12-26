using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Entitlements;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Forks (copies) a simulation. The fork copies a selected (default newest) published version's source code and data files (C16: the
/// manifest, and the objects copied server-side to the fork's prefix), starts private, and counts towards the target
/// workspace's <c>simulations</c> limit.
/// <list type="bullet">
/// <item>A public simulation can be forked by anyone into any workspace where they can edit (default: their
/// personal workspace).</item>
/// <item>A private simulation stays in its workspace: only that workspace's Members, Admins and Owners can fork it,
/// and only into the same workspace (the default). Anything else is 403 <c>fork-not-allowed</c>, so a copy can't
/// carry private content out of a team.</item>
/// </list>
/// </summary>
public sealed record ForkSimulationCommand(
    Guid SourceSimulationId,
    Guid UserId,
    string? TargetWorkspaceSlug,
    int? Version = null
) : IRequest<Guid>;

/// <summary>403 <c>fork-not-allowed</c>: a private simulation may only be copied within its own workspace, by editors.</summary>
public sealed class ForkNotAllowedException() : ProblemException(
    "fork-not-allowed", 403, "Fork not allowed",
    "A private simulation can only be copied within its own workspace, by its Members, Admins and Owners.");

public sealed class ForkSimulationCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    IWorkspaceRepository workspaces,
    TimeProvider time,
    DataFileObjects dataObjects,
    WorkspaceStorage room,
    ILogger<ForkSimulationCommandHandler> logger
) : IRequestHandler<ForkSimulationCommand, Guid>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<ForkSimulationCommandHandler> _logger = logger;

    public async Task<Guid> Handle(ForkSimulationCommand request, CancellationToken cancellationToken)
    {
        _logger.LogInformation(
            "Forking simulation {SourceSimulationId} for user {UserId} into {Workspace}",
            request.SourceSimulationId,
            request.UserId,
            request.TargetWorkspaceSlug);

        // Get the source simulation
        var source = await _repository.GetByIdAsync(request.SourceSimulationId, cancellationToken);
        if (source is null || !await ContentAccess.CanReadAsync(access, request.UserId, source, cancellationToken))
        {
            throw new RuleException(404, "Simulation not found.");
        }

        var target = await TargetAsync(source, request, cancellationToken);

        // A pin is immutable. Neither a missing pin nor a draft pin may silently pick different code or files.
        var published = source.Versions.Where(v => v.IsPublished);
        var sourceVersion = request.Version is { } number
            ? published.SingleOrDefault(v => v.VersionNumber == number)
              ?? throw new RuleException(404, "Published version not found.")
            : published.MaxBy(v => v.VersionNumber) ?? source.GetCurrentVersion();

        await room.RequireRoomAsync(target, sourceVersion.DataBytes, cancellationToken);
        await _repository.LoadCodeAsync(sourceVersion, cancellationToken);
        var forkedName = source.WorkspaceId == target.Id
            ? CopyName(source.Name)
            : source.Name;

        var forkedSimulation = source.Copy(sourceVersion, target.Id, request.UserId, forkedName);

        // A locked version's files never change, and the current one's objects outlive this copy unless a person deletes a
        // file meanwhile (then the copy fails, and so does the fork: try again).
        await dataObjects.SaveCopyAsync(source.Id, forkedSimulation.Id, sourceVersion.DataFiles, async () =>
        {
            await SimulationLimits.AddWithinLimitAsync(_repository, target.PlanAt(time), forkedSimulation, cancellationToken);
            return forkedSimulation.Id;
        }, cancellationToken);

        _logger.LogInformation(
            "Created forked simulation {ForkedId} from {SourceId}",
            forkedSimulation.Id,
            request.SourceSimulationId);

        return forkedSimulation.Id;
    }

    private static string CopyName(string name)
    {
        const string suffix = " (Copy)";
        var length = Math.Min(name.Length, Simulation.MaxNameLength - suffix.Length);
        if (char.IsHighSurrogate(name[length - 1]))
            length--;
        return name[..length] + suffix;
    }

    private async Task<Workspace> TargetAsync(Simulation source, ForkSimulationCommand request, CancellationToken cancellationToken)
    {
        if (!await ContentAccess.IsOpenToAsync(access, request.UserId, source, cancellationToken))
        {
            // Private content stays in its workspace (the caller is a member: they could read it).
            var membership = await access.GetMembershipAsync(request.UserId, source.WorkspaceId, cancellationToken)
                             ?? throw new RuleException(404, "Simulation not found.");
            access.EnsureUsable(membership.Workspace);
            var elsewhere = request.TargetWorkspaceSlug is { Length: > 0 } slug && slug != membership.Workspace.Slug;
            if (elsewhere || !membership.Role.Allows(WorkspacePermission.EditContent))
                throw new ForkNotAllowedException();
            return membership.Workspace;
        }

        var targetSlug = request.TargetWorkspaceSlug is { Length: > 0 } chosen
            ? chosen
            : (await workspaces.GetPersonalAsync(request.UserId, cancellationToken))?.Slug
              ?? throw new RuleException(404, "Workspace not found.");
        return (await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, targetSlug, WorkspacePermission.EditContent, cancellationToken)).Workspace;
    }
}

public sealed class ForkSimulationCommandValidator : AbstractValidator<ForkSimulationCommand>
{
    public ForkSimulationCommandValidator()
    {
        RuleFor(x => x.SourceSimulationId)
            .NotEmpty()
            .WithMessage("Source simulation ID is required");

        RuleFor(x => x.UserId)
            .NotEmpty()
            .WithMessage("New owner user ID is required");
    }
}
