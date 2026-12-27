using System.Text.Json;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Sweeps;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Ai;
using MediatR;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Ai.Agent;

/// <summary>A turn that <see cref="SimulationAgent.StartAsync"/> accepted, ready to run.</summary>
public sealed class AgentTurnSession
{
    internal AgentTurnSession(
        Guid id, User user, Workspace workspace, List<ChatMessage> messages, ChatOptions options, AgentToolbox toolbox,
        long toolCharacters, UsageHold firstHold, string? editorCode, AiModel model)
    {
        Id = id;
        Model = model;
        User = user;
        Workspace = workspace;
        Messages = messages;
        Options = options;
        Toolbox = toolbox;
        ToolCharacters = toolCharacters;
        FirstHold = firstHold;
        EditorCode = editorCode;
    }

    public Guid Id { get; }

    /// <summary>The model the turn calls (the one the person chose, else <c>Ai:Model</c>) and its weights.</summary>
    public AiModel Model { get; }

    public User User { get; }
    public Workspace Workspace { get; }
    internal List<ChatMessage> Messages { get; }
    internal ChatOptions Options { get; }
    public AgentToolbox Toolbox { get; }

    /// <summary>The tool declarations, as characters, sent with every model call.</summary>
    internal long ToolCharacters { get; }

    internal UsageHold FirstHold { get; }
    internal string? EditorCode { get; }

    /// <summary>Some text has been sent: a later model call's text starts a new paragraph.</summary>
    internal bool WroteText { get; set; }

    /// <summary>Tool calls made in this turn (<c>propose_code</c> aside).</summary>
    internal int ToolCalls { get; set; }

    /// <summary>Every tool result in the conversation, oldest first, with what it shrinks to.</summary>
    internal List<ToolResultEntry> Results { get; } = [];
}

/// <summary>A tool result in <paramref name="Message"/> at <paramref name="Index"/>, and its step's line.</summary>
internal sealed record ToolResultEntry(ChatMessage Message, int Index, string Tool, string Summary)
{
    public bool Shrunk { get; set; }
}

