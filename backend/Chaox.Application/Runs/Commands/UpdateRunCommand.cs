using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs.Commands;

/// <summary>
/// Names a run and writes its note (a Member, Admin or Owner of its workspace, as for deleting it). Each is trimmed;
/// empty or null removes it. <paramref name="SetName"/> or <paramref name="SetNote"/> false keeps that one as it is
/// (<c>PATCH</c> without the field). Returns the run as it is after.
/// </summary>
public sealed record UpdateRunCommand(
    Guid UserId,
    Guid RunId,
    string? Name,
    string? Note,
    bool SetName = true,
    bool SetNote = true) : IRequest<Run>;

/// <summary>
/// Describing a run races the writers that move it along (callbacks, the poller, a cancel), which change other columns
/// of the same row: the change goes through <see cref="RunTransitions"/>, so a save that loses the race reloads the run
/// and applies the name and note again instead of overwriting their status.
/// </summary>
public sealed class UpdateRunCommandHandler(
    IRunRepository runs,
    ISimulationRepository simulations,
    IAccessControlService access,
    RunTransitions transitions,
    ILogger<UpdateRunCommandHandler> logger
) : IRequestHandler<UpdateRunCommand, Run>
{
    public async Task<Run> Handle(UpdateRunCommand request, CancellationToken cancellationToken)
    {
        var (run, _) = await RunAccess.RequireEditableAsync(runs, simulations, access, request.UserId, request.RunId, cancellationToken);
        var result = await transitions.ApplyAsync(
            run, r => r.Describe(request.Name, request.Note, request.SetName, request.SetNote), cancellationToken);
        if (result == RunChangeResult.RunDeleted)
            throw new RuleException(404, "Run not found.");
        if (result == RunChangeResult.Saved)
            logger.LogInformation("Run {RunId} described by user {UserId}", run.Id, request.UserId);
        return run;
    }
}

public sealed class UpdateRunCommandValidator : AbstractValidator<UpdateRunCommand>
{
    public UpdateRunCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.RunId).NotEmpty();
        // Lengths after trimming, as stored. A name is one line; a note may have line breaks and tabs.
        RuleFor(x => x.Name)
            .Must(name => (name?.Trim().Length ?? 0) <= Run.MaxNameLength)
            .WithMessage($"A run's name is at most {Run.MaxNameLength} characters.")
            .Must(name => name is null || !name.Any(char.IsControl))
            .WithMessage("A run's name is one line of text.")
            .OverridePropertyName("name");
        RuleFor(x => x.Note)
            .Must(note => (note?.Trim().Length ?? 0) <= Run.MaxNoteLength)
            .WithMessage($"A run's note is at most {Run.MaxNoteLength} characters.")
            .Must(note => note is null || !note.Any(c => char.IsControl(c) && c is not ('\n' or '\r' or '\t')))
            .WithMessage("A run's note can't contain control characters.")
            .OverridePropertyName("note");
    }
}
