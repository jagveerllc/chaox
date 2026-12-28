using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Chaox.Application.Agents;
using Chaox.Application.Simulations;
using Chaox.Application.Sweeps;
using Chaox.Domain.Usage;
using FluentValidation;
using Microsoft.Extensions.AI;

namespace Chaox.Application.Ai.Agent;

/// <summary>
/// What a tool call gives back: the result for the model, its step's line (what an older result shrinks to when the turn
/// grows long), and the code when <c>propose_code</c> ended the turn.
/// </summary>
public sealed record AgentToolOutcome(JsonElement Result, AgentCodeEvent? Code = null, string? Summary = null);

/// <summary>
/// The in-app agent's tools for one turn, over the tool layer (<see cref="ChaoxTools"/>, C12) as the person
/// (<see cref="ToolCaller"/> with origin <c>ai</c>, limited to the turn's workspace):
/// <c>get_guide</c>, <c>search_examples</c>, <c>check_simulation</c>, <c>run_simulation</c>, <c>get_run</c>,
/// <c>get_run_data</c>, <c>sweep</c>, <c>get_sweep</c>, <c>cancel_sweep</c> (C15) and <c>get_data_file</c> (the editor's
/// simulation's data files, C16), as far as <see cref="AgentCapabilities"/> allow, and the agent's own
/// <c>propose_code</c>, which ends the turn. <c>save_simulation</c> isn't offered: the person saves from the editor.
/// </summary>
/// <remarks>
/// <para>
/// Test runs are always quick runs of the editor's simulation (its draft; a scratch run without one), of at most
/// <c>Ai:Agent:MaxRunSteps</c> steps: without <c>steps</c>, the file's own (the check's settings, else its
/// <c>cx.settings</c>) cut to the cap. The toolbox waits for a run to end, so the model always reads a finished run.
/// </para>
/// <para>
/// Sweeps are of the same code as test runs, with the same cap on each run's steps, all quick runs. A sweep's call waits
/// up to <see cref="SweepFollowSeconds"/> for it to end (never past <see cref="FollowUntil"/>, so the model has time to
/// finish its turn); one still going comes back with the points so far, for the model to follow with <c>get_sweep</c>,
/// stop with <c>cancel_sweep</c> (only a sweep this turn started) or leave running when it finishes. The turn's sweeps may
/// start at most <c>Ai:Agent:MaxSweepRuns</c> runs together (a sweep that would pass it isn't started; one that ended
/// counts the runs it started).
/// </para>
/// <para>
/// Results reach the model compacted (no signed links or recordings, fewer points, clipped text, at most
/// <see cref="MaxResultCharacters"/>) and each call is reported as a step with a short line for people. Every run and
/// sweep it starts is remembered, so the turn can cancel the ones still going when it is stopped or cut short, and say
/// where its sweeps went on when it finished (<see cref="LeaveSweepsAsync"/>).
/// </para>
/// <para>
/// A test run may call the model itself (<c>cx.llm()</c>), and nobody approves each one. So the turn's test runs together may
/// use as many <c>ai_tokens</c> as one run may (<c>Ai:Llm:MaxTokensPerRun</c>): each gets what the ones before it left, and
/// once nothing is left the turn starts no more of them.
/// </para>
/// <para>
/// Checks, runs, sweeps and <c>get_run_data</c> take from the person's budget for running tools
/// (<see cref="RunningToolLimiter"/>, shared with <c>/mcp</c>), so the agent can't run more than the person could.
/// </para>
/// </remarks>
public sealed partial class AgentToolbox
{
    public const string ProposeCode = "propose_code";
    public const int MaxExplanationLength = 4000;

    /// <summary>The steps of a run whose file has no <c>cx.settings(steps=...)</c> (C1's default).</summary>
    public const int DefaultSteps = 200;

    /// <summary>The most characters of one tool result for the model.</summary>
    public const int MaxResultCharacters = 40_000;

    /// <summary>How long one sweep or <c>get_sweep</c> call waits for a sweep to end, in all (by default).</summary>
    public const int SweepFollowSeconds = 60;

    private const int MaxDataCharacters = 32_000;
    private const int ModelSweepPoints = 50;
    private const int MaxRunDataRows = 2000;
    private const int MaxExamples = 3;
    private const int MaxExampleCharacters = 6_000;
    private const int ModelPoints = 25;
    private const int ModelMetrics = 24;
    private const int ModelLogs = 20;
    private const int WaitSeconds = ChaoxTools.MaxWaitSeconds;

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly ChaoxTools _tools;
    private readonly RunningToolLimiter _limiter;
    private readonly AgentCapabilities _can;
    private readonly AgentOptions _limits;
    private readonly ToolCaller _caller;
    private readonly IRunLlmUsageRepository _llmUsage;
    private readonly long _maxRunLlmTokens;
    private readonly Guid? _simulationId;
    private readonly TimeSpan _sweepFollow;
    private readonly Dictionary<string, int> _checkedSteps = new(StringComparer.Ordinal);
    private readonly HashSet<string> _checkedOk = new(StringComparer.Ordinal);
    private readonly HashSet<string> _ranOk = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, string> _runs = [];
    private readonly Dictionary<Guid, long> _runLlmTokens = [];
    private readonly Dictionary<Guid, string> _sweeps = [];
    private readonly Dictionary<Guid, int> _sweepRuns = [];
    private AgentSweepPlan? _approvedSweep;
    private int _startingRuns;
    private long _startingLlmTokens;
    private Action<AgentEvent> _emit = _ => { };
    private int _steps;
    private (string Id, string Tool)? _open;
    private string? _lastSummary;

    public AgentToolbox(
        ChaoxTools tools,
        RunningToolLimiter limiter,
        AgentContent content,
        AgentCapabilities can,
        AgentOptions limits,
        ToolCaller caller,
        IRunLlmUsageRepository llmUsage,
        long maxRunLlmTokens,
        Guid? simulationId,
        TimeSpan? sweepFollow = null,
        AgentSweepPlan? approvedSweep = null)
    {
        _tools = tools;
        _approvedSweep = approvedSweep;
        _sweepFollow = sweepFollow ?? TimeSpan.FromSeconds(SweepFollowSeconds);
        _limiter = limiter;
        _can = can;
        _limits = limits;
        _llmUsage = llmUsage;
        _maxRunLlmTokens = maxRunLlmTokens;
        _simulationId = simulationId;
        _caller = caller with { RunStarted = RunStarted, SweepStarted = SweepStarted };
        Declarations = Declare(content, can, limits);
    }

    /// <summary>The tools the model is offered.</summary>
    public IReadOnlyList<AITool> Declarations { get; }

    /// <summary>The runs started in this turn and their last known status.</summary>
    public IReadOnlyDictionary<Guid, string> Runs => _runs;

    /// <summary>The sweeps started in this turn and their last known status.</summary>
    public IReadOnlyDictionary<Guid, string> Sweeps => _sweeps;

    /// <summary>The last code the agent checked, ran or proposed.</summary>
    public string? LastTriedCode { get; private set; }

    /// <summary>
    /// The latest a <c>sweep</c> or <c>get_sweep</c> call follows a sweep: the turn's time budget less what the model needs
    /// to finish (set by the agent's loop). A sweep followed into the budget's end would be cancelled with the turn.
    /// </summary>
    public DateTime? FollowUntil { get; set; }

    /// <summary><c>ran</c>, <c>checked</c> or <c>none</c> for <paramref name="code"/> in this turn.</summary>
    public string Verified(string code)
    {
        var hash = Hash(code);
        return _ranOk.Contains(hash) ? "ran" : _checkedOk.Contains(hash) ? "checked" : "none";
    }

    /// <summary>Calls one tool, reporting it as a step through <paramref name="emit"/>. Never throws but for cancellation.</summary>
    public async Task<AgentToolOutcome> CallAsync(FunctionCallContent call, Action<AgentEvent> emit, CancellationToken cancellationToken)
    {
        _emit = emit;
        _lastSummary = null;
        var outcome = await CallCoreAsync(call, cancellationToken);
        var error = outcome.Result.ValueKind == JsonValueKind.Object && outcome.Result.TryGetProperty("error", out var e) &&
                    e.ValueKind == JsonValueKind.Object && e.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String
            ? m.GetString()
            : null;
        return outcome with { Summary = outcome.Summary ?? _lastSummary ?? $"{call.Name}: {Clip(error ?? "done", 200)}" };
    }

    /// <summary>
    /// The step still going when the turn was cut short (its time ran out): reported as an error, so nothing waits on it.
    /// </summary>
    public void Interrupt(string summary)
    {
        if (_open is { } open)
            Report(open.Id, open.Tool, false, summary);
    }

