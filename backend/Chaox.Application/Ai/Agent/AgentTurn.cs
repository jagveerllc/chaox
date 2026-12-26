using System.Text.Json;
using Chaox.Application.Simulations;
using FluentValidation;

namespace Chaox.Application.Ai.Agent;

/// <summary>
/// One turn of the in-app agent: the conversation so far (kept by the client and sent with every turn, ending with the
/// person's new message), what the editor shows now and the model to answer with (<see cref="Model"/>: one the server
/// offers, <c>ai.models</c> in <c>/api/config</c>; absent or null for the default).
/// </summary>
public sealed record AgentTurnRequest(
    IReadOnlyList<AgentMessage>? Messages, AgentContext? Context = null, AgentSweepPlan? ApprovedSweep = null, string? Model = null);

/// <summary>A single batch the person reviewed, supplied by the client separately from the model's messages.</summary>
public sealed record AgentSweepPlan(int Runs, JsonElement Arguments);

/// <summary>A message of the conversation: <c>user</c> or <c>assistant</c> text.</summary>
public sealed record AgentMessage(string? Role, string? Content);

/// <summary>
/// The editor as the person sees it when they send the message: its code (saved or not), the parameter values and run
/// settings of the player, the simulation, and the last run's outcome.
/// </summary>
/// <param name="Code">The editor's <c>sim.py</c>; empty or null for an empty editor.</param>
/// <param name="Params">The player's parameter values, an object (name to number, boolean or text).</param>
/// <param name="SimulationId">The editor's simulation: the agent's test runs are runs of its draft (members only). Null: scratch runs in the workspace.</param>
public sealed record AgentContext(
    string? Code = null,
    JsonElement? Params = null,
    AgentSettings? Settings = null,
    Guid? SimulationId = null,
    AgentLastRun? LastRun = null);

/// <summary>The player's run settings (each optional).</summary>
public sealed record AgentSettings(int? Steps = null, double? Dt = null, long? Seed = null);

/// <summary>
/// The person's last run of this code, as the editor knows it: a saved or server run (<see cref="RunId"/>, which the
/// agent can read with <c>get_run</c>) or a browser run that wasn't saved (its status and error only).
/// </summary>
/// <param name="Kind"><c>browser</c>, <c>quick</c> or <c>batch</c>.</param>
/// <param name="Error">A C1 simulation error object.</param>
/// <param name="Summary">The run's <c>summary()</c>, an object.</param>
public sealed record AgentLastRun(
    Guid? RunId = null,
    string? Kind = null,
    string? Status = null,
    JsonElement? Error = null,
    JsonElement? Summary = null);

/// <summary>Size caps of a turn's request (docs/CONTRACTS.md, "AI agent API").</summary>
public static class AgentTurnLimits
{
    public const int MaxMessages = 40;
    public const int MaxMessageCharacters = 20_000;
    public const int MaxConversationCharacters = 100_000;
    public const int MaxContextJsonBytes = 16 * 1024;

    /// <summary>The whole request body: the code (256 KB) and the conversation, with room for JSON escaping.</summary>
    public const long MaxRequestBytes = 1024 * 1024;
}

public sealed class AgentTurnRequestValidator : AbstractValidator<AgentTurnRequest>
{
    public AgentTurnRequestValidator()
    {
        RuleFor(x => x.ApprovedSweep)
            .Must(p => p is null || (p.Runs > 0 && p.Arguments.ValueKind == JsonValueKind.Object))
            .WithMessage("An approved sweep needs its run count and proposal.");
        RuleFor(x => x.Messages)
            .Cascade(CascadeMode.Stop)
            .NotEmpty().WithMessage("messages must hold the conversation, ending with the person's message.")
            .Must(m => m!.Count <= AgentTurnLimits.MaxMessages)
            .WithMessage($"messages may hold at most {AgentTurnLimits.MaxMessages} messages; drop the oldest.")
            .Must(m => m!.Sum(x => (long)(x?.Content?.Length ?? 0)) <= AgentTurnLimits.MaxConversationCharacters)
            .WithMessage($"The conversation may be at most {AgentTurnLimits.MaxConversationCharacters} characters; drop the oldest messages.")
            .Must(m => m![^1]?.Role == "user")
            .WithMessage("The last message must be the person's (role user).");
        RuleForEach(x => x.Messages).ChildRules(message =>
        {
            message.RuleFor(m => m).NotNull().WithMessage("A message can't be null.");
            message.RuleFor(m => m!.Role).Must(r => r is "user" or "assistant").WithMessage("role must be user or assistant.")
                .When(m => m is not null);
            message.RuleFor(m => m!.Content).NotEmpty().WithMessage("content can't be empty.")
                .MaximumLength(AgentTurnLimits.MaxMessageCharacters)
                .When(m => m is not null);
        });

        RuleFor(x => x.Context!.Code!)
            .WithinSourceLimit()
            .When(x => x.Context?.Code is not null);
        RuleFor(x => x.Context!.Params)
            .Must(p => p is null || p.Value.ValueKind is JsonValueKind.Object or JsonValueKind.Null)
            .WithMessage("context.params must be an object of parameter values.")
            .Must(p => p is null || p.Value.GetRawText().Length <= AgentTurnLimits.MaxContextJsonBytes)
            .WithMessage($"context.params may be at most {AgentTurnLimits.MaxContextJsonBytes} bytes.")
            .When(x => x.Context is not null);
        RuleFor(x => x.Context!.Settings!.Steps).InclusiveBetween(1, 1_000_000)
            .When(x => x.Context?.Settings?.Steps is not null);
        RuleFor(x => x.Context!.Settings!.Dt)
            .Must(dt => dt is > 0 && double.IsFinite(dt.Value)).WithMessage("context.settings.dt must be a positive number.")
            .When(x => x.Context?.Settings?.Dt is not null);
        RuleFor(x => x.Context!.LastRun!.Status).MaximumLength(32).When(x => x.Context?.LastRun is not null);
        RuleFor(x => x.Context!.LastRun!.Kind).MaximumLength(32).When(x => x.Context?.LastRun is not null);
        RuleFor(x => x.Context!.LastRun!.Error)
            .Must(e => e is null || e.Value.GetRawText().Length <= AgentTurnLimits.MaxContextJsonBytes)
            .WithMessage($"context.lastRun.error may be at most {AgentTurnLimits.MaxContextJsonBytes} bytes.")
            .When(x => x.Context?.LastRun is not null);
        RuleFor(x => x.Context!.LastRun!.Summary)
            .Must(s => s is null || s.Value.GetRawText().Length <= AgentTurnLimits.MaxContextJsonBytes)
            .WithMessage($"context.lastRun.summary may be at most {AgentTurnLimits.MaxContextJsonBytes} bytes.")
            .When(x => x.Context?.LastRun is not null);
    }
}
