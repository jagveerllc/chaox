using Chaox.Application.Authorization;
using Chaox.Application.DataFiles;
using Chaox.Application.Entitlements;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Workspaces;
using MediatR;

namespace Chaox.Application.Classes;

/// <summary>What the class says whose address the request came with.</summary>
/// <param name="UserId">Null for someone who isn't signed in.</param>
public sealed record GetInvitationQuery(Guid? UserId) : IRequest<Invitation>;

/// <param name="By">Whose simulation it is: they can open the copies.</param>
/// <param name="CopyId">The person's copy, when they took one.</param>
/// <param name="Room">Whether their Personal workspace has room for a copy; null while nobody is signed in.</param>
public sealed record Invitation(SimulationClass Class, string Simulation, string? Description, string By, Guid? CopyId, bool? Room);

/// <summary>
/// Takes a copy of what the class hands out into the person's Personal workspace, and lets those behind the class open its draft. It
/// has their name on it, so they need a handle first. Someone who has a copy in the class gets that one.
/// </summary>
/// <returns>The ID of the copy.</returns>
public sealed record TakeCopyCommand(Guid UserId) : IRequest<Guid>;

public sealed class TakeCopyCommandHandler(
    ISimulationRepository simulations, IClassRepository classes, IWorkspaceRepository workspaces, ClassAccess access, IAccessControlService control,
    IMakers makers, DataFileObjects files, WorkspaceStorage room, TimeProvider time)
    : IRequestHandler<GetInvitationQuery, Invitation>, IRequestHandler<TakeCopyCommand, Guid>
{
    public async Task<Invitation> Handle(GetInvitationQuery request, CancellationToken cancellationToken)
    {
        var (from, simulation, maker) = await access.RequireInvitationAsync(request.UserId, cancellationToken);
        var invitation = new Invitation(from, simulation.Name, simulation.Description, maker.Name ?? "@" + maker.Handle, null, null);
        return request.UserId is { } userId
            ? invitation with
            {
                CopyId = await classes.FindCopyAsync(from.Id, userId, cancellationToken),
                Room = await HasRoomAsync(userId, cancellationToken)
            }
            : invitation;
    }

    public async Task<Guid> Handle(TakeCopyCommand request, CancellationToken cancellationToken)
    {
        var (from, _, _) = await access.RequireInvitationAsync(request.UserId, cancellationToken);
        if (await classes.FindCopyAsync(from.Id, request.UserId, cancellationToken) is { } earlier)
            return earlier;
        await RequireSpaceAsync(from, cancellationToken);
        await makers.RequirePublicPersonAsync(request.UserId, cancellationToken);
        var workspace = await PersonalAsync(request.UserId, cancellationToken);
        var source = await simulations.GetByIdAsync(from.SimulationId, cancellationToken) ?? throw new RuleException(404, "Simulation not found.");
        var version = source.Versions.Single(v => v.Id == from.VersionId);
        await room.RequireRoomAsync(workspace, version.DataBytes, cancellationToken);
        await simulations.LoadCodeAsync(version, cancellationToken);
        var copy = source.Copy(version, workspace.Id, request.UserId, source.Name);

        return await files.SaveCopyAsync(source.Id, copy.Id, version.DataFiles, () => simulations.ExecuteLockedAsync(workspace.Id, async () =>
        {
            // The workspace lock alone cannot serialize two different students taking the final seat.
            var current = await classes.LockAsync(from.Id, cancellationToken) ?? throw new RuleException(404, "Class not found.");
            // Two clicks take one copy.
            if (await classes.FindCopyAsync(from.Id, request.UserId, cancellationToken) is { } first)
                return first;
            await RequireSpaceAsync(current, cancellationToken);
            workspace.PlanAt(time).RequireRoomForSimulation(await simulations.CountByWorkspaceAsync(workspace.Id, cancellationToken));
            await classes.AddCopyAsync(from.Id, copy, time.GetUtcNow().UtcDateTime, cancellationToken);
            return copy.Id;
        }, cancellationToken), cancellationToken);
    }

    private async Task RequireSpaceAsync(SimulationClass from, CancellationToken cancellationToken)
    {
        if (from.ClosedAtUtc is not null)
            throw new RuleException(409, "This class takes no new copies.");
        if (await classes.CountCopiesAsync(from.Id, cancellationToken) >= SimulationClass.MaxCopies)
            throw new RuleException(409, $"This class is full: it has {SimulationClass.MaxCopies} copies.");
    }

    private async Task<bool> HasRoomAsync(Guid userId, CancellationToken cancellationToken)
    {
        var workspace = await PersonalAsync(userId, cancellationToken);
        return workspace.PlanAt(time).Limit(EntitlementKeys.Limits.Simulations) is not { } max ||
               await simulations.CountByWorkspaceAsync(workspace.Id, cancellationToken) < max;
    }

    private async Task<Workspace> PersonalAsync(Guid userId, CancellationToken cancellationToken)
    {
        var workspace = await workspaces.GetPersonalAsync(userId, cancellationToken) ?? throw new RuleException(404, "Workspace not found.");
        control.EnsureUsable(workspace);
        return workspace;
    }
}