    private async Task<AgentToolOutcome> CallCoreAsync(FunctionCallContent call, CancellationToken cancellationToken)
    {
        if (call.Exception is not null)
            return new AgentToolOutcome(ErrorResult("invalid-input", $"The arguments for {call.Name} weren't valid JSON: {call.Exception.Message}"));
        JsonObject args;
        try
        {
            // Through JSON text, so every value is a plain JSON value whatever the provider parsed the arguments into.
            args = JsonNode.Parse(JsonSerializer.Serialize(call.Arguments ?? new Dictionary<string, object?>(), Json)) as JsonObject ?? [];
        }
        catch (Exception ex) when (ex is JsonException or NotSupportedException)
        {
            return new AgentToolOutcome(ErrorResult("invalid-input", $"The arguments for {call.Name} couldn't be read."));
        }

        return call.Name switch
        {
            "get_guide" => new AgentToolOutcome(await GuideAsync(args, cancellationToken)),
            "search_examples" => new AgentToolOutcome(await ExamplesAsync(args, cancellationToken)),
            "check_simulation" when _can.CanCheck => new AgentToolOutcome(await CheckAsync(args, cancellationToken)),
            "run_simulation" when _can.CanRun => new AgentToolOutcome(await RunAsync(args, cancellationToken)),
            "get_run" when _can.CanReadRuns => new AgentToolOutcome(await GetRunAsync(args, cancellationToken)),
            "get_run_data" when _can.CanReadRuns => new AgentToolOutcome(await RunDataAsync(args, cancellationToken)),
            "inspect_metric" or "compare_runs" when _can.CanReadRuns =>
                new AgentToolOutcome(await InvestigateAsync(call.Name, args, cancellationToken)),
            "sweep" when _can.CanRun => new AgentToolOutcome(await SweepAsync(args, cancellationToken)),
            "get_sweep" when _can.CanRun => new AgentToolOutcome(await GetSweepAsync(args, cancellationToken)),
            "cancel_sweep" when _can.CanRun => new AgentToolOutcome(await CancelSweepAsync(args, cancellationToken)),
            "get_data_file" when _can.CanReadData && _simulationId is not null => new AgentToolOutcome(await DataFileAsync(args, cancellationToken)),
            ProposeCode => await ProposeAsync(args, cancellationToken),
            _ => new AgentToolOutcome(ErrorResult("invalid-input",
                $"There is no tool called {call.Name} here. The tools are: {string.Join(", ", Declarations.Select(d => d.Name))}."))
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // The tools
    // -----------------------------------------------------------------------------------------------------------------

    private async Task<JsonElement> GuideAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var topic = Str(args, "topic") ?? AgentContent.OverviewTopic;
        var step = Start("get_guide", topic == AgentContent.OverviewTopic ? "reading the guide" : $"reading the guide: {topic}");
        var result = await _tools.CallAsync("get_guide", Pick(args, "topic"), _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, "get_guide", result);
        Done(step, "get_guide", topic == AgentContent.OverviewTopic ? "read the guide" : $"read the guide: {topic}");
        // The whole guide is in the instructions already; one topic is cheap to send again.
        return topic == AgentContent.OverviewTopic
            ? Element(new JsonObject
            {
                ["topic"] = topic,
                ["text"] = "The whole guide is in your instructions (\"# The chaox guide\"). Ask for one topic to read it again: " +
                           "parameters, settings, sim, channels, patterns, rules, mistakes, running."
            })
            : Element(new JsonObject { ["topic"] = topic, ["text"] = (string?)result.StructuredContent["text"] });
    }

    private async Task<JsonElement> ExamplesAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var query = Str(args, "query");
        var step = Start("search_examples", string.IsNullOrWhiteSpace(query) ? "listing the examples" : $"searching the examples for “{Clip(query, 60)}”");
        var call = Pick(args, "query", "limit");
        call["limit"] = Math.Clamp(Int(args, "limit") ?? 2, 1, MaxExamples);
        var result = await _tools.CallAsync("search_examples", call, _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, "search_examples", result);
        var examples = result.StructuredContent["examples"]?.AsArray() ?? [];
        Done(step, "search_examples", examples.Count == 0
            ? "no example matched"
            : $"found {Plural(examples.Count, "example")}: {string.Join(", ", examples.Select(e => (string?)e?["id"]))}");
        foreach (var example in examples.OfType<JsonObject>())
        {
            example["code"] = Clip((string?)example["code"] ?? string.Empty, MaxExampleCharacters);
            example["description"] = Clip((string?)example["description"] ?? string.Empty, 600);
            // The agent can't add data files (the person does, in the Files tab): their names and sizes are enough.
            example["data_files"] = new JsonArray((example["data_files"] as JsonArray ?? []).OfType<JsonObject>()
                .Select(f => (JsonNode?)new JsonObject { ["name"] = f["name"]?.DeepClone(), ["size"] = f["size"]?.DeepClone() }).ToArray());
        }
        return Element(result.StructuredContent);
    }

    private async Task<JsonElement> CheckAsync(JsonObject args, CancellationToken cancellationToken)
    {
        if (Limited("check_simulation") is { } limited)
            return limited;
        var step = Start("check_simulation", "checking the code");
        var (check, error) = await RawCheckAsync(args, cancellationToken);
        if (error is not null)
            return Fail(step, "check_simulation", error);
        var (summary, ok) = CheckSummary(check!);
        Report(step, "check_simulation", ok, summary);
        return Element(CompactCheck(check!));
    }

