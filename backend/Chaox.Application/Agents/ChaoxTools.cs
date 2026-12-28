using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Queries;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Simulations.Thumbnails;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Tools;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Agents;

/// <summary>
/// The agent tools (docs/CONTRACTS.md C12) over the app's own commands and queries, so an agent gets exactly what a
/// person in the web app would: the same access checks (membership, role, public content), entitlements, limits, usage
/// reservations and run retention. <c>/mcp</c> serves them to MCP clients; the in-app agent calls
/// <see cref="CallAsync"/> in process with its own <see cref="ToolCaller"/>.
/// </summary>
/// <remarks>
/// Every call returns a <see cref="ToolResult"/>; nothing throws to the caller except cancellation. Arguments are
/// checked against the tool's <c>inputSchema</c> first, then the caller's scope. Runs are started with the caller's
/// <see cref="ToolCaller.Origin"/>; code without a <c>simulation_id</c> is a scratch run in the workspace (C13).
/// </remarks>
public sealed partial class ChaoxTools(
    AgentContent content,
    ISender sender,
    IAccessControlService access,
    IWorkspaceRepository workspaces,
    ISimulationRepository simulations,
    IRunRepository runs,
    RunWaiter waiter,
    RunResults results,
    RunDataExports data,
    AppInstance app,
    AccountLinks links,
    IOptions<CloudRunnerServiceOptions> cloudRunner,
    ILogger<ChaoxTools> logger,
    ISweepRepository sweeps,
    DataFiles.DataFileObjects dataObjects,
    ISignedLinks signedLinks)
{
    /// <summary>The longest a hosted call waits for a run (C12: <c>wait_seconds</c> is capped at 25 s).</summary>
    public const int MaxWaitSeconds = 25;

    /// <summary>
    /// The tools that cost the server most (they run code, or read a whole recording); <c>/mcp</c> limits them per
    /// person (30 a minute).
    /// </summary>
    public static readonly IReadOnlySet<string> RunningTools =
        new HashSet<string>(StringComparer.Ordinal)
        {
            "check_simulation", "run_simulation", "save_simulation", "get_run_data", "compare_runs", "inspect_metric", "sweep", "put_data_file"
        };

    /// <summary>A simulation's description, as the web app stores it.</summary>
    public const int MaxDescriptionLength = Simulation.MaxDescriptionLength;

    /// <summary>The scope each tool needs (C13).</summary>
    public static string ScopeOf(string tool) => tool switch
    {
        "check_simulation" or "run_simulation" or "sweep" or "cancel_sweep" => AgentScopes.Run,
        "save_simulation" or "put_data_file" or "delete_data_file" => AgentScopes.Write,
        "get_guide" or "search_examples" or "get_run" or "get_run_data" or "compare_runs" or "inspect_metric"
            or "list_simulations" or "get_simulation" or "get_sweep" or "get_data_file" => AgentScopes.Read,
        _ => throw ToolErrorException.InvalidInput($"There is no permission defined for {tool}.")
    };

    public async Task<ToolResult> CallAsync(string name, JsonObject? arguments, ToolCaller caller, CancellationToken cancellationToken)
    {
        try
        {
            var schema = content.InputSchema(name) ?? throw ToolErrorException.InvalidInput($"There is no tool called {name}.");
            // Code over the limit is refused before the arguments are copied.
            if (arguments?["code"] is JsonValue code && code.TryGetValue<string>(out var text))
                Code(new JsonObject { ["code"] = text });
            // Through JSON, so every value is a plain JSON value whatever built the arguments.
            var input = JsonSerializer.SerializeToElement(arguments ?? []);
            if (ToolSchema.FindError(input, schema) is { } error)
                throw ToolErrorException.InvalidInput(error);
            var args = JsonObject.Create(input)!;

            var scope = ScopeOf(name);
            if (!caller.Scopes.Contains(scope))
                throw ToolErrorException.Forbidden($"This API key doesn't have the '{scope}' scope that {name} needs.");

            return name switch
            {
                "get_guide" => GetGuide(args),
                "search_examples" => SearchExamples(args),
                "check_simulation" => await CheckAsync(args, caller, cancellationToken),
                "run_simulation" => await RunAsync(args, caller, cancellationToken),
                "get_run" => await GetRunAsync(args, caller, cancellationToken),
                "get_run_data" => await GetRunDataAsync(args, caller, cancellationToken),
                "inspect_metric" => await InspectMetricAsync(args, caller, cancellationToken),
                "compare_runs" => await CompareRunsAsync(args, caller, cancellationToken),
                "save_simulation" => await SaveAsync(args, caller, cancellationToken),
                "list_simulations" => await ListAsync(args, caller, cancellationToken),
                "get_simulation" => await GetSimulationAsync(args, caller, cancellationToken),
                "sweep" => await SweepAsync(args, caller, cancellationToken),
                "get_sweep" => await GetSweepAsync(args, caller, cancellationToken),
                "cancel_sweep" => await CancelSweepAsync(args, caller, cancellationToken),
                "put_data_file" => await PutDataFileAsync(args, caller, cancellationToken),
                "get_data_file" => await GetDataFileAsync(args, caller, cancellationToken),
                "delete_data_file" => await DeleteDataFileAsync(args, caller, cancellationToken),
                _ => throw ToolErrorException.InvalidInput($"There is no tool called {name}.")
            };
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            var error = ToolErrors.From(ex, links);
            if (ex is not (ToolErrorException or FluentValidation.ValidationException or ProblemException))
                logger.LogError(ex, "Tool {Tool} failed for user {UserId}", name, caller.UserId);
            else
                logger.LogInformation("Tool {Tool} for user {UserId}: {Code} ({Message})", name, caller.UserId, error.Code, error.Message);
            return ToolResult.Error(error);
        }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // get_guide, search_examples: the embedded runtime content
    // ---------------------------------------------------------------------------------------------------------------

    private ToolResult GetGuide(JsonObject args)
    {
        var topic = Str(args, "topic") ?? AgentContent.OverviewTopic;
        var text = content.Topic(topic) ?? throw new ToolErrorException(ToolErrorCodes.Unavailable, "The guide could not be read.");
        var result = new JsonObject { ["topic"] = topic, ["text"] = text, ["chaox"] = content.RuntimeVersion };
        return new ToolResult(result, text);
    }

    private ToolResult SearchExamples(JsonObject args)
    {
        var limit = Int(args, "limit") ?? 5;
        var words = (Str(args, "query") ?? string.Empty)
            .ToLowerInvariant()
            .Split([' ', ',', '\t', '\n'], StringSplitOptions.RemoveEmptyEntries)
            .Distinct()
            .ToList();
        var ranked = content.Examples
            .Select(e => (Example: e, Score: Score(e, words)))
            .Where(x => words.Count == 0 || x.Score > 0)
            .OrderByDescending(x => x.Score)
            .ThenBy(x => x.Example.Id, StringComparer.Ordinal)
            .Take(limit)
            .Select(x => x.Example)
            .ToList();

        var list = new JsonArray(ranked.Select(e => (JsonNode?)new JsonObject
        {
            ["id"] = e.Id,
            ["title"] = e.Title,
            ["description"] = e.Description,
            ["packages"] = new JsonArray(e.Packages.Select(p => (JsonNode?)JsonValue.Create(p)).ToArray()),
            ["code"] = e.Code,
            ["data_files"] = new JsonArray(e.DataFiles.Select(f => (JsonNode?)ExampleDataFile(f)).ToArray())
        }).ToArray());
        var text = ranked.Count == 0
            ? "No example matches; try fewer or other words, or no query to list them."
            : string.Join("\n\n", ranked.Select(ExampleText));
        return new ToolResult(new JsonObject { ["examples"] = list }, text);
    }

    /// <summary>An example for the text content: its title, description, data files (their text too) and code.</summary>
    private static string ExampleText(Example example)
    {
        var text = new StringBuilder($"## {example.Title} (id {example.Id}; ");
        text.Append(example.Packages.Count == 0 ? "no extra packages" : string.Join(", ", example.Packages)).Append(")\n\n");
        if (example.Description.Length > 0)
            text.Append(example.Description).Append("\n\n");
        if (example.DataFiles.Count > 0)
        {
            text.Append($"It reads data files ({string.Join(", ", example.DataFiles.Select(f => f.Name))}): save it, then put_data_file each one before you run it.");
            foreach (var file in example.DataFiles.Select(ExampleDataFile))
            {
                text.Append($"\n\n{(string?)file["name"]} ({file["size"]} bytes)");
                text.Append((string?)file["text"] is { } content
                    ? ":\n" + ToolText.Fenced(content, "text")
                    : file.ContainsKey("base64")
                        ? ", binary: its content is in the structured result, as base64."
                        : $", larger than {MaxExampleDataBytes} bytes, so its content doesn't come with the example.");
            }
            text.Append("\n\n");
        }
        return text.Append(ToolText.Fenced(example.Code, "python")).ToString();
    }

    /// <summary>An example's data file at most this large comes with its content.</summary>
    public const int MaxExampleDataBytes = 256 * 1024;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// <summary>
    /// <c>{name, size}</c> with the content as <c>text</c> (UTF-8 without NUL bytes) or <c>base64</c>, when it is at most
    /// <see cref="MaxExampleDataBytes"/>: what <c>put_data_file</c> takes.
    /// </summary>
    public static JsonObject ExampleDataFile(ExampleDataFile file)
    {
        var entry = new JsonObject { ["name"] = file.Name, ["size"] = file.Content.Length };
        if (file.Content.Length > MaxExampleDataBytes)
            return entry;
        string? text;
        try
        {
            text = StrictUtf8.GetString(file.Content);
        }
        catch (DecoderFallbackException)
        {
            text = null;
        }
        if (text is not null && !text.Contains('\0'))
            entry["text"] = text;
        else
            entry["base64"] = Convert.ToBase64String(file.Content);
        return entry;
    }

    /// <summary>Title words count most, then the description, then the code.</summary>
    private static int Score(Example example, IReadOnlyList<string> words)
    {
        var title = (example.Id + " " + example.Title).ToLowerInvariant();
        var description = example.Description.ToLowerInvariant();
        var code = example.Code.ToLowerInvariant();
        var score = 0;
        foreach (var word in words)
        {
            var hit = title.Contains(word) ? 10 : description.Contains(word) ? 4 : code.Contains(word) ? 1 : 0;
            if (hit == 0)
                return 0; // every word must appear somewhere
            score += hit;
        }
        return score;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // check_simulation, run_simulation, get_run, get_run_data, compare_runs
    // ---------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// <c>check_simulation</c>: the code alone in the caller's workspace, or with <c>simulation_id</c> (and
    /// <c>version</c>) in that simulation's context, with its version's data files (C16), as its runs get them.
    /// </summary>
    private async Task<ToolResult> CheckAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var code = Code(args)!;
        var version = Int(args, "version");
        CheckResult check;
        if (Str(args, "simulation_id") is { } simulationText)
        {
            var simulation = await EditableSimulationAsync(simulationText, caller, cancellationToken);
            check = await sender.Send(
                new CheckSimulationCommand(caller.UserId, simulation.Id, code, Element(args["params"]), Version: version), cancellationToken);
        }
        else
        {
            if (version is not null)
                throw ToolErrorException.InvalidInput("version needs a simulation_id.");
            var workspace = await WorkspaceAsync(caller, null, cancellationToken);
            check = await sender.Send(new CheckSourceCommand(caller.UserId, workspace.Slug, code, Element(args["params"])), cancellationToken);
        }
        var result = CompleteCheck(check.Json);
        return new ToolResult(result, CheckText(result));
    }

    private async Task<ToolResult> RunAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var code = Code(args);
        var simulationText = Str(args, "simulation_id");
        if (code is null && simulationText is null)
            throw ToolErrorException.InvalidInput("Give code (a draft to run), simulation_id (a saved simulation) or both.");
        var kind = Str(args, "kind") == "batch" ? RunKind.Batch : RunKind.Quick;
        var version = Int(args, "version");
        if (version is not null && simulationText is null)
            throw ToolErrorException.InvalidInput("version needs a simulation_id.");

        CreateRunCommand command;
        Simulation? simulation = null;
        if (simulationText is not null)
        {
            simulation = await EditableSimulationAsync(simulationText, caller, cancellationToken);
            if (Str(args, "workspace") is { } slug && !await IsWorkspaceAsync(simulation.WorkspaceId, slug, cancellationToken))
                throw ToolErrorException.InvalidInput($"Simulation {simulationText} isn't in workspace {slug}; leave workspace out.");
            command = new CreateRunCommand(caller.UserId, simulation.Id, kind, caller.Origin, code, Element(args["params"]),
                Long(args, "seed"), Int(args, "steps"), Double(args, "dt"), Version: version, Changes: Element(args["changes"]),
                LlmTokenLimit: caller.RunLlmTokens);
        }
        else
        {
            var workspace = await WorkspaceAsync(caller, Str(args, "workspace"), cancellationToken);
            command = new CreateRunCommand(caller.UserId, null, kind, caller.Origin, code, Element(args["params"]),
                Long(args, "seed"), Int(args, "steps"), Double(args, "dt"), WorkspaceSlug: workspace.Slug, Changes: Element(args["changes"]),
                LlmTokenLimit: caller.RunLlmTokens);
        }

        // Once asked for, the run is created whatever happens to the caller meanwhile, and the caller hears of it before
        // anything else, so one that went away during the creation can still stop the run it caused.
        cancellationToken.ThrowIfCancellationRequested();
        var run = await sender.Send(command, CancellationToken.None);
        caller.RunStarted?.Invoke(run.Id);
        cancellationToken.ThrowIfCancellationRequested();
        await WaitAsync(run, Wait(args, defaultSeconds: MaxWaitSeconds), cancellationToken);
        var result = DataFileHint(await results.BuildAsync(run, simulation, cancellationToken), caller);
        return new ToolResult(result, RunResults.Text(result));
    }

    private async Task<ToolResult> GetRunAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var (run, simulation) = await ReadableRunAsync(Str(args, "run_id")!, caller, cancellationToken);
        await WaitAsync(run, Wait(args, defaultSeconds: 0), cancellationToken);
        var result = DataFileHint(await results.BuildAsync(run, simulation, cancellationToken), caller);
        return new ToolResult(result, RunResults.Text(result));
    }

    /// <summary>
    /// A run that failed on a data file it doesn't have (C16: <c>error.data_file</c>): its error says how an agent gives
    /// it one, since code alone runs without data files. Not for the in-app agent, which has no <c>save_simulation</c> or
    /// <c>put_data_file</c> (the person adds files in the Files tab).
    /// </summary>
    private static JsonObject DataFileHint(JsonObject result, ToolCaller caller)
    {
        if (caller.Origin == RunOrigin.Ai || result["error"] is not JsonObject error || (string?)error["data_file"] is not { } name)
            return result;
        var hint = (string?)result["simulation_id"] is { } simulation
            ? $"Add it to simulation {simulation} with put_data_file, then run it again."
            : $"Code alone runs without data files: save it with save_simulation, put_data_file '{name}' (and any other file it reads), then run it with simulation_id.";
        error["message"] = $"{(string?)error["message"]}. {hint}";
        return result;
    }

    private async Task<ToolResult> InspectMetricAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var (run, _) = await ReadableRunAsync(Str(args, "run_id")!, caller, cancellationToken);
        var from = Int(args, "from_step") ?? 0;
        var to = Int(args, "to_step") ?? run.StepsCompleted;
        var threshold = Double(args, "threshold");
        if (threshold is { } limit && !double.IsFinite(limit))
            throw ToolErrorException.InvalidInput("threshold must be finite.");
        var relation = Str(args, "relation") ?? (threshold.HasValue ? "at_least" : null);
        if (from > to || to > run.StepsCompleted)
            throw ToolErrorException.InvalidInput($"Expected 0 <= from_step <= to_step <= {run.StepsCompleted} steps completed.");
        if (relation is not null && threshold is null)
            throw ToolErrorException.InvalidInput("relation requires threshold.");
        var answer = await data.InspectAsync(run, await results.UrlAsync(run, cancellationToken),
            Str(args, "metric")!, from, to, threshold, relation, Int(args, "max_points") ?? 10, cancellationToken);
        return new ToolResult(answer, answer.ToJsonString());
    }

    private async Task<ToolResult> GetRunDataAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var (run, _) = await ReadableRunAsync(Str(args, "run_id")!, caller, cancellationToken);
        var names = args["names"] is JsonArray list ? list.Select(n => (string)n!).ToHashSet(StringComparer.Ordinal) : null;
        var request = new RunDataRequest(
            Str(args, "what") == "logs",
            names,
            Int(args, "every") ?? 1,
            Str(args, "format") == "json",
            Int(args, "max_rows") ?? 10_000);
        var result = await data.GetAsync(run, request, cancellationToken);
        var text = $"{result["rows"]} {(request.Logs ? "log entries" : "metric rows")} as {result["format"]}" +
                   (result["truncated"] is JsonValue truncated && truncated.GetValue<bool>() ? " (truncated at max_rows)" : string.Empty) +
                   (result.ContainsKey("download_url") ? ", too large to send inline: download it from download_url (valid 15 minutes)." : ":");
        // The data itself as well, as it is (CSV text, or the JSON rows), within the inline cap.
        if (result["data"] is { } inline)
            text += "\n" + (inline is JsonValue csv && csv.TryGetValue<string>(out var rows) ? rows : inline.ToJsonString());
        return new ToolResult(result, text);
    }

    /// <summary>
    /// <c>compare_runs</c>: each run's <c>RunResult</c> (what its recording says is cached for ended runs, as for
    /// <c>get_run</c>), side by side. Every run must be readable by the caller; one that isn't is <c>not-found</c>.
    /// </summary>
    private async Task<ToolResult> CompareRunsAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var ids = args["run_ids"]!.AsArray().Select(n => (string)n!).ToList();
        if (RunComparison.Duplicate(ids) is { } again)
            throw ToolErrorException.InvalidInput($"run_ids lists {again} twice; give each run once.");
        var found = new List<(Run Run, Simulation? Simulation)>();
        foreach (var id in ids)
            found.Add(await ReadableRunAsync(id, caller, cancellationToken));
        var built = new List<JsonObject>();
        foreach (var (run, simulation) in found)
            built.Add(await results.BuildAsync(run, simulation, cancellationToken));
        var names = args["metrics"] is JsonArray list ? list.Select(n => (string)n!).ToList() : null;
        var (result, text) = RunComparison.Compare(built, names, Int(args, "points") ?? RunComparison.DefaultPoints);
        return new ToolResult(result, text);
    }

    private async Task WaitAsync(Run run, TimeSpan wait, CancellationToken cancellationToken)
    {
        if (wait > TimeSpan.Zero && !run.Status.IsTerminal())
            await waiter.WaitForEndAsync(run, wait, cancellationToken);
    }

    private static TimeSpan Wait(JsonObject args, int defaultSeconds) =>
        TimeSpan.FromSeconds(Math.Clamp(Double(args, "wait_seconds") ?? defaultSeconds, 0, MaxWaitSeconds));

    // ---------------------------------------------------------------------------------------------------------------
    // save_simulation, list_simulations, get_simulation
    // ---------------------------------------------------------------------------------------------------------------

    private async Task<ToolResult> SaveAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var code = Code(args)!;
        if (string.IsNullOrWhiteSpace(code))
            throw ToolErrorException.InvalidInput("code can't be empty.");
        var name = Str(args, "name")!.Trim();
        var description = Str(args, "description");
        var readme = Str(args, "readme");
        if (description is { Length: > MaxDescriptionLength })
            throw ToolErrorException.InvalidInput($"description may be at most {MaxDescriptionLength} characters here.");
        if (name.Length == 0)
            throw ToolErrorException.InvalidInput("name can't be empty.");
        var newVersion = Bool(args, "new_version") == true;
        var notes = Str(args, "notes");
        if (notes is not null && (!newVersion || Str(args, "simulation_id") is null))
            throw ToolErrorException.InvalidInput(
                "notes go with simulation_id and new_version: they describe the version new_version locks. Leave notes out to save without a new version.");
        if (!SimulationVersion.NotesFit(notes))
            throw ToolErrorException.InvalidInput($"notes may be at most {SimulationVersion.MaxNotesLength} characters.");

        Guid id;
        string? editorSlug = null;
        if (Str(args, "simulation_id") is { } simulationText)
        {
            var simulation = await EditableSimulationAsync(simulationText, caller, cancellationToken);
            if (Str(args, "workspace") is { } named && !await IsWorkspaceAsync(simulation.WorkspaceId, named, cancellationToken))
                throw ToolErrorException.InvalidInput($"Simulation {simulationText} isn't in workspace {named}; leave workspace out.");
            var slug = await SlugAsync(simulation.WorkspaceId, cancellationToken)
                       ?? throw ToolErrorException.NotFound($"No simulation with id {simulationText}.");
            // With the simulation's data files, so code that reads them when it loads passes.
            var draft = simulation.GetCurrentVersion();
            await simulations.LoadCodeAsync(draft, cancellationToken);
            var revision = DraftRevision.Of(draft);
            var files = DraftRevision.FilesOf(draft);
            editorSlug = slug;
            id = simulation.Id;
            // Developer saves can checkpoint private drafts only.
            if (newVersion && simulation.IsPublic)
                throw ToolErrorException.Forbidden(
                    "This simulation is public, so publishing stays in the web app. " +
                    "Save without new_version to edit the draft.");
            var details = new SimulationSaveDetails(name, description, readme, newVersion, notes,
                simulation.Name, simulation.Description, simulation.Readme, simulation.IsPublic);
            var check = await StaticCheckAsync(code, slug, caller, cancellationToken, simulation.Id);
            await sender.Send(new UpdateSimulationCurrentVersionCommand(id, caller.UserId, code, check?.Schema, check?.Runtime,
                ExpectedRevision: revision, ExpectedFiles: files, Details: details), cancellationToken);
        }
        else
        {
            var workspace = await WorkspaceAsync(caller, Str(args, "workspace"), cancellationToken);
            var check = await StaticCheckAsync(code, workspace.Slug, caller, cancellationToken);
            // New simulations are private: publishing is a person's decision, in the web app.
            id = await sender.Send(new CreateSimulationCommand(caller.UserId, workspace.Slug, name, description, code, null, IsPublic: false,
                check?.Schema, check?.Runtime, Readme: readme), cancellationToken);
        }

        var saved = await simulations.GetByIdAsync(id, cancellationToken) ?? throw ToolErrorException.NotFound("The simulation was deleted meanwhile.");
        var current = saved.GetCurrentVersion();
        await simulations.LoadCodeAsync(current, cancellationToken);
        var versionNumber = current.VersionNumber;
        var result = new JsonObject
        {
            ["simulation_id"] = id.ToString("D"),
            ["version"] = versionNumber,
            ["url"] = VersionUrl(saved, current, editorSlug),
            ["params_schema"] = Schema(current.ParamsSchemaJson)
        };
        var visibility = ContentAccess.HasPublicVersion(saved) ? " The name, description and readme are public." : "";
        var guidance = caller.Scopes.Contains(AgentScopes.Run)
            ? "Run it with run_simulation and simulation_id."
            : "Saved without a server check. Checking and running require the 'run' scope.";
        return new ToolResult(result,
            $"Saved simulation {id:D} (version {versionNumber}, workspace draft).{visibility} {guidance}");
    }

    /// <summary>
    /// Checks code before it is saved, on the server, so a simulation that doesn't load isn't saved and a saved one has
    /// its parameter schema. Code that fails to load or declares invalid parameters is refused (<c>invalid-input</c>);
    /// errors while it runs (setup, a step) aren't, since a draft may be saved. Nor is an error that only a missing data
    /// file caused (C16: the problem names it in <c>data_file</c>): code that reads a file when it loads is saved before
    /// the file is put. An existing simulation is checked with its data files (<paramref name="simulationId"/>). Without
    /// server checks (no run permission, none configured, busy, or their time used up) it is saved unchecked, without a schema.
    /// </summary>
    private async Task<(JsonElement? Schema, string? Runtime)?> StaticCheckAsync(
        string code, string workspaceSlug, ToolCaller caller, CancellationToken cancellationToken, Guid? simulationId = null)
    {
        // Loading a model to inspect its schema executes user code on the runner.
        if (!caller.Scopes.Contains(AgentScopes.Run) || !cloudRunner.Value.CanSubmit)
            return null;
        CheckResult check;
        try
        {
            check = simulationId is { } id
                ? await sender.Send(new CheckSimulationCommand(caller.UserId, id, code), cancellationToken)
                : await sender.Send(new CheckSourceCommand(caller.UserId, workspaceSlug, code), cancellationToken);
        }
        catch (ProblemException ex) when (ex is TemporarilyUnavailableException or CheckTimeUsedException)
        {
            logger.LogInformation("Saving without a check ({Code})", ex.Code);
            return null;
        }

        var json = check.Json;
        if (json.TryGetProperty("problems", out var problems) && problems.ValueKind == JsonValueKind.Array)
        {
            var blocking = problems.EnumerateArray()
                .Where(p => Prop(p, "severity") == "error" && Prop(p, "phase") is "load" or "params" && !p.TryGetProperty("data_file", out _))
                .Select(p => (p.TryGetProperty("line", out var l) && l.ValueKind == JsonValueKind.Number ? $"line {l}: " : string.Empty) + Prop(p, "message"))
                .ToList();
            if (blocking.Count > 0)
                throw ToolErrorException.InvalidInput($"The code has errors: {string.Join("; ", blocking)}.",
                    JsonNode.Parse(problems.GetRawText()));
        }
        var schema = json.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Array ? p.Clone() : (JsonElement?)null;
        return (schema is { } s && ParamsSchema.Normalize(s, out _) is not null ? s : null, RunJson.IsRuntimeVersion(check.RuntimeVersion) ? check.RuntimeVersion : null);
    }

    /// <summary>
    /// <c>list_simulations</c>: a workspace's simulations or the gallery, filtered as the gallery's route filters
    /// (<c>packages</c>, <c>has_data_files</c>: by the version lists show), each with its thumbnail's absolute URL.
    /// </summary>
    private async Task<ToolResult> ListAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var limit = Int(args, "limit") ?? 20;
        var query = Str(args, "query");
        // The input schema allows only the supported names.
        var packages = args["packages"] is JsonArray names ? names.Select(n => (string)n!).Distinct(StringComparer.Ordinal).ToList() : [];
        var filter = new GalleryFilter(packages, Bool(args, "has_data_files"));
        IReadOnlyList<SimulationSearchItem> found;
        if (Str(args, "scope") == "public")
        {
            found = await simulations.SearchAsync(null, caller.UserId, query, limit, filter, cancellationToken);
        }
        else
        {
            var workspace = await WorkspaceAsync(caller, Str(args, "workspace"), cancellationToken);
            found = await simulations.SearchAsync(workspace.Id, caller.UserId, query, limit, filter, cancellationToken);
        }

        var slugs = await SlugsAsync(found.Select(f => f.WorkspaceId), cancellationToken);
        var list = new JsonArray(found.Select(s => (JsonNode?)new JsonObject
        {
            ["id"] = s.Id.ToString("D"),
            ["name"] = s.Name,
            ["description"] = s.Description,
            ["public"] = s.IsPublic,
            ["workspace"] = slugs.GetValueOrDefault(s.WorkspaceId),
            ["updated_at"] = Timestamp(s.UpdatedAtUtc),
            ["url"] = SimulationUrl(s.Id),
            ["thumbnail_url"] = s.ThumbnailSha256 is { } sha256
                ? app.PublicUrl + ThumbnailUrls.Path(s.Id, sha256)
                : null
        }).ToArray());
        var text = found.Count == 0
            ? "No simulations found."
            : string.Join("\n", found.Select(s => $"{s.Id:D}: {s.Name}{(s.IsPublic ? " (public)" : string.Empty)}"));
        return new ToolResult(new JsonObject { ["simulations"] = list }, text);
    }

    private async Task<ToolResult> GetSimulationAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var simulation = await ReadableSimulationAsync(Str(args, "simulation_id")!, caller, cancellationToken);
        var versions = await ReadableVersionsAsync(simulation, caller, cancellationToken);
        var version = ReadVersion(versions, Int(args, "version"));
        await simulations.LoadCodeAsync(version, cancellationToken);
        var slugs = await SlugsAsync([simulation.WorkspaceId], cancellationToken);
        string? editorSlug = null;
        if (!version.IsLocked && simulation.Versions.Any(v => v.IsLocked) &&
            await access.GetSimulationAccessAsync(caller.UserId, simulation, cancellationToken) is { } membership &&
            membership.Role.Allows(WorkspacePermission.EditContent))
            editorSlug = membership.Workspace.Slug;

        var result = new JsonObject
        {
            ["id"] = simulation.Id.ToString("D"),
            ["name"] = simulation.Name,
            ["description"] = simulation.Description,
            ["readme"] = simulation.Readme,
            ["code"] = version.SourceCode,
            ["version"] = version.VersionNumber,
            ["versions"] = new JsonArray(versions.OrderBy(v => v.VersionNumber).Select(v => (JsonNode?)new JsonObject
            {
                ["version"] = v.VersionNumber,
                ["locked"] = v.IsLocked,
                ["published"] = v.IsPublished,
                ["created_at"] = Timestamp(v.CreatedAtUtc),
                ["notes"] = v.Notes
            }).ToArray()),
            ["params_schema"] = Schema(version.ParamsSchemaJson),
            ["data_files"] = await DataFilesWithPreviewsAsync(simulation, version, cancellationToken),
            ["public"] = simulation.IsPublic,
            ["workspace"] = slugs.GetValueOrDefault(simulation.WorkspaceId),
            ["url"] = VersionUrl(simulation, version, editorSlug)
        };
        return new ToolResult(result, SimulationText(result, versions.Count, version));
    }

    /// <summary>A simulation for the text content: what it is, its data files, its README and its code.</summary>
    private static string SimulationText(JsonObject simulation, int versions, SimulationVersion version)
    {
        var text = new StringBuilder($"Simulation {simulation["id"]} \"{simulation["name"]}\", version {simulation["version"]} of {versions}");
        text.Append(!version.IsLocked ? " (workspace draft).\n" : !version.IsPublished ? " (private checkpoint).\n" : (bool?)simulation["public"] == true ? " (public).\n" : ".\n");
        if ((string?)simulation["description"] is { Length: > 0 } description)
            text.Append(description).Append('\n');
        text.Append(ToolText.DataFiles(simulation["data_files"]!.AsArray())).Append('\n');
        text.Append(ToolText.VersionNotes(simulation["versions"]!.AsArray()));
        if ((string?)simulation["readme"] is { Length: > 0 } readme)
            text.Append("README:\n").Append(ToolText.Fenced(readme, "markdown")).Append('\n');
        return text.Append(ToolText.Fenced((string?)simulation["code"] ?? string.Empty, "python")).ToString();
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Access: workspaces, and items by id
    // ---------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// The workspace a call acts in: the caller's. Naming another is refused.
    /// </summary>
    private async Task<Workspace> WorkspaceAsync(ToolCaller caller, string? slug, CancellationToken cancellationToken)
    {
        if (slug is not null && (await workspaces.GetBySlugAsync(slug, cancellationToken))?.Id != caller.WorkspaceId)
            throw await ElsewhereAsync(caller, cancellationToken);
        var membership = await access.GetMembershipAsync(caller.UserId, caller.WorkspaceId, cancellationToken)
                         ?? throw ToolErrorException.Forbidden("You are no longer a member of the workspace this API key is for.");
        access.EnsureUsable(membership.Workspace);
        return membership.Workspace;
    }

    /// <summary>
    /// Who reads an item in <paramref name="workspaceId"/>: the caller, or nobody in particular (anonymous: public
    /// content only) when they work in another workspace.
    /// </summary>
    private static Guid? ReaderFor(ToolCaller caller, Guid workspaceId) =>
        caller.WorkspaceId == workspaceId ? caller.UserId : null;

    /// <summary>Whether someone whom <see cref="ReaderFor"/> makes a visitor still sees the maker: blocks count for them too.</summary>
    private async Task<bool> SeesMakerAsync(ToolCaller caller, Simulation? simulation, CancellationToken cancellationToken) =>
        simulation is null || ReaderFor(caller, simulation.WorkspaceId) is not null ||
        await access.SeesMakerAsync(caller.UserId, simulation, cancellationToken);

    private async Task<Simulation> ReadableSimulationAsync(string idText, ToolCaller caller, CancellationToken cancellationToken)
    {
        var simulation = Guid.TryParse(idText, out var id) ? await simulations.GetByIdAsync(id, cancellationToken) : null;
        if (simulation is null || !await ContentAccess.CanReadAsync(access, ReaderFor(caller, simulation.WorkspaceId), simulation, cancellationToken) ||
            !await SeesMakerAsync(caller, simulation, cancellationToken))
            throw ToolErrorException.NotFound($"No simulation with id {idText}.");
        return simulation;
    }

    private async Task<List<SimulationVersion>> ReadableVersionsAsync(Simulation simulation, ToolCaller caller, CancellationToken cancellationToken)
    {
        var member = await ContentAccess.IsMemberAsync(access, ReaderFor(caller, simulation.WorkspaceId), simulation, cancellationToken);
        return simulation.Versions.Where(v => member || v.IsPublished).ToList();
    }

    private static SimulationVersion ReadVersion(List<SimulationVersion> versions, int? number) =>
        (number.HasValue ? versions.FirstOrDefault(v => v.VersionNumber == number) : versions.MaxBy(v => v.VersionNumber))
        ?? throw ToolErrorException.NotFound("No such simulation version.");

    /// <summary>A simulation the caller may run and change: readable, in the token's workspace (if any); the commands check the role.</summary>
    private async Task<Simulation> EditableSimulationAsync(string idText, ToolCaller caller, CancellationToken cancellationToken)
    {
        var simulation = await ReadableSimulationAsync(idText, caller, cancellationToken);
        if (ReaderFor(caller, simulation.WorkspaceId) is null)
            throw await ElsewhereAsync(caller, cancellationToken);
        return simulation;
    }

    private async Task<ToolErrorException> ElsewhereAsync(ToolCaller caller, CancellationToken cancellationToken) =>
        ToolErrorException.Forbidden($"This API key can only act in workspace {await SlugAsync(caller.WorkspaceId, cancellationToken)}.");

    private async Task<(Run Run, Simulation? Simulation)> ReadableRunAsync(string idText, ToolCaller caller, CancellationToken cancellationToken)
    {
        var run = Guid.TryParse(idText, out var id) ? await runs.GetByIdAsync(id, cancellationToken) : null;
        if (run is null)
            throw ToolErrorException.NotFound($"No run with id {idText}.");
        try
        {
            var readable = await RunAccess.RequireReadableAsync(
                runs, simulations, access, ReaderFor(caller, run.WorkspaceId), run.Id, cancellationToken);
            if (await SeesMakerAsync(caller, readable.Simulation, cancellationToken))
                return readable;
        }
        catch (RuleException refused) when (refused.Status == 404)
        {
            // Said below, as for a run that isn't there.
        }
        throw ToolErrorException.NotFound($"No run with id {idText}.");
    }

    private async Task<bool> IsWorkspaceAsync(Guid workspaceId, string slug, CancellationToken cancellationToken) =>
        (await workspaces.GetBySlugAsync(slug, cancellationToken))?.Id == workspaceId;

    private async Task<string?> SlugAsync(Guid workspaceId, CancellationToken cancellationToken) =>
        (await workspaces.GetByIdAsync(workspaceId, cancellationToken))?.Slug;

    private async Task<Dictionary<Guid, string>> SlugsAsync(IEnumerable<Guid> ids, CancellationToken cancellationToken)
    {
        var distinct = ids.Distinct().ToList();
        return distinct.Count == 0
            ? []
            : (await workspaces.GetByIdsAsync(distinct, cancellationToken)).Where(w => !w.IsDeleted).ToDictionary(w => w.Id, w => w.Slug);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Shapes
    // ---------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// A C5 result as the contract's <c>CheckResult</c> needs it: a check that ran past the server's limit (or a reply
    /// missing a part) gets empty <c>params</c> and <c>channels</c> and the runtime's default settings.
    /// </summary>
    private static JsonObject CompleteCheck(JsonElement json)
    {
        var result = JsonNode.Parse(json.GetRawText()) as JsonObject ?? new JsonObject();
        result["ok"] ??= false;
        result["problems"] ??= new JsonArray();
        result["params"] ??= new JsonArray();
        result["settings"] ??= new JsonObject { ["steps"] = 200, ["dt"] = 1.0 };
        result["channels"] ??= RunResults.EmptyChannels();
        return result;
    }

    private static string CheckText(JsonObject check)
    {
        var problems = check["problems"]!.AsArray();
        if (problems.Count == 0)
            return $"ok: no problems. Step time {check["step_seconds"]?.ToJsonString() ?? "unknown"} s.";
        var lines = problems.Take(10).Select(p =>
            $"{p?["severity"]}{(p?["line"] is JsonValue line ? $" line {line.ToJsonString()}" : string.Empty)}" +
            $"{(p?["phase"] is JsonValue phase ? $" ({phase})" : string.Empty)}: {p?["message"]}");
        return $"{((bool?)check["ok"] == true ? "ok" : "not ok")}: {problems.Count} problem(s).\n" + string.Join("\n", lines);
    }

    private JsonArray Schema(string? json) =>
        json is not null && JsonNode.Parse(json) is JsonArray schema ? schema : [];

    private string SimulationUrl(Guid id) => $"{app.PublicUrl}/simulations/{id:D}";

    private string? VersionUrl(Simulation simulation, SimulationVersion version, string? editorSlug) =>
        SimulationLinks.Version(app.PublicUrl, simulation, version, editorSlug);

    private static string Timestamp(DateTime utc) =>
        DateTime.SpecifyKind(utc, DateTimeKind.Utc).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>The <c>code</c> argument, refused when it is over 256 KB of UTF-8 (<c>too-large</c>).</summary>
    private static string? Code(JsonObject args)
    {
        var code = Str(args, "code");
        if (code is not null && !SimulationSourceLimits.IsWithinLimit(code))
            throw new ToolErrorException(ToolErrorCodes.TooLarge,
                $"code is {Encoding.UTF8.GetByteCount(code)} bytes; at most {SimulationSourceLimits.MaxSourceBytes}.");
        return code;
    }

    private static string? Prop(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static JsonElement? Element(JsonNode? node) => node is null ? null : JsonSerializer.SerializeToElement(node);

    private static string? Str(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static int? Int(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<double>(out var d) ? (int)d : null;

    private static long? Long(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<double>(out var d) ? (long)d : null;

    private static double? Double(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<double>(out var d) ? d : null;

    private static bool? Bool(JsonObject args, string name) => args[name] is JsonValue v && v.TryGetValue<bool>(out var b) ? b : null;
}