/// <summary>
/// The in-app agent (DESIGN 6.5): one turn writes a simulation, checks it, runs it, reads the metrics, fixes errors and
/// wrong behaviour, and hands the code over with <c>propose_code</c>. The model is whatever <see cref="IChatClient"/>
/// <c>Ai:Provider</c> configured; the tools are the app's tool layer (<see cref="AgentToolbox"/> over
/// <see cref="ChaoxTools"/>), as the person, with runs recorded with origin <c>ai</c> and metered as usual.
/// </summary>
/// <remarks>
/// <para>
/// <b>Limits.</b> At most <c>Ai:Agent:MaxModelCalls</c> model calls, <c>Ai:Agent:MaxToolCalls</c> tool calls (at most
/// <see cref="AgentOptions.MaxToolCallsPerAnswer"/> per answer) and <c>Ai:Agent:TimeBudgetSeconds</c> per turn. Tool
/// calls past a cap, and every tool but <c>propose_code</c> on the last model call (which is told it is the last),
/// aren't made: the model reads why. At the model-call or time limit the turn ends with <c>done</c> and the last code
/// the agent tried. A model call that sends nothing for <see cref="IdleTimeout"/> (the first piece:
/// <see cref="FirstTokenTimeout"/>) fails the turn. Once the request passes <see cref="MaxRequestCharacters"/>, older
/// tool results shrink to their step's line (the latest check and run stay whole).
/// </para>
/// <para>
/// <b>Metering.</b> Each model call reserves <c>ai_tokens</c> before it is made (the first one in
/// <see cref="StartAsync"/>, so a refusal is an HTTP problem before the event stream starts). It commits what the
/// provider reported; when it reported nothing, the request and output at four characters per token if the answer had
/// started streaming. A call that brought nothing (refused, failed, timed out or stopped before the answer started) is free.
/// </para>
/// <para>
/// <b>Cancellation.</b> When the client goes away (Stop), the time budget ends or the turn fails, the loop stops and every
/// run and sweep it started that is still going is cancelled. A turn that finishes (code, an answer, the model-call
/// limit) leaves its sweeps still going running, and says so (a <c>step</c> per sweep): the person follows them in the
/// Sweeps tab, as they asked for them.
/// </para>
/// </remarks>
public sealed class SimulationAgent(
    IChatClient chat,
    IAiProviderErrors providerErrors,
    RunningToolLimiter runningTools,
    ChaoxTools tools,
    AgentContent content,
    ISender sender,
    IUsageMeter meter,
    ISimulationRepository simulations,
    IRunLlmUsageRepository llmUsage,
    DataFileObjects dataObjects,
    AiModels models,
    IOptions<AgentOptions> agentOptions,
    IOptions<LlmOptions> llm,
    IOptions<CloudRunnerServiceOptions> cloudRunner,
    TimeProvider time,
    ILogger<SimulationAgent> logger)
{
    public static readonly TimeSpan FirstTokenTimeout = TimeSpan.FromMinutes(3);
    public static readonly TimeSpan IdleTimeout = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan CancelRunsTimeout = TimeSpan.FromSeconds(20);

    /// <summary>
    /// What the model keeps of the time budget to finish its turn after following a sweep: a quarter of it, at most a
    /// minute. A sweep followed into the budget's end would be cancelled with the turn.
    /// </summary>
    public static TimeSpan FinishReserve(int budgetSeconds) => TimeSpan.FromSeconds(Math.Clamp(budgetSeconds / 4, 1, 60));

    /// <summary>Above this many characters a request shrinks older tool results to their step's line.</summary>
    public const long MaxRequestCharacters = 120_000;

    private const string LastCallNote =
        "This is your last model call in this turn: only propose_code can still be made. Call it now with the best " +
        "code you have, or answer in text.";

    private const string NudgeNote =
        "(Chaox: hand code over with propose_code, the whole sim.py and a short explanation, not in your text.)";

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private AgentOptions Limits => agentOptions.Value;

    /// <summary>What the agent can do in <paramref name="workspace"/>.</summary>
    public AgentCapabilities Capabilities(Workspace workspace, AgentContext? context)
    {
        var checks = cloudRunner.Value.CanSubmit;
        var runs = checks && workspace.PlanAt(time).HasFeature(EntitlementKeys.Features.Cloud);
        return new AgentCapabilities(checks, runs, runs || context?.LastRun?.RunId is not null,
            context?.SimulationId is not null && dataObjects.Enabled);
    }

    /// <summary>The current version's data files (C16), with previews of their text, for the agent's context.</summary>
    private async Task<IReadOnlyList<AgentDataFile>> DataFilesAsync(Simulation simulation, CancellationToken cancellationToken)
    {
        if (!dataObjects.Enabled)
            return [];
        var files = new List<AgentDataFile>();
        foreach (var file in DataFileObjects.Sorted(simulation.GetCurrentVersion()))
            files.Add(new AgentDataFile(file.Name, file.Size, await dataObjects.PreviewAsync(simulation.Id, file, cancellationToken)));
        return files;
    }

    /// <summary>
    /// Accepts a turn: validates it, checks that its simulation is in <paramref name="workspace"/>, builds the prompt and
    /// reserves the first model call. Everything that refuses a turn happens here, before any event is sent. The
    /// caller has checked that the user may edit in the workspace and that it has the <c>ai</c> feature.
    /// </summary>
    /// <exception cref="ValidationException">The request is out of shape or over a size cap (400).</exception>
    /// <exception cref="RuleException">The simulation isn't in the workspace (400).</exception>
    /// <exception cref="UsageLimitException">No budget for the first call (402); other usage problems likewise.</exception>
    public async Task<AgentTurnSession> StartAsync(User user, Workspace workspace, AgentTurnRequest request, CancellationToken cancellationToken)
    {
        if (!models.Enabled)
            throw new FeatureDisabledException("ai");
        await new AgentTurnRequestValidator().ValidateAndThrowAsync(request, cancellationToken);
        // An offered model (400 invalid-request otherwise), else the default.
        var model = models.Choose(request.Model);
        var context = request.Context;
        Simulation? simulation = null;
        if (context?.SimulationId is { } simulationId &&
            (simulation = await simulations.GetByIdAsync(simulationId, cancellationToken))?.WorkspaceId != workspace.Id)
            throw new RuleException(400, "context.simulationId isn't a simulation in this workspace.");

        var can = Capabilities(workspace, context);
        var dataFiles = simulation is null ? [] : await DataFilesAsync(simulation, cancellationToken);
        var limits = Limits;
        var caller = ToolCaller.Person(user.Id, workspace.Id, RunOrigin.Ai);
        var code = string.IsNullOrWhiteSpace(context?.Code) ? null : context!.Code;
        var toolbox = new AgentToolbox(tools, runningTools, content, can, limits, caller, llmUsage, llm.Value.MaxTokensPerRun,
            context?.SimulationId, approvedSweep: request.ApprovedSweep);

        // Chaox's own text is the system message; what the editor shows is data, fenced, at the start of the person's
        // new message. Roles alternate, as strict chat templates (vLLM's Mistral ones) require.
        var conversation = Alternating(request.Messages!);
        var messages = new List<ChatMessage> { new(ChatRole.System, AgentPrompt.Build(content, can, limits)) };
        messages.AddRange(conversation.Take(conversation.Count - 1));
        messages.Add(new ChatMessage(ChatRole.User,
            AgentPrompt.Context(context, AgentPrompt.NewBoundary(context, dataFiles), dataFiles) + "\nThe person's message:\n\n" +
            conversation[^1].Text));
        var options = new ChatOptions
        {
            ModelId = model.Id,
            MaxOutputTokens = limits.MaxOutputTokens,
            Reasoning = model.ThinkingLevel is { } level ? new ReasoningOptions { Effort = Effort(level) } : null,
            Tools = [.. toolbox.Declarations],
            ToolMode = ChatToolMode.Auto
        };
        var toolCharacters = toolbox.Declarations.OfType<AIFunctionDeclaration>()
            .Sum(d => (long)d.Name.Length + (d.Description?.Length ?? 0) + d.JsonSchema.GetRawText().Length);

        var id = Guid.NewGuid();
        var hold = await ReserveAsync(id, 1, user, workspace, model, Characters(messages) + toolCharacters, cancellationToken);
        return new AgentTurnSession(id, user, workspace, messages, options, toolbox, toolCharacters, hold, code, model);
    }

    /// <summary>
    /// Runs an accepted turn to its end and tells <paramref name="emit"/> what happens, last <c>done</c>. When
    /// <paramref name="cancellationToken"/> is cancelled (the client went away) it stops, cancels its runs and returns.
    /// </summary>
    /// <exception cref="ProblemException">The model provider failed, or the usage of a later model call was refused.</exception>
    public async Task RunAsync(AgentTurnSession session, Action<AgentEvent> emit, CancellationToken cancellationToken)
    {
        var limits = Limits;
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var budgetSeconds = Math.Max(1, limits.TimeBudgetSeconds);
        budget.CancelAfter(TimeSpan.FromSeconds(budgetSeconds));
        session.Toolbox.FollowUntil = DateTime.UtcNow + TimeSpan.FromSeconds(budgetSeconds) - FinishReserve(budgetSeconds);
        var token = budget.Token;
        var usage = new TurnUsage(session.Model);

        string? reason = null;
        var nudged = false;
        logger.LogInformation("Agent turn {TurnId} started for user {UserId} in workspace {WorkspaceId} with model {Model}",
            session.Id, session.User.Id, session.Workspace.Id, session.Model.Id);
        try
        {
            for (var call = 1; ; call++)
            {
                if (call > limits.MaxModelCalls)
                {
                    reason = AgentDoneReasons.MaxModelCalls;
                    break;
                }
                // Told in the system message, not as another user message after the tool results: roles keep alternating.
                if (call == limits.MaxModelCalls && call > 1)
                    session.Messages[0] = new ChatMessage(ChatRole.System, session.Messages[0].Text + "\n\n# Note\n\n" + LastCallNote);

                Shrink(session);
                var hold = call == 1
                    ? session.FirstHold
                    : await ReserveAsync(session.Id, call, session.User, session.Workspace, session.Model,
                        Characters(session.Messages) + session.ToolCharacters, token);
                var response = await CallModelAsync(session, hold, usage, emit, token);

                session.Messages.AddRange(response.Messages.Select(WithoutUsage));
                var calls = response.Messages.SelectMany(m => m.Contents).OfType<FunctionCallContent>().ToList();
                if (calls.Count == 0)
                {
                    if (!nudged && call < limits.MaxModelCalls && LooksLikeCode(response.Text))
                    {
                        nudged = true;
                        session.Messages.Add(new ChatMessage(ChatRole.User, NudgeNote));
                        continue;
                    }
                    reason = response.FinishReason == ChatFinishReason.Length ? AgentDoneReasons.OutputLimit : AgentDoneReasons.Answer;
                    break;
                }

                var resultMessage = new ChatMessage(ChatRole.Tool, []);
                AgentCodeEvent? proposed = null;
                for (var index = 0; index < calls.Count; index++)
                {
                    var functionCall = calls[index];
                    if (NotMade(functionCall, index, call == limits.MaxModelCalls, session.ToolCalls, limits) is { } why)
                    {
                        resultMessage.Contents.Add(new FunctionResultContent(functionCall.CallId, why));
                        session.Results.Add(new ToolResultEntry(resultMessage, resultMessage.Contents.Count - 1, functionCall.Name,
                            $"{functionCall.Name}: not made"));
                        continue;
                    }
                    if (functionCall.Name != AgentToolbox.ProposeCode)
                        session.ToolCalls++;
                    var outcome = await session.Toolbox.CallAsync(functionCall, emit, token);
                    resultMessage.Contents.Add(new FunctionResultContent(functionCall.CallId, outcome.Result));
                    session.Results.Add(new ToolResultEntry(resultMessage, resultMessage.Contents.Count - 1, functionCall.Name,
                        outcome.Summary ?? functionCall.Name));
                    if (outcome.Code is not null)
                    {
                        // propose_code ends the turn: later calls in the same answer aren't made.
                        proposed = outcome.Code;
                        break;
                    }
                }
                session.Messages.Add(resultMessage);
                if (proposed is not null)
                {
                    emit(proposed);
                    reason = AgentDoneReasons.Code;
                    break;
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            logger.LogInformation("Agent turn {TurnId} stopped: the client went away", session.Id);
        }
        catch (OperationCanceledException) when (budget.IsCancellationRequested)
        {
            reason = AgentDoneReasons.TimeBudget;
            session.Toolbox.Interrupt("stopped: the turn ran out of time");
        }
        finally
        {
            // Stop (the client went away), the time budget or a failure cut the turn short: its sweeps go with its runs.
            // A turn that finished leaves its sweeps running. The client still listening hears how its runs ended.
            await CancelRunsAsync(session, cancellationToken.IsCancellationRequested ? null : emit,
                cancelSweeps: cancellationToken.IsCancellationRequested || reason is null or AgentDoneReasons.TimeBudget);
        }

        if (cancellationToken.IsCancellationRequested)
            return;
        if (reason is AgentDoneReasons.MaxModelCalls or AgentDoneReasons.TimeBudget &&
            session.Toolbox.LastTriedCode is { } last && last != session.EditorCode)
        {
            var limit = reason == AgentDoneReasons.MaxModelCalls
                ? $"its limit of {limits.MaxModelCalls} model calls"
                : $"its time limit of {limits.TimeBudgetSeconds} seconds";
            emit(new AgentCodeEvent(last,
                $"The agent stopped at {limit} before it handed code over. This is the last code it tried; check it before you use it.",
                session.Toolbox.Verified(last), Final: false));
        }
        emit(new AgentDoneEvent(reason!));
        logger.LogInformation("Agent turn {TurnId} ended: {Outcome} after {Calls} model calls ({Prompt} prompt, {Completion} completion tokens)",
            session.Id, reason, usage.Calls, usage.Prompt, usage.Completion);
    }

    /// <summary>One model call: streams its text out, collects its tool calls, and commits its tokens.</summary>
    private async Task<ChatResponse> CallModelAsync(
        AgentTurnSession session, UsageHold hold, TurnUsage usage, Action<AgentEvent> emit, CancellationToken token)
    {
        // Leaving charges what the answer used, or gives the hold back when there was none.
        await using var _ = hold;
        token.ThrowIfCancellationRequested();
        var requestCharacters = Characters(session.Messages) + session.ToolCharacters;
        var updates = new List<ChatResponseUpdate>();
        long outputCharacters = 0;
        long? promptTokens = null, cachedTokens = null, completionTokens = null, totalTokens = null;
        var firstText = true;
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(token);
        idle.CancelAfter(FirstTokenTimeout);
        try
        {
            await using var stream = chat.GetStreamingResponseAsync(session.Messages, session.Options, idle.Token)
                .GetAsyncEnumerator(idle.Token);
            while (await stream.MoveNextAsync())
            {
                idle.CancelAfter(IdleTimeout);
                var update = stream.Current;
                updates.Add(update);
                foreach (var part in update.Contents)
                {
                    switch (part)
                    {
                        case TextContent { Text.Length: > 0 } text:
                            outputCharacters += text.Text.Length;
                            // Each model call's text is its own paragraph ("I'll check it." / "The check passed; ...").
                            var delta = firstText && session.WroteText ? "\n\n" + text.Text.TrimStart() : text.Text;
                            firstText = false;
                            session.WroteText = true;
                            emit(new AgentTextEvent(delta));
                            break;
                        case FunctionCallContent functionCall:
                            outputCharacters += functionCall.Name.Length + JsonSerializer.Serialize(functionCall.Arguments, Json).Length;
                            break;
                        case UsageContent reported:
                            promptTokens = reported.Details.InputTokenCount ?? promptTokens;
                            cachedTokens = reported.Details.CachedInputTokenCount ?? cachedTokens;
                            completionTokens = reported.Details.OutputTokenCount ?? completionTokens;
                            totalTokens = reported.Details.TotalTokenCount ?? totalTokens;
                            break;
                    }
                }
            }
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            // Our idle limit, or the client's own request timeout: the provider went quiet.
            throw new ProblemException("ai-provider-timeout", 504, "The AI provider didn't answer",
                "The AI provider sent nothing for too long, so the agent stopped. Try again in a moment.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The provider's words (they name keys, projects, quotas) go to the log; the person gets the kind of failure.
            var failure = providerErrors.Classify(ex);
            throw new ProblemException("ai-provider-error", 502, "The AI provider failed", failure.Describe(), ex)
            {
                Extensions = new Dictionary<string, object?> { ["reason"] = failure.ToWire() }
            };
        }
        finally
        {
            // What the provider reported (input, its cached part, output with thinking; a bare total as output), or the
            // estimate once the answer had started streaming.
            var requestTokens = AiTokenEstimate.ForRequest(requestCharacters);
            var answered = updates.Count > 0 || promptTokens is not null || completionTokens is not null || totalTokens is not null;
            var used = answered
                ? AiTokenEstimate.Fill(promptTokens, cachedTokens, completionTokens, totalTokens, requestTokens, (outputCharacters + 3) / 4)
                : new AiUsage(0, 0, 0);
            usage.Add(used);
            if (used.Input + used.Output > 0)
            {
                hold.Use(session.Model.Weigh(used)!.Value);
                emit(usage.Event);
            }
        }
        return updates.ToChatResponse();
    }

    /// <summary>
    /// Holds a model call's worst case as <c>ai_tokens</c>: its request at four characters per token, times the model's
    /// usage multiplier, plus <c>Ai:Agent:MaxOutputTokens</c> times its output multiplier.
    /// </summary>
    private Task<UsageHold> ReserveAsync(Guid turnId, int call, User user, Workspace workspace, AiModel model,
        long requestCharacters, CancellationToken cancellationToken) =>
        meter.ReserveAsync(workspace.ExternalId, user.Sub, UsageMeters.AiTokens,
            model.Reserve(AiTokenEstimate.ForRequest(requestCharacters), Limits.MaxOutputTokens), $"ai-turn:{turnId:N}:{call}", cancellationToken);

    /// <summary>
    /// Cancels the turn's runs that haven't ended (best effort; one that ended meanwhile keeps its end), and tells
    /// <paramref name="emit"/>, when the client still listens, how each run ended. Its sweeps still going are cancelled
    /// too (a sweep's own runs go with it) when <paramref name="cancelSweeps"/>; else they keep running and
    /// <paramref name="emit"/> hears where.
    /// </summary>
    private async Task CancelRunsAsync(AgentTurnSession session, Action<AgentEvent>? emit, bool cancelSweeps)
    {
        var going = session.Toolbox.Sweeps.Where(s => s.Value is "queued" or "running").Select(s => s.Key).ToList();
        var sweeps = cancelSweeps ? going : [];
        var active = session.Toolbox.Runs.Where(r => r.Value is "queued" or "running").Select(r => r.Key).ToList();
        if (going.Count == 0 && active.Count == 0)
            return;
        using var timeout = new CancellationTokenSource(CancelRunsTimeout);
        if (!cancelSweeps && emit is not null && going.Count > 0)
        {
            await session.Toolbox.LeaveSweepsAsync(emit, timeout.Token);
            logger.LogInformation("Agent turn {TurnId} finished with {Count} sweep(s) still going; they keep running", session.Id, going.Count);
        }
        foreach (var sweepId in sweeps)
        {
            try
            {
                await sender.Send(new CancelSweepCommand(session.User.Id, sweepId), timeout.Token);
                logger.LogInformation("Agent turn {TurnId} cancelled its sweep {SweepId}", session.Id, sweepId);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Agent turn {TurnId} couldn't cancel its sweep {SweepId}", session.Id, sweepId);
            }
        }
        foreach (var runId in active)
        {
            try
            {
                var run = await sender.Send(new CancelRunCommand(session.User.Id, runId), timeout.Token);
                emit?.Invoke(new AgentRunEvent(runId, run.Status.ToWire()));
                logger.LogInformation("Agent turn {TurnId} cancelled its run {RunId}", session.Id, runId);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Agent turn {TurnId} couldn't cancel its run {RunId}", session.Id, runId);
            }
        }
    }

    /// <summary>
    /// The conversation with roles alternating, beginning with the person: messages of one role in a row are joined, and
    /// assistant messages before the person's first are dropped. The validator has made sure it ends with the person.
    /// </summary>
    internal static List<ChatMessage> Alternating(IEnumerable<AgentMessage?> messages)
    {
        var result = new List<ChatMessage>();
        foreach (var message in messages)
        {
            var role = message!.Role == "user" ? ChatRole.User : ChatRole.Assistant;
            if (result.Count == 0 && role == ChatRole.Assistant)
                continue;
            if (result.Count > 0 && result[^1].Role == role)
                result[^1] = new ChatMessage(role, result[^1].Text + "\n\n" + message.Content);
            else
                result.Add(new ChatMessage(role, message.Content));
        }
        return result;
    }

    /// <summary>Characters a request sends: every text, tool call and tool result (the system prompt included).</summary>
    internal static long Characters(IEnumerable<ChatMessage> messages)
    {
        long total = 0;
        foreach (var message in messages)
        {
            foreach (var part in message.Contents)
            {
                total += part switch
                {
                    TextContent text => text.Text?.Length ?? 0,
                    FunctionCallContent call => call.Name.Length + JsonSerializer.Serialize(call.Arguments, Json).Length,
                    FunctionResultContent result => result.Result is JsonElement element
                        ? element.GetRawText().Length
                        : JsonSerializer.Serialize(result.Result, Json).Length,
                    _ => 0
                };
            }
        }
        return total;
    }

    private static ChatMessage WithoutUsage(ChatMessage message)
    {
        if (!message.Contents.Any(c => c is UsageContent))
            return message;
        var copy = message.Clone();
        copy.Contents = message.Contents.Where(c => c is not UsageContent).ToList();
        return copy;
    }

    /// <summary>The providers' SDKs have no level below low that every model takes.</summary>
    private static ReasoningEffort Effort(AiThinkingLevel level) => level switch
    {
        AiThinkingLevel.High => ReasoningEffort.High,
        AiThinkingLevel.Medium => ReasoningEffort.Medium,
        _ => ReasoningEffort.Low
    };

    private static bool LooksLikeCode(string? text) =>
        text is not null && text.Contains("```", StringComparison.Ordinal) && text.Contains("def step", StringComparison.Ordinal);

    /// <summary>
    /// Why a tool call isn't made, as its result for the model, or null when it is: on the last model call only
    /// <c>propose_code</c> runs (its result would never be read), and past the turn's or the answer's cap none does.
    /// </summary>
    private static JsonElement? NotMade(FunctionCallContent call, int index, bool lastCall, int toolCalls, AgentOptions limits)
    {
        if (call.Name == AgentToolbox.ProposeCode)
            return null;
        var why = lastCall
            ? "Not run: this was your last model call in this turn, so only propose_code could still be made."
            : index >= AgentOptions.MaxToolCallsPerAnswer
                ? $"Not run: at most {AgentOptions.MaxToolCallsPerAnswer} tool calls per answer. Make it again in your next answer if you still need it."
                : toolCalls >= limits.MaxToolCalls
                    ? $"Not run: this turn reached its limit of {limits.MaxToolCalls} tool calls. Call propose_code with the best code you have, or answer in text."
                    : null;
        return why is null
            ? null
            : JsonSerializer.SerializeToElement(new { error = new { code = "limit-reached", message = why } }, Json);
    }

    /// <summary>
    /// Keeps a long turn's requests in bounds: past <see cref="MaxRequestCharacters"/>, older tool results (oldest first)
    /// become their step's line; the latest check and the latest run result stay whole.
    /// </summary>
    private static void Shrink(AgentTurnSession session)
    {
        var total = Characters(session.Messages) + session.ToolCharacters;
        if (total <= MaxRequestCharacters)
            return;
        var keep = new HashSet<ToolResultEntry>(ReferenceEqualityComparer.Instance);
        if (session.Results.LastOrDefault(r => r.Tool == "check_simulation") is { } check)
            keep.Add(check);
        if (session.Results.LastOrDefault(r => r.Tool is "run_simulation" or "get_run") is { } run)
            keep.Add(run);
        foreach (var entry in session.Results)
        {
            if (total <= MaxRequestCharacters)
                return;
            if (entry.Shrunk || keep.Contains(entry) || entry.Message.Contents[entry.Index] is not FunctionResultContent result)
                continue;
            var before = Characters([new ChatMessage(ChatRole.Tool, [result])]);
            var shorter = new FunctionResultContent(result.CallId,
                JsonSerializer.SerializeToElement(new { shortened = true, summary = entry.Summary }, Json));
            entry.Message.Contents[entry.Index] = shorter;
            entry.Shrunk = true;
            total -= before - Characters([new ChatMessage(ChatRole.Tool, [shorter])]);
        }
    }

    private sealed class TurnUsage(AiModel model)
    {
        public long Prompt { get; private set; }
        public long Completion { get; private set; }
        public long AiTokens { get; private set; }
        public int Calls { get; private set; }

        public void Add(AiUsage used)
        {
            Prompt += used.Input;
            Completion += used.Output;
            AiTokens += model.Weigh(used)!.Value;
            Calls++;
        }

        public AgentUsageEvent Event => new(Prompt, Completion, Calls) { Model = model.Id, AiTokens = AiTokens };
    }
}
