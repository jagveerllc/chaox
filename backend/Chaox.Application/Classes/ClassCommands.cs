using Chaox.Application.Authorization;
using Chaox.Application.Simulations.Commands;
using Chaox.Domain.Simulations;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Classes;

/// <summary>
/// Makes a class that hands out the simulation's code and files as they are saved now. They are kept as a version for the workspace
/// alone, unless they are the last one already. The answer names the draft that the author goes on with.
/// </summary>
/// <param name="ExpectedRevision">If set, only hand out this draft revision: the one that the author sees.</param>
public sealed record CreateClassCommand(Guid UserId, Guid SimulationId, string? Name, string? ExpectedRevision = null) : IRequest<CreatedClass>;

/// <param name="Revision">The draft's revision, for the next guarded save.</param>
public sealed record CreatedClass(ClassItem Item, string Revision);

public sealed class CreateClassCommandValidator : AbstractValidator<CreateClassCommand>
{
    public CreateClassCommandValidator() =>
        RuleFor(x => (x.Name ?? string.Empty).Trim()).NotEmpty().MaximumLength(SimulationClass.MaxNameLength).OverridePropertyName("name");
}

public sealed class CreateClassCommandHandler(
    ISimulationRepository simulations, IClassRepository classes, ClassAccess access, IMakers makers, TimeProvider time)
    : IRequestHandler<CreateClassCommand, CreatedClass>
{
    public async Task<CreatedClass> Handle(CreateClassCommand request, CancellationToken cancellationToken)
    {
        var membership = await access.RequireEditorAsync(request.UserId, request.SimulationId, cancellationToken);
        await makers.RequirePublicAsync(membership.Workspace.Id, cancellationToken);
        return await simulations.ExecuteDataLockedAsync(request.SimulationId, async simulation =>
        {
            if ((await classes.ListAsync(simulation.Id, cancellationToken)).Count >= SimulationClass.MaxOfSimulation)
                throw new RuleException(409, $"A simulation can have {SimulationClass.MaxOfSimulation} classes. Delete one first.");
            DraftRevision.Require(simulation.GetCurrentVersion(), request.ExpectedRevision);
            var version = await HandedOutAsync(simulation, cancellationToken);
            var made = new SimulationClass(simulation.Id, version.Id, request.UserId, request.Name!, time.GetUtcNow().UtcDateTime);
            await classes.AddAsync(made, cancellationToken);
            return new CreatedClass(new ClassItem(made, version.VersionNumber, 0), DraftRevision.Of(simulation.GetCurrentVersion()));
        }, cancellationToken);
    }

    private async Task<SimulationVersion> HandedOutAsync(Simulation simulation, CancellationToken cancellationToken)
    {
        var draft = simulation.GetCurrentVersion();
        if (simulation.Versions.Where(v => v.IsLocked).MaxBy(v => v.VersionNumber) is { } last &&
            DraftRevision.MatchesFiles(draft, DraftRevision.FilesOf(last)))
        {
            await simulations.LoadCodeAsync(last, cancellationToken);
            if (last.SourceCode == draft.SourceCode)
                return last;
        }
        // Without a note: everyone could read the class's name in it once the version is published.
        simulation.CreateNewVersionFromCurrent(publish: false);
        return draft;
    }
}

/// <summary>Stops new copies, or lets people take them again.</summary>
public sealed record CloseClassCommand(Guid UserId, Guid SimulationId, Guid ClassId, bool Closed) : IRequest;

/// <summary>Ends a class. Everyone keeps their copy, and nobody else can open it any more.</summary>
public sealed record DeleteClassCommand(Guid UserId, Guid SimulationId, Guid ClassId) : IRequest;

/// <summary>Takes one copy out of a class. It stays with whoever took it.</summary>
public sealed record RemoveClassCopyCommand(Guid UserId, Guid SimulationId, Guid ClassId, Guid LinkId) : IRequest;

public sealed class ChangeClassCommandHandler(IClassRepository classes, ISecretLinkRepository links, ClassAccess access, TimeProvider time)
    : IRequestHandler<CloseClassCommand>, IRequestHandler<DeleteClassCommand>, IRequestHandler<RemoveClassCopyCommand>
{
    public async Task Handle(CloseClassCommand request, CancellationToken cancellationToken)
    {
        var found = await access.RequireOwnAsync(request.UserId, request.SimulationId, request.ClassId, cancellationToken);
        found.SetClosed(request.Closed, time.GetUtcNow().UtcDateTime);
        await classes.SaveChangesAsync(cancellationToken);
    }

    public async Task Handle(DeleteClassCommand request, CancellationToken cancellationToken) =>
        await classes.DeleteAsync(
            await access.RequireOwnAsync(request.UserId, request.SimulationId, request.ClassId, cancellationToken), cancellationToken);

    public async Task Handle(RemoveClassCopyCommand request, CancellationToken cancellationToken)
    {
        var found = await access.RequireOwnAsync(request.UserId, request.SimulationId, request.ClassId, cancellationToken);
        if (await links.FindAsync(request.LinkId, cancellationToken) is { } link && link.ClassId == found.Id)
            await links.DeleteAsync(link, cancellationToken);
    }
}