    /// <summary>A check through the tool layer, remembering its settings and whether it passed for this code.</summary>
    private async Task<(JsonObject? Check, ToolResult? Error)> RawCheckAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var code = Str(args, "code");
        if (code is not null)
            LastTriedCode = code;
        var call = Pick(args, "code", "params");
        // The editor's simulation: the check gets its data files (C16), as its runs do.
        if (_simulationId is { } simulation)
            call["simulation_id"] = simulation.ToString("D");
        var result = await _tools.CallAsync("check_simulation", call, _caller, cancellationToken);
        if (result.IsError)
            return (null, result);
        var check = result.StructuredContent;
        if (code is not null)
        {
            var hash = Hash(code);
            if (IntOf(check["settings"]?["steps"]) is { } n && n > 0)
                _checkedSteps[hash] = n;
            if ((bool?)check["ok"] == true)
                _checkedOk.Add(hash);
        }
        return (check, null);
    }

    private async Task<JsonElement> RunAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var code = Str(args, "code");
        if (code is null)
            return ErrorResult("invalid-input", "run_simulation needs code: the whole sim.py to run.");
        _startingLlmTokens = await LlmTokensLeftAsync(cancellationToken);
        if (_startingLlmTokens <= 0)
            return ErrorResult("limit-reached", _runs.Values.Any(IsGoing)
                ? "No run started: a test run of this turn is still going and may use the language-model tokens that are left (cx.llm). " +
                  "Wait for it with get_run first."
                : "No run started: this turn's test runs have used all the language-model tokens they may (cx.llm). " +
                  "Finish with the code you have, and tell the person that they can run it themselves.");
        if (Limited("run_simulation") is { } limited)
            return limited;
        var call = Pick(args, "code", "params", "changes", "dt", "seed");
        var (steps, note) = TestSteps(args, code, call, "this run");
        call["kind"] = "quick";
        call["wait_seconds"] = WaitSeconds;
        if (_simulationId is { } simulation)
            call["simulation_id"] = simulation.ToString("D");

        LastTriedCode = code;
        var step = Start("run_simulation", steps is { } planned ? $"running {Plural(planned, "step")}" : "running the simulation");
        var result = await _tools.CallAsync("run_simulation", call, _caller with { RunLlmTokens = _startingLlmTokens }, cancellationToken);
        result = await FollowAsync(result, cancellationToken);
        if (result.IsError)
            return Fail(step, "run_simulation", result);

        var run = result.StructuredContent;
        Track(run);
        var status = (string?)run["status"];
        if (status is "completed" or "time_limit")
            _ranOk.Add(Hash(code));
        var (summary, ok) = RunSummary(run);
        Report(step, "run_simulation", ok, summary);
        return Element(CompactRun(run, note));
    }

    /// <summary>
    /// What the turn's next test run may use of the model: what one run may, less what the turn's others used (sweeps are
    /// approved on their own). One that couldn't be followed to its end counts as all it may use, until it is over.
    /// </summary>
    private async Task<long> LlmTokensLeftAsync(CancellationToken cancellationToken)
    {
        if (_runs.Count == 0)
            return _maxRunLlmTokens;
        var usages = await _llmUsage.GetByRunIdsAsync([.. _runs.Keys], cancellationToken);
        return _maxRunLlmTokens - _runs.Sum(run =>
        {
            var usage = usages.GetValueOrDefault(run.Key);
            return IsGoing(run.Value) && usage is not { IsClosed: true }
                ? _runLlmTokens[run.Key]
                : usage is null ? 0 : usage.UsedTokens + usage.PendingTokens;
        });
    }

    private static bool IsGoing(string status) => status is "queued" or "running";

    /// <summary>
    /// The steps of a test run, or of each run of a sweep (<paramref name="what"/>), set in <paramref name="call"/>: the
    /// model's, else the file's own, cut to <c>Ai:Agent:MaxRunSteps</c>, with a note for the model when they were cut.
    /// </summary>
    private (int? Steps, string? Note) TestSteps(JsonObject args, string code, JsonObject call, string what)
    {
        string? note = null;
        int? steps = null;
        if (Num(args["steps"]) is { } asked)
        {
            steps = asked > _limits.MaxRunSteps ? _limits.MaxRunSteps : (int)asked;
            if (asked > _limits.MaxRunSteps)
                note = $"steps was cut from {asked.ToString(CultureInfo.InvariantCulture)} to {_limits.MaxRunSteps}, the most an agent test run takes.";
        }
        else if (args["steps"] is not null)
        {
            call["steps"] = args["steps"]!.DeepClone(); // not a number: the tool layer says why
        }
        else
        {
            var own = FileSteps(code);
            steps = Math.Min(own, _limits.MaxRunSteps);
            if (own > _limits.MaxRunSteps)
                note = $"The file asks for {own} steps; an agent test run takes at most {_limits.MaxRunSteps}, so {what} did {_limits.MaxRunSteps}.";
        }
        if (steps is { } n)
            call["steps"] = n;
        return (steps, note);
    }

    private async Task<JsonElement> GetRunAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var id = Str(args, "run_id") ?? string.Empty;
        var step = Start("get_run", $"reading run {Short(id)}");
        var call = Pick(args, "run_id");
        call["wait_seconds"] = WaitSeconds;
        var result = await FollowAsync(await _tools.CallAsync("get_run", call, _caller, cancellationToken), cancellationToken);
        if (result.IsError)
            return Fail(step, "get_run", result);
        var run = result.StructuredContent;
        Track(run);
        var (summary, ok) = RunSummary(run);
        Report(step, "get_run", ok, $"run {Short(id)}: {summary}");
        return Element(CompactRun(run, null));
    }

    /// <summary>The arguments of a sweep that the model chooses (its runs' <c>steps</c> have a cap of their own).</summary>
    private static readonly string[] SweepArguments =
        ["code", "axes", "mode", "samples", "sample_seed", "goal", "seeds", "params", "dt", "metrics"];

    /// <summary>
    /// <c>sweep</c>: a sweep of the code as a draft of the editor's simulation (a scratch sweep without one), every run a
    /// quick run of at most <c>Ai:Agent:MaxRunSteps</c> steps, followed for up to <see cref="SweepFollowSeconds"/>.
    /// Its runs are metered and capped as the person's sweeps are (<c>max_sweep_runs</c>, <c>concurrent_cloud_runs</c>).
    /// </summary>
    private async Task<JsonElement> SweepAsync(JsonObject args, CancellationToken cancellationToken)
    {
        // A model cannot approve its own arguments. A plan authorised by the person replaces the
        // model's arguments once, including the exact code. A second call can only propose a new plan.
        var approved = _approvedSweep;
        if (approved is not null)
        {
            _approvedSweep = null;
            args = JsonNode.Parse(approved.Arguments.GetRawText())!.AsObject();
        }
        var code = Str(args, "code");
        if (code is null)
            return ErrorResult("invalid-input", "sweep needs code: the whole sim.py to sweep.");
        // The model's schema has text here, because some providers refuse a value of two types.
        if (args["goal"] is JsonObject goal && Str(goal, "aim") is { } aim &&
            double.TryParse(aim, NumberStyles.Float, CultureInfo.InvariantCulture, out var target) && double.IsFinite(target))
            goal["aim"] = target;
        if (OverSweepRuns(args) is { } over)
            return over;
        if (Limited("sweep") is { } limited)
            return limited;
        var call = Pick(args, SweepArguments);
        var (_, note) = TestSteps(args, code, call, "each run of this sweep");
        call["kind"] = "quick";
        if (_startingRuns <= 0)
            return ErrorResult("invalid-input", "Check the axes, sample count and seeds before requesting a sweep.");
        if (approved is null || approved.Runs != _startingRuns)
        {
            var summary = $"Review {Plural(_startingRuns, "run")} of up to {call["steps"]} steps each before starting.";
            var preview = Start("sweep", "previewing sweep");
            var plan = new AgentSweepPlan(_startingRuns, Element(Pick(call, [.. SweepArguments, "steps"])));
            Report(preview, "sweep", true, summary, proposal: plan);
            return ErrorResult("approval-required", $"No runs started. {summary} Describe this proposal and end the turn. The person can approve in the editor.");
        }
        var deadline = FollowDeadline();
        call["wait_seconds"] = FirstWait(deadline);
        if (_simulationId is { } simulation)
            call["simulation_id"] = simulation.ToString("D");

        LastTriedCode = code;
        var axes = args["axes"] is JsonObject named && named.Count > 0 ? string.Join(" × ", named.Select(a => a.Key)) : null;
        var step = Start("sweep", axes is null ? "starting a sweep" : $"sweeping {Clip(axes, 80)}");
        var authorised = _caller with { ApprovedSweepRuns = approved.Runs };
        var result = await FollowSweepAsync(await _tools.CallAsync("sweep", call, authorised, cancellationToken), deadline, cancellationToken);
        if (result.IsError)
            return Fail(step, "sweep", result);
        return SweepReport(step, "sweep", result.StructuredContent, note);
    }

    private async Task<JsonElement> GetSweepAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var id = Str(args, "sweep_id") ?? string.Empty;
        var step = Start("get_sweep", $"reading sweep {Short(id)}");
        var call = Pick(args, "sweep_id");
        var deadline = FollowDeadline();
        call["wait_seconds"] = FirstWait(deadline);
        var result = await FollowSweepAsync(await _tools.CallAsync("get_sweep", call, _caller, cancellationToken), deadline, cancellationToken);
        if (result.IsError)
            return Fail(step, "get_sweep", result);
        return SweepReport(step, "get_sweep", result.StructuredContent, null);
    }

    /// <summary>
    /// <c>cancel_sweep</c>, for a sweep this turn started only: nothing in a tool result or the editor can make the agent
    /// stop the person's own sweeps (they cancel those in the Sweeps tab).
    /// </summary>
    private async Task<JsonElement> CancelSweepAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var id = Str(args, "sweep_id") ?? string.Empty;
        if (!Guid.TryParse(id, out var sweepId) || !_sweeps.ContainsKey(sweepId))
        {
            _lastSummary = "cancel_sweep: not a sweep of this turn";
            return ErrorResult("forbidden",
                "cancel_sweep stops only a sweep you started in this turn (its sweep_id from sweep). The person cancels other sweeps in the Sweeps tab.");
        }
        var step = Start("cancel_sweep", $"cancelling sweep {Short(id)}");
        var result = await _tools.CallAsync("cancel_sweep", Pick(args, "sweep_id"), _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, "cancel_sweep", result);
        return SweepReport(step, "cancel_sweep", result.StructuredContent, null);
    }

    /// <summary>The runs this turn's sweeps count against <c>Ai:Agent:MaxSweepRuns</c>.</summary>
    public int SweepRunsStarted => _sweepRuns.Values.Sum();

    /// <summary>
    /// A <c>limit-reached</c> result when the sweep would take this turn's sweeps past <c>Ai:Agent:MaxSweepRuns</c> runs,
    /// else null. A range may expand to more or fewer distinct values once the parameter types are known.
    /// The command rechecks this count after validating the schema, before it can enqueue any runs.
    /// </summary>
    private JsonElement? OverSweepRuns(JsonObject args)
    {
        var spec = new JsonObject();
        foreach (var (argument, key) in ChaoxTools.SpecArguments.Where(a => a.Argument is "axes" or "mode" or "samples" or "sample_seed" or "goal" or "seeds"))
            if (args[argument] is { } value)
                spec[key] = value.DeepClone();
        try
        {
            _startingRuns = SweepSpec.Parse(spec, null, null, null).Total;
        }
        catch (Exception ex) when (ex is ValidationException or InvalidOperationException or FormatException or OverflowException)
        {
            // Not a spec that counts (the model wrote it): the tool layer refuses it with the reason.
            _startingRuns = 0;
            return null;
        }
        var started = SweepRunsStarted;
        var max = _limits.MaxSweepRuns;
        if (started + _startingRuns <= max)
            return null;
        _lastSummary = "sweep: not started (over the runs an agent's sweeps may start in one turn)";
        var so = started == 0 ? string.Empty : $" This turn's sweeps have already started {started.ToString("N0", CultureInfo.InvariantCulture)} of them.";
        return Element(new JsonObject
        {
            ["error"] = new JsonObject
            {
                ["code"] = "limit-reached",
                ["message"] = $"Not started: this sweep would start {Plural(_startingRuns, "run")} (points × seeds), and an agent's sweeps may " +
                              $"start at most {Plural(max, "run")} in one turn.{so} Use fewer values or seeds, or tell the person they can " +
                              "sweep more themselves in the Sweeps tab.",
                ["detail"] = new JsonObject { ["runs"] = _startingRuns, ["started"] = started, ["max"] = max }
            }
        });
    }

    /// <summary>Where the person finds the turn's sweeps: the simulation's Sweeps tab, or Agent runs for a scratch sweep.</summary>
    private string SweepsWhere => _simulationId is null ? "on the Agent runs page" : "in the Sweeps tab";

    /// <summary>When a call that starts following a sweep now stops: <see cref="SweepFollowSeconds"/> on, or <see cref="FollowUntil"/>.</summary>
    private DateTime FollowDeadline()
    {
        var deadline = DateTime.UtcNow + _sweepFollow;
        return FollowUntil is { } until && until < deadline ? until : deadline;
    }

    /// <summary>The first call's wait for a sweep: 25 s, or less when the follow ends sooner.</summary>
    private static int FirstWait(DateTime deadline) =>
        (int)Math.Clamp(Math.Floor((deadline - DateTime.UtcNow).TotalSeconds), 0, WaitSeconds);

    /// <summary>
    /// The turn finished (code, an answer, the model-call limit) with sweeps still going: they keep running, and each is
    /// reported as a step that says so and where the person finds it (read again first: one may have ended meanwhile).
    /// </summary>
    public async Task LeaveSweepsAsync(Action<AgentEvent> emit, CancellationToken cancellationToken)
    {
        _emit = emit;
        var where = SweepsWhere;
        foreach (var id in _sweeps.Where(s => s.Value is "queued" or "running").Select(s => s.Key).ToList())
        {
            var step = Start("sweep", $"sweep {Short(id.ToString("D"))} after this turn");
            JsonObject? sweep = null;
            try
            {
                var result = await _tools.CallAsync("get_sweep", new JsonObject { ["sweep_id"] = id.ToString("D"), ["wait_seconds"] = 0 }, _caller, cancellationToken);
                if (!result.IsError)
                    sweep = result.StructuredContent;
            }
            catch (OperationCanceledException)
            {
                // Out of time to look again: what the turn saw last stands.
            }
            if (sweep is not null)
                TrackSweep(sweep);
            var counts = sweep is null ? null : $"{IntOf(sweep["done"]) ?? 0} of {Plural(IntOf(sweep["total"]) ?? 0, "run")} done";
            Done(step, "sweep", _sweeps[id] is "queued" or "running"
                ? $"sweep {Short(id.ToString("D"))} keeps running{(counts is null ? string.Empty : $": {counts}")}; it's {where}"
                : $"sweep {Short(id.ToString("D"))} has ended ({SweepSummary(sweep!).Summary}); it's {where}");
        }
    }

    /// <summary>Follows a sweep still queued or running (25 s at a time) until it ends, <paramref name="deadline"/> passes or the turn is cancelled.</summary>
    private async Task<ToolResult> FollowSweepAsync(ToolResult result, DateTime deadline, CancellationToken cancellationToken)
    {
        while (!result.IsError && (string?)result.StructuredContent["status"] is "queued" or "running" &&
               (string?)result.StructuredContent["sweep_id"] is { } id && deadline - DateTime.UtcNow is { TotalSeconds: >= 1 } left)
        {
            TrackSweep(result.StructuredContent);
            var wait = Math.Min(WaitSeconds, (int)left.TotalSeconds);
            result = await _tools.CallAsync("get_sweep", new JsonObject { ["sweep_id"] = id, ["wait_seconds"] = wait }, _caller, cancellationToken);
        }
        return result;
    }

    private JsonElement SweepReport(string step, string tool, JsonObject sweep, string? note)
    {
        TrackSweep(sweep);
        var (summary, ok) = SweepSummary(sweep);
        Report(step, tool, ok, summary);
        return Element(CompactSweep(sweep, note, SweepsWhere));
    }

    /// <summary>
    /// <c>get_data_file</c>: the start of one of the editor's simulation's data files (C16), as text, without the signed
    /// link (the model can't follow it). Free like the other reads: it runs no code.
    /// </summary>
    private async Task<JsonElement> DataFileAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var name = Str(args, "name") ?? string.Empty;
        var step = Start("get_data_file", $"reading {Clip(name, 60)}");
        var call = Pick(args, "name");
        call["simulation_id"] = _simulationId!.Value.ToString("D");
        call["max_bytes"] = Math.Clamp(Int(args, "max_bytes") ?? MaxDataCharacters, 1, MaxDataCharacters);
        var result = await _tools.CallAsync("get_data_file", call, _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, "get_data_file", result);
        var file = result.StructuredContent;
        file.Remove("download_url");
        Done(step, "get_data_file", file["text"] is null ? $"read {Clip(name, 60)} (binary)" : $"read {Clip(name, 60)}");
        return Element(file);
    }

    private async Task<JsonElement> InvestigateAsync(string tool, JsonObject args, CancellationToken cancellationToken)
    {
        if (Limited(tool) is { } limited)
            return limited;
        var inspect = tool == "inspect_metric";
        var step = Start(tool, inspect ? "checking recorded observations" : "comparing runs");
        if (!inspect)
            args["points"] = 0; // For exact times use inspect_metric. Avoid carrying sampled trajectories into the answer.
        var result = await _tools.CallAsync(tool, args, _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, tool, result);
        var data = result.StructuredContent;
        if (inspect)
        {
            var evidence = new List<AgentObservation>();
            foreach (var (key, label) in new[] { ("first_match", "First match"), ("min", "Minimum"), ("max", "Maximum") })
            {
                if (data[key] is not JsonObject point || Str(point, "url") is not { } url)
                    continue;
                var value = $"{label} · {data["metric"]} {point["value"]} {data["unit"]} · step {point["step"]} · t {point["t"]}";
                evidence.Add(new AgentObservation(value, url));
            }
            Report(step, tool, true, $"Run {Short(Str(data, "run_id")!)} ({data["status"]}) · {data["rows"]} observations · {data["missing"]} missing",
                evidence: evidence);
            if (Size(data) > MaxResultCharacters)
            {
                data["points"] = new JsonArray();
                data["truncated"] = true;
            }
        }
        else
        {
            // Keep run identity, parameters, statuses and exact summaries. Never send signed recording links.
            foreach (var run in data["runs"]!.AsArray().OfType<JsonObject>())
            {
                run.Remove("error");
                run.Remove("params");
                run.Remove("summary");
            }
            Done(step, tool, $"compared {data["runs"]!.AsArray().Count} runs");
        }
        return Size(data) <= MaxResultCharacters ? Element(data)
            : ErrorResult("too-large", "The result is too wide. Request fewer runs, metrics or points.");
    }

    private async Task<JsonElement> RunDataAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var what = Str(args, "what") == "logs" ? "logs" : "metrics";
        if (Limited("get_run_data") is { } limited)
            return limited;
        var step = Start("get_run_data", $"reading the run's {what}");
        var call = Pick(args, "run_id", "what", "names", "every", "format", "max_rows");
        call["max_rows"] = Math.Clamp(Int(args, "max_rows") ?? 1000, 1, MaxRunDataRows);
        var result = await _tools.CallAsync("get_run_data", call, _caller, cancellationToken);
        if (result.IsError)
            return Fail(step, "get_run_data", result);
        var data = result.StructuredContent;
        var rows = IntOf(data["rows"]) ?? 0;
        Done(step, "get_run_data", $"read {Plural(rows, what == "logs" ? "log entry" : "metric row", what == "logs" ? "log entries" : null)}");

        var compact = new JsonObject { ["format"] = data["format"]?.DeepClone(), ["rows"] = rows, ["truncated"] = data["truncated"]?.DeepClone() ?? false };
        if (data["data"] is { } inline)
        {
            var text = inline is JsonValue v && v.TryGetValue<string>(out var s) ? s : inline.ToJsonString();
            if (text.Length > MaxDataCharacters)
            {
                compact["data"] = text[..MaxDataCharacters];
                compact["note"] = "The data was cut here. Narrow it with names, every or max_rows.";
            }
            else
            {
                compact["data"] = inline.DeepClone();
            }
        }
        else
        {
            compact["note"] = "Too much data to read here; narrow it with names, every or max_rows.";
        }
        return Element(compact);
    }

    /// <summary>
    /// <c>propose_code</c>: the turn's answer. Code that hasn't passed a check in this turn is checked first (when
    /// checks are available); code that fails goes back to the model with the problems instead of to the person.
    /// </summary>
    private async Task<AgentToolOutcome> ProposeAsync(JsonObject args, CancellationToken cancellationToken)
    {
        var code = Str(args, "code");
        var explanation = Str(args, "explanation")?.Trim() ?? string.Empty;
        if (string.IsNullOrWhiteSpace(code))
            return new AgentToolOutcome(ErrorResult("invalid-input", "propose_code needs code: the whole sim.py."));
        if (!SimulationSourceLimits.IsWithinLimit(code))
            return new AgentToolOutcome(ErrorResult("too-large", $"code may be at most {SimulationSourceLimits.MaxSourceBytes} bytes."));
        LastTriedCode = code;

        // A pre-check the person's budget can't pay for is skipped: checks are a help, not a gate.
        if (_can.CanCheck && !_checkedOk.Contains(Hash(code)) && _limiter.TryAcquire(_caller.UserId, out _))
        {
            var step = Start("check_simulation", "checking the final code");
            var (check, error) = await RawCheckAsync(new JsonObject { ["code"] = code }, cancellationToken);
            if (error is not null)
            {
                // Checks are a help, not a gate: when they can't run, the code goes over unverified.
                Fail(step, "check_simulation", error);
            }
            else if ((bool?)check!["ok"] != true)
            {
                var (summary, _) = CheckSummary(check);
                Report(step, "check_simulation", false, summary);
                var refused = CompactCheck(check);
                refused["error"] = new JsonObject
                {
                    ["code"] = "check-failed",
                    ["message"] = "propose_code refused: this code doesn't pass check_simulation (problems below). Fix it, check it and propose it again."
                };
                return new AgentToolOutcome(Element(refused));
            }
            else
            {
                Report(step, "check_simulation", true, CheckSummary(check).Summary);
            }
        }

        var proposed = new AgentCodeEvent(code, Clip(explanation, MaxExplanationLength), Verified(code), Final: true);
        return new AgentToolOutcome(Element(new JsonObject { ["ok"] = true, ["message"] = "Handed to the person." }), proposed);
    }

    /// <summary>Waits for a run still queued or running (25 s at a time) until it ends or the turn is cancelled.</summary>
    private async Task<ToolResult> FollowAsync(ToolResult result, CancellationToken cancellationToken)
    {
        while (!result.IsError && (string?)result.StructuredContent["status"] is "queued" or "running" &&
               (string?)result.StructuredContent["run_id"] is { } id)
        {
            Track(result.StructuredContent);
            result = await _tools.CallAsync("get_run", new JsonObject { ["run_id"] = id, ["wait_seconds"] = WaitSeconds }, _caller, cancellationToken);
        }
        return result;
    }

    private void RunStarted(Guid runId)
    {
        _runs[runId] = "queued";
        _runLlmTokens[runId] = _startingLlmTokens;
        _emit(new AgentRunEvent(runId, "queued"));
    }

    private void SweepStarted(Guid sweepId)
    {
        _sweeps[sweepId] = "queued";
        _sweepRuns[sweepId] = _startingRuns;
    }

    /// <summary>The status of a sweep this turn started (others aren't followed, nor cancelled at its end).</summary>
    private void TrackSweep(JsonObject sweep)
    {
        if (!Guid.TryParse((string?)sweep["sweep_id"], out var id) || !_sweeps.ContainsKey(id) || (string?)sweep["status"] is not { } status)
            return;
        _sweeps[id] = status;
        // Against Ai:Agent:MaxSweepRuns: all its runs while it goes, the ones it started once it has ended (cancelled early).
        var runs = status is "queued" or "running" ? IntOf(sweep["total"]) : (IntOf(sweep["done"]) ?? 0) + (IntOf(sweep["running"]) ?? 0);
        if (runs is { } counted)
            _sweepRuns[id] = counted;
    }

    private void Track(JsonObject run)
    {
        if (!Guid.TryParse((string?)run["run_id"], out var id) || (string?)run["status"] is not { } status)
            return;
        // Only runs this turn started are followed (and cancelled at its end); reading another changes nothing.
        if (!_runs.TryGetValue(id, out var known) || known == status)
            return;
        _runs[id] = status;
        if (status is not ("queued" or "running"))
            _emit(new AgentRunEvent(id, status));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Steps
    // -----------------------------------------------------------------------------------------------------------------

    private string Start(string tool, string summary)
    {
        var id = $"step-{++_steps}";
        _open = (id, tool);
        _emit(new AgentStepEvent(id, tool, AgentStepEvent.Started, summary));
        return id;
    }

    private void Done(string id, string tool, string summary) => Report(id, tool, true, summary);

    private void Report(string id, string tool, bool ok, string summary,
        AgentSweepPlan? proposal = null, IReadOnlyList<AgentObservation>? evidence = null)
    {
        if (_open?.Id == id)
            _open = null;
        _lastSummary = $"{tool}: {Clip(summary, 240)}";
        _emit(new AgentStepEvent(id, tool, ok ? AgentStepEvent.Ok : AgentStepEvent.Failed, Clip(summary, 240))
            { ProposedSweep = proposal, Evidence = evidence });
    }

    /// <summary>
    /// An <c>unavailable</c> result when the person's budget for running tools is spent (shared with <c>/mcp</c>), else
    /// null and one call taken from it.
    /// </summary>
    private JsonElement? Limited(string tool)
    {
        if (_limiter.TryAcquire(_caller.UserId, out var retryAfter))
            return null;
        var seconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
        _lastSummary = $"{tool}: not run (too many runs and checks this minute)";
        return Element(new JsonObject
        {
            ["error"] = new JsonObject
            {
                ["code"] = "unavailable",
                ["message"] = $"Too many runs and checks this minute. Try again in {seconds} s, or propose the code you have.",
                ["detail"] = new JsonObject { ["retry_after_seconds"] = seconds }
            }
        });
    }

    private JsonElement Fail(string id, string tool, ToolResult error)
    {
        Report(id, tool, false, (string?)error.StructuredContent["error"]?["message"] ?? error.Text);
        return CompactError(error);
    }

    /// <summary>"checked ✓", "checked ✓ (1 warning)" or "check failed: line 12: NameError: ...".</summary>
    public static (string Summary, bool Ok) CheckSummary(JsonObject check)
    {
        var problems = check["problems"]?.AsArray().OfType<JsonObject>().ToList() ?? [];
        var errors = problems.Where(p => (string?)p["severity"] == "error").ToList();
        if ((bool?)check["ok"] == true)
        {
            var warnings = problems.Count - errors.Count;
            return (warnings > 0 ? $"checked ✓ ({Plural(warnings, "warning")})" : "checked ✓", true);
        }
        var first = errors.FirstOrDefault() ?? problems.FirstOrDefault();
        if (first is null)
            return ("check failed", false);
        var line = first["line"] is JsonValue l ? $"line {l.ToJsonString()}: " : string.Empty;
        var more = errors.Count > 1 ? $" (+{errors.Count - 1} more)" : string.Empty;
        return ($"check failed: {line}{(string?)first["message"]}{more}", false);
    }

    /// <summary>
    /// "ran 600 steps: prey 300 → 0 at t = 40, predators 20 → 3", "stopped after 412 of 600 steps", "failed at step 12
    /// (line 30): ZeroDivisionError: division by zero", "hit the time limit after 1,234 steps".
    /// </summary>
    public static (string Summary, bool Ok) RunSummary(JsonObject run)
    {
        var status = (string?)run["status"];
        var done = IntOf(run["steps_completed"]) ?? 0;
        var planned = IntOf(run["steps"]);
        switch (status)
        {
            case "failed":
            {
                var error = run["error"] as JsonObject;
                var where = new List<string>();
                if (error?["step"] is JsonValue s)
                    where.Add($"at step {s.ToJsonString()}");
                if (error?["line"] is JsonValue l)
                    where.Add($"(line {l.ToJsonString()})");
                return ($"failed{(where.Count > 0 ? " " + string.Join(" ", where) : string.Empty)}: {(string?)error?["message"] ?? "the simulation raised"}", false);
            }
            case "error":
                return ($"the run ended without a result: {(string?)run["error"]?["message"] ?? "server error"}", false);
            case "canceled":
                return ("the run was cancelled", false);
            case "queued" or "running":
                return ($"still {status} after {Plural(done, "step")}", false);
        }

        var head = status == "time_limit"
            ? $"hit the time limit after {Plural(done, "step")}"
            : planned is { } p && done < p ? $"stopped after {done} of {Plural(p, "step")}" : $"ran {Plural(done, "step")}";
        var trends = Trends(run);
        return (trends.Length > 0 ? $"{head}: {trends}" : head, true);
    }

    /// <summary>The first metrics' first and last values ("prey 300 → 0 at t = 40").</summary>
    private static string Trends(JsonObject run)
    {
        if (run["metrics"] is not JsonObject metrics || metrics.Count == 0)
            return string.Empty;
        var order = run["channels"]?["order"]?.AsArray().Select(n => (string?)n).OfType<string>().Where(metrics.ContainsKey).ToList()
                    ?? [];
        if (order.Count == 0)
            order = metrics.Select(m => m.Key).ToList();
        var done = Num(run["steps_completed"]) ?? 0;
        var dt = Num(run["t"]) is { } end && done > 0 ? end / done : (double?)null;

        var parts = new List<string>();
        foreach (var name in order.Take(3))
        {
            var points = metrics[name]?["points"]?.AsArray().OfType<JsonArray>()
                .Select(pt => (Step: Num(pt[0]), Value: Num(pt.Count > 1 ? pt[1] : null)))
                .Where(pt => pt.Step is not null && pt.Value is not null)
                .ToList() ?? [];
            if (points.Count == 0)
                continue;
            var (first, last) = (points[0].Value!.Value, points[^1].Value!.Value);
            var text = $"{Clip(name, 40)} {Format(first)} → {Format(last)}";
            if (last == 0 && first != 0 && dt is { } d && points.FirstOrDefault(pt => pt.Value == 0) is { Step: { } zeroStep })
                text += $" at t = {Format(zeroStep * d)}";
            parts.Add(text);
        }
        return string.Join(", ", parts);
    }

    /// <summary>
    /// "swept 6 points: 12 of 12 runs done", "sweep still running: 4 of 12 runs done", "sweep cancelled: 4 of 12 runs
    /// done (2 without a result)", "sweep failed: None of the sweep's runs ended with a result.".
    /// </summary>
    public static (string Summary, bool Ok) SweepSummary(JsonObject sweep)
    {
        var status = (string?)sweep["status"];
        var counts = $"{IntOf(sweep["done"]) ?? 0} of {Plural(IntOf(sweep["total"]) ?? 0, "run")} done";
        if (IntOf(sweep["failed"]) is > 0 and var failed)
            counts += $" ({failed} without a result)";
        var why = (string?)sweep["error"]?["message"];
        return status switch
        {
            "completed" => ($"swept {Plural(IntOf(sweep["points_total"]) ?? 0, "point")}: {counts}", true),
            "queued" or "running" => ($"sweep still {status}: {counts}", true),
            "canceled" => ($"sweep cancelled: {counts}", true),
            "partial" => ($"sweep stopped early: {counts}{(why is null ? string.Empty : $". {why}")}", true),
            _ => ($"sweep {status}: {why ?? counts}", false)
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Results for the model
    // -----------------------------------------------------------------------------------------------------------------

    private static JsonObject CompactCheck(JsonObject check)
    {
        var result = new JsonObject
        {
            ["ok"] = check["ok"]?.DeepClone(),
            ["problems"] = new JsonArray((check["problems"]?.AsArray() ?? []).Take(20).Select(p => (JsonNode?)Problem(p)).ToArray()),
            ["params"] = check["params"]?.DeepClone(),
            ["settings"] = check["settings"]?.DeepClone(),
            ["channels"] = Channels(check["channels"]),
            ["setup_seconds"] = check["setup_seconds"]?.DeepClone(),
            ["step_seconds"] = check["step_seconds"]?.DeepClone(),
            ["summary"] = ClipJson(check["summary"], 2000),
            ["logs"] = Logs(check["logs"])
        };
        if (Size(result) > MaxResultCharacters)
        {
            // Wide parameter schemas, channel lists or tracebacks: keep the problems' messages and lines first.
            result.Remove("logs");
            foreach (var problem in result["problems"]!.AsArray().OfType<JsonObject>())
                problem.Remove("traceback");
        }
        if (Size(result) > MaxResultCharacters)
        {
            result["params"] = ClipJson(result["params"], 4000);
            result["channels"] = ClipJson(result["channels"], 4000);
            result["problems"] = new JsonArray(result["problems"]!.AsArray().Take(5).Select(p => p?.DeepClone()).ToArray());
            result["note"] = "Shortened: the whole check was too large to send.";
        }
        return result;
    }

    private static JsonObject CompactRun(JsonObject run, string? note)
    {
        var metrics = new JsonObject();
        foreach (var (name, value) in (run["metrics"] as JsonObject ?? []).Take(ModelMetrics))
        {
            if (value is not JsonObject metric)
                continue;
            var points = metric["points"]?.AsArray() ?? [];
            metrics[name] = new JsonObject
            {
                ["last"] = metric["last"]?.DeepClone(),
                ["min"] = metric["min"]?.DeepClone(),
                ["max"] = metric["max"]?.DeepClone(),
                ["mean"] = metric["mean"]?.DeepClone(),
                ["points"] = Thin(points, ModelPoints)
            };
        }

        var result = new JsonObject
        {
            ["run_id"] = run["run_id"]?.DeepClone(),
            ["status"] = run["status"]?.DeepClone(),
            ["steps"] = run["steps"]?.DeepClone(),
            ["steps_completed"] = run["steps_completed"]?.DeepClone(),
            ["t"] = run["t"]?.DeepClone(),
            ["seed"] = run["seed"]?.DeepClone(),
            ["params"] = ClipJson(run["params"], 2000),
            ["changes"] = ClipJson(run["changes"], 2000),
            ["duration_seconds"] = run["duration_seconds"]?.DeepClone(),
            ["summary"] = ClipJson(run["summary"], 4000),
            ["error"] = run["error"] is JsonObject error ? Problem(error) : null,
            ["metrics"] = metrics,
            ["channels"] = Channels(run["channels"]),
            ["logs_tail"] = Logs(run["logs_tail"])
        };
        if (note is not null)
            result["note"] = note;
        if (Size(result) > MaxResultCharacters)
        {
            foreach (var (_, metric) in metrics)
                metric!.AsObject().Remove("points");
            result["note"] = ((note ?? string.Empty) + " The metric points were left out to keep this short; read them with get_run_data.").Trim();
        }
        if (Size(result) > MaxResultCharacters)
        {
            result.Remove("logs_tail");
            result["params"] = ClipJson(result["params"], 1000);
            result["channels"] = ClipJson(result["channels"], 2000);
            result["metrics"] = ClipJson(result["metrics"], 8000);
        }
        return result;
    }

    /// <summary>A sweep result for the model: its counts and at most <see cref="ModelSweepPoints"/> points, without links or paths.</summary>
    private static JsonObject CompactSweep(JsonObject sweep, string? note, string where)
    {
        var points = sweep["points"] as JsonArray ?? [];
        var total = IntOf(sweep["points_total"]) ?? points.Count;
        var notes = new List<string>();
        if (note is not null)
            notes.Add(note);
        if ((string?)sweep["status"] is "queued" or "running")
            notes.Add("The sweep is still going: call get_sweep with its sweep_id to follow it, cancel_sweep to stop it, or " +
                      $"finish your turn: it keeps running, and the person sees it {where}.");
        var result = new JsonObject
        {
            ["sweep_id"] = sweep["sweep_id"]?.DeepClone(),
            ["status"] = sweep["status"]?.DeepClone(),
            ["total"] = sweep["total"]?.DeepClone(),
            ["done"] = sweep["done"]?.DeepClone(),
            ["failed"] = sweep["failed"]?.DeepClone(),
            ["running"] = sweep["running"]?.DeepClone(),
            ["points_total"] = total,
            ["error"] = sweep["error"]?.DeepClone()
        };
        for (var keep = Math.Min(points.Count, ModelSweepPoints); ; keep /= 2)
        {
            result["points"] = new JsonArray(points.Take(keep).Select(p => p?.DeepClone()).ToArray());
            var shown = keep < total ? $"These are the first {keep} of its {total} points." : null;
            result["note"] = string.Join(" ", shown is null ? notes : [.. notes, shown]) is { Length: > 0 } text ? text : null;
            if (Size(result) <= MaxResultCharacters || keep == 0)
                break;
        }
        if (result["note"] is null)
            result.Remove("note");
        return result;
    }

    private static JsonElement CompactError(ToolResult error)
    {
        var source = error.StructuredContent["error"] as JsonObject;
        var compact = new JsonObject
        {
            ["code"] = source?["code"]?.DeepClone() ?? "error",
            ["message"] = source?["message"]?.DeepClone() ?? error.Text
        };
        if (source?["detail"] is { } detail)
            compact["detail"] = ClipJson(detail, 2000);
        return Element(new JsonObject { ["error"] = compact });
    }

    private static JsonElement ErrorResult(string code, string message) =>
        Element(new JsonObject { ["error"] = new JsonObject { ["code"] = code, ["message"] = message } });

    private static JsonObject Problem(JsonNode? problem)
    {
        var result = new JsonObject();
        foreach (var key in new[] { "severity", "phase", "message", "line", "step", "source_line", "traceback" })
        {
            if (problem?[key] is { } value)
                result[key] = value is JsonValue v && v.TryGetValue<string>(out var text) ? Clip(text, key == "traceback" ? 2000 : 600) : value.DeepClone();
        }
        return result;
    }

    /// <summary>A channel index as <c>{name: kind}</c>.</summary>
    private static JsonObject Channels(JsonNode? index)
    {
        var result = new JsonObject();
        foreach (var name in index?["order"]?.AsArray().Select(n => (string?)n).OfType<string>().Take(64) ?? [])
            result[name] = (string?)index!["items"]?[name]?["kind"];
        return result;
    }

    private static JsonArray Logs(JsonNode? logs) =>
        new((logs?.AsArray() ?? []).TakeLast(ModelLogs).OfType<JsonObject>().Select(entry => (JsonNode?)new JsonObject
        {
            ["step"] = entry["step"]?.DeepClone(),
            ["level"] = entry["level"]?.DeepClone(),
            ["message"] = Clip((string?)entry["message"] ?? string.Empty, 300)
        }).ToArray());

    /// <summary>At most <paramref name="count"/> points, evenly spread, keeping the first and the last.</summary>
    private static JsonArray Thin(JsonArray points, int count)
    {
        if (points.Count <= count)
            return (JsonArray)points.DeepClone();
        var kept = new JsonArray();
        for (var i = 0; i < count; i++)
            kept.Add(points[(int)Math.Round(i * (points.Count - 1) / (double)(count - 1))]?.DeepClone());
        return kept;
    }

    private static JsonNode? ClipJson(JsonNode? node, int length)
    {
        if (node is null)
            return null;
        var text = node.ToJsonString();
        return text.Length <= length ? node.DeepClone() : JsonValue.Create(text[..length] + "…");
    }

    /// <summary>The length of <paramref name="node"/> as JSON text.</summary>
    public static int Size(JsonNode node) => node.ToJsonString().Length;

    // -----------------------------------------------------------------------------------------------------------------
    // The tools the model sees
    // -----------------------------------------------------------------------------------------------------------------

    private static IReadOnlyList<AITool> Declare(AgentContent content, AgentCapabilities can, AgentOptions limits)
    {
        var topics = new JsonArray(new[] { AgentContent.OverviewTopic }.Concat(
            content.Contract["guide"]!["topics"]!.AsObject().Select(t => t.Key)).Select(t => (JsonNode?)JsonValue.Create(t)).ToArray());
        var tools = new List<AITool>
        {
            Declare("get_guide", Description(content, "get_guide"), Schema(new JsonObject
            {
                ["topic"] = new JsonObject
                {
                    ["type"] = "string",
                    ["enum"] = topics,
                    ["description"] = "overview (the whole guide, already in your instructions) or one section."
                }
            })),
            Declare("search_examples", Description(content, "search_examples"), Schema(new JsonObject
            {
                ["query"] = new JsonObject { ["type"] = "string", ["description"] = "Words to look for, e.g. \"network epidemic\" or \"simpy queue\"." },
                ["limit"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["maximum"] = MaxExamples, ["description"] = "How many (at most 3)." }
            }))
        };
        if (can.CanCheck)
        {
            tools.Add(Declare("check_simulation", Description(content, "check_simulation"), Schema(new JsonObject
            {
                ["code"] = Code("The whole sim.py."),
                ["params"] = ParamsSchema()
            }, "code")));
        }
        if (can.CanRun)
        {
            tools.Add(Declare("run_simulation",
                "Runs the code on the server (a quick run, as a draft of the editor's simulation) and waits for it to end. Returns " +
                "status, summary, each metric's last, min, max and mean with points over time ([step, value]), the end of the log, " +
                "and the error with its line if the simulation raised (status failed: fix the code and run again). Read the " +
                "metrics to judge whether the model behaves as intended, not only whether it runs. " +
                $"A test run takes at most {limits.MaxRunSteps} steps; without steps it takes the file's own, cut to that. " +
                "Pass a seed to make a run repeatable.",
                Schema(new JsonObject
                {
                    ["code"] = Code("The whole sim.py to run."),
                    ["params"] = ParamsSchema(),
                    ["changes"] = ChangesSchema(),
                    ["steps"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["maximum"] = limits.MaxRunSteps, ["description"] = "Steps to run (default: the file's settings, at most the cap)." },
                    ["dt"] = new JsonObject { ["type"] = "number", ["description"] = "Time step, positive (default: the file's settings)." },
                    ["seed"] = new JsonObject { ["type"] = "integer", ["minimum"] = 0, ["maximum"] = 4294967295L, ["description"] = "Random seed (default: a random one, reported in the result)." }
                }, "code")));
        }
        if (can.CanReadRuns)
        {
            tools.Add(Declare("get_run",
                "A run's result again (the same fields as run_simulation), for a run_id from run_simulation or the person's last run. Waits for a run still going.",
                Schema(new JsonObject { ["run_id"] = new JsonObject { ["type"] = "string", ["description"] = "The run's id." } }, "run_id")));
            tools.Add(Declare("get_run_data", Description(content, "get_run_data"), Schema(new JsonObject
            {
                ["run_id"] = new JsonObject { ["type"] = "string", ["description"] = "The run's id." },
                ["what"] = new JsonObject
                {
                    ["type"] = "string", ["enum"] = new JsonArray("metrics", "logs"),
                    ["description"] = "metrics: every recorded value of the run's metrics; logs: its log entries."
                },
                ["names"] = new JsonObject { ["type"] = "array", ["items"] = new JsonObject { ["type"] = "string" }, ["description"] = "Only these metrics (default: all)." },
                ["every"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["description"] = "Only steps that are a multiple of this." },
                ["format"] = new JsonObject { ["type"] = "string", ["enum"] = new JsonArray("csv", "json") },
                ["max_rows"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["maximum"] = MaxRunDataRows, ["description"] = $"At most {MaxRunDataRows} (default 1000)." }
            }, "run_id", "what")));
            var inspect = content.Tool("inspect_metric")!["inputSchema"]!["properties"]!.DeepClone().AsObject();
            tools.Add(Declare("inspect_metric", Description(content, "inspect_metric"), Schema(inspect, "run_id", "metric")));
            var compare = content.Tool("compare_runs")!["inputSchema"]!["properties"]!.DeepClone().AsObject();
            compare.Remove("points");
            tools.Add(Declare("compare_runs",
                "Compare two to six runs by parameters, seed, status, steps and metric statistics. Check exact observations with inspect_metric.",
                Schema(compare, "run_ids")));
        }
        if (can.CanRun)
        {
            var sweepId = new JsonObject { ["type"] = "string", ["description"] = "The sweep_id a sweep result gave." };
            tools.Add(Declare("sweep",
                "Propose a batch for the person's review. An approved turn runs only their approved plan once. " +
                "Runs the code over many parameter values and seeds on the server (a sweep of quick runs, as a draft of the editor's " +
                "simulation) and returns, for each point, the mean, std, min and max over its seeds of each summary number " +
                "(summary.key) and each metric's last value. Use it once the code checks and runs, when the person wants to know how " +
                "an outcome depends on parameters. mode grid (the default) runs every combination of the axes; mode random draws " +
                "samples points; mode search tries samples settings one round after another to bring goal's number as low, high or " +
                "near a value as it can: use it to fit parameters to measured numbers (cx.measured) or to find the best settings. " +
                "Its points come best first. Every run is metered like a test run and takes at most " +
                $"{limits.MaxRunSteps.ToString(CultureInfo.InvariantCulture)} steps, and your sweeps may start at most " +
                $"{limits.MaxSweepRuns.ToString(CultureInfo.InvariantCulture)} runs (points × seeds) in this turn, all " +
                "together: keep it small, a few values per parameter and a few seeds. It waits up to a minute; a sweep " +
                "still going comes back with the points so far: follow it with get_sweep, or stop it with cancel_sweep. A sweep " +
                "still going when you finish keeps running (the person sees it in the Sweeps tab); one going when the person " +
                "stops you or your time runs out is cancelled.",
                Schema(new JsonObject
                {
                    ["code"] = Code("The whole sim.py to sweep."),
                    ["axes"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["description"] = "The parameters to vary, each with a list of values, e.g. {\"rate\": [0.1, 0.2, 0.4]}, or a range, " +
                                          "e.g. {\"n\": {\"from\": 100, \"to\": 1000, \"count\": 4, \"log\": true}} (count values from from to to; " +
                                          "log spaces them geometrically). Use explicit values for integers. A range whose count " +
                                          "changes after rounding needs a new proposal. Values must fit the parameter's declaration."
                    },
                    ["mode"] = new JsonObject { ["type"] = "string", ["enum"] = new JsonArray("grid", "random", "search") },
                    ["samples"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["description"] = "How many points mode random draws, or how many settings mode search tries (about 20 per axis or more)." },
                    ["goal"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["description"] = "mode search only, and required there: what to look for. A try whose runs don't all complete with this " +
                                          "number counts as the worst.",
                        ["properties"] = new JsonObject
                        {
                            ["metric"] = new JsonObject
                            {
                                ["type"] = "string",
                                ["description"] = "A number summary() returns, or a metric (its last value), by its name, such as infected error, " +
                                                  "the number cx.measured adds to the result."
                            },
                            ["aim"] = new JsonObject
                            {
                                ["type"] = "string",
                                ["description"] = "lowest (default), highest, or the number to come near, such as 12.5."
                            }
                        },
                        ["required"] = new JsonArray("metric")
                    },
                    ["seeds"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["maximum"] = 1000, ["description"] = "Seeds per point, 1 to k (default 1)." },
                    ["params"] = ParamsSchema(),
                    ["steps"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["maximum"] = limits.MaxRunSteps, ["description"] = "Steps per run (default: the file's settings, at most the cap)." },
                    ["dt"] = new JsonObject { ["type"] = "number", ["description"] = "Time step, positive (default: the file's settings)." },
                    ["metrics"] = new JsonObject
                    {
                        ["type"] = "array", ["items"] = new JsonObject { ["type"] = "string" },
                        ["description"] = "The metrics whose last values to report (default: every metric)."
                    }
                }, "code", "axes")));
            tools.Add(Declare("get_sweep",
                "A sweep's result again (the same fields as sweep), for a sweep_id from sweep. Waits up to a minute for a sweep still going.",
                Schema(new JsonObject { ["sweep_id"] = sweepId.DeepClone() }, "sweep_id")));
            tools.Add(Declare("cancel_sweep",
                "Stops a sweep you started in this turn: no more of its runs start and the ones going are cancelled; the points so far " +
                "are kept and returned. Use it when its first points show the range is wrong, or it takes too long.",
                Schema(new JsonObject { ["sweep_id"] = sweepId.DeepClone() }, "sweep_id")));
        }
        if (can.CanReadData)
        {
            tools.Add(Declare("get_data_file",
                "The start of one of the simulation's data files (listed with the editor's code), as text: name, size, sha256, " +
                "text (absent for a binary file) and whether it was cut off. The code reads the file with cx.data(name). " +
                "You can't add or change files: the person does that in the Files tab.",
                Schema(new JsonObject
                {
                    ["name"] = new JsonObject { ["type"] = "string", ["description"] = "The file's name, as listed." },
                    ["max_bytes"] = new JsonObject
                    {
                        ["type"] = "integer", ["minimum"] = 1, ["maximum"] = MaxDataCharacters,
                        ["description"] = $"How much of the file to read (default and at most {MaxDataCharacters} bytes)."
                    }
                }, "name")));
        }
        tools.Add(Declare(ProposeCode,
            "Hands the final code to the person, who can apply it to the editor, run it and save it. Ends your turn. Call it " +
            "once, with the whole sim.py" + (can.CanCheck ? " after it passed check_simulation" : string.Empty) + (can.CanRun ? " and a run" : string.Empty) + ".",
            Schema(new JsonObject
            {
                ["code"] = Code("The whole final sim.py."),
                ["explanation"] = new JsonObject
                {
                    ["type"] = "string",
                    ["description"] = "Two to five sentences for the person: what the model does, what you checked and what the run showed, what is uncertain."
                }
            }, "code", "explanation")));
        return tools;
    }

    private static string Description(AgentContent content, string name) => (string)content.Tool(name)!["description"]!;

    private static AIFunctionDeclaration Declare(string name, string description, JsonObject schema) =>
        AIFunctionFactory.CreateDeclaration(name, description, JsonSerializer.SerializeToElement(schema));

    private static JsonObject Schema(JsonObject properties, params string[] required)
    {
        var schema = new JsonObject { ["type"] = "object", ["properties"] = properties };
        if (required.Length > 0)
            schema["required"] = new JsonArray(required.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray());
        return schema;
    }

    private static JsonObject Code(string description) => new()
    {
        ["type"] = "string",
        ["description"] = description + " Python using the chaox API, at most 256 KB."
    };

    private static JsonObject ParamsSchema() => new()
    {
        ["type"] = "object",
        ["description"] = "Parameter values by name, e.g. {\"n\": 500, \"rate\": 0.2}. Unset parameters take their defaults."
    };

    private static JsonObject ChangesSchema() => new()
    {
        ["type"] = "array",
        ["description"] = "New values while it runs, e.g. [{\"step\": 120, \"params\": {\"rate\": 0.05}}]: from step 120 on rate is " +
                          "0.05. Only parameters declared with live=True can change.",
        ["items"] = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["step"] = new JsonObject { ["type"] = "integer", ["minimum"] = 1, ["description"] = "The first step with the new values." },
                ["params"] = new JsonObject { ["type"] = "object", ["description"] = "New values by name." }
            },
            ["required"] = new JsonArray("step", "params")
        }
    };

    // -----------------------------------------------------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// The steps a run of <paramref name="code"/> takes without <c>steps</c>: the settings its check reported, else the
    /// literal in its module-level <c>cx.settings(steps=...)</c>, else the runtime's default.
    /// </summary>
    public int FileSteps(string code) =>
        _checkedSteps.TryGetValue(Hash(code), out var steps) ? steps : StaticSteps(code) ?? DefaultSteps;

    /// <summary>The <c>steps=</c> literal of a module-level <c>settings(...)</c> call (C1 requires literals there).</summary>
    public static int? StaticSteps(string code)
    {
        foreach (Match call in SettingsCall().Matches(code))
        {
            if (StepsArgument().Match(call.Groups[1].Value) is { Success: true } steps &&
                int.TryParse(steps.Groups[1].Value.Replace("_", string.Empty, StringComparison.Ordinal), NumberStyles.None,
                    CultureInfo.InvariantCulture, out var n) && n > 0)
                return n;
        }
        return null;
    }

    [GeneratedRegex(@"^(?:[A-Za-z_]\w*\.)?settings[ \t]*\(([^)]*)\)", RegexOptions.Multiline)]
    private static partial Regex SettingsCall();

    [GeneratedRegex(@"\bsteps\s*=\s*([0-9][0-9_]*)\b")]
    private static partial Regex StepsArgument();

    private static string Hash(string code) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(code)));

    private static JsonObject Pick(JsonObject args, params string[] names)
    {
        var picked = new JsonObject();
        foreach (var name in names)
        {
            if (args[name] is { } value)
                picked[name] = value.DeepClone();
        }
        return picked;
    }

    private static JsonElement Element(JsonNode node) => JsonSerializer.SerializeToElement(node);

    private static string? Str(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static int? Int(JsonObject args, string name) => IntOf(args[name]);

    /// <summary>A JSON number, whatever CLR type the node holds (a node made from a <c>long</c> won't read as a double).</summary>
    private static double? Num(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number &&
        double.TryParse(v.ToJsonString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d)
            ? d
            : null;

    private static int? IntOf(JsonNode? node) => Num(node) is { } d ? (int)Math.Clamp(Math.Truncate(d), int.MinValue, int.MaxValue) : null;

    /// <summary>Integers as they are, other numbers to three significant digits.</summary>
    public static string Format(double value)
    {
        if (Math.Abs(value) < 1e9 && value == Math.Round(value))
            return ((long)value).ToString(CultureInfo.InvariantCulture);
        return value.ToString("G3", CultureInfo.InvariantCulture).Replace("E+0", "e", StringComparison.Ordinal)
            .Replace("E-0", "e-", StringComparison.Ordinal).Replace("E+", "e", StringComparison.Ordinal).Replace("E-", "e-", StringComparison.Ordinal);
    }

    private static string Plural(int count, string one, string? many = null) =>
        $"{count.ToString("N0", CultureInfo.InvariantCulture)} {(count == 1 ? one : many ?? one + "s")}";

    private static string Short(string id) => id.Length > 8 ? id[..8] : id;

    private static string Clip(string text, int length) => text.Length <= length ? text : text[..length] + "…";
}
