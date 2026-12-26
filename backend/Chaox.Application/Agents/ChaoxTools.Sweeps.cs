using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Chaox.Application.Sweeps;
using Chaox.Domain.Sweeps;
using FluentValidation;
using FluentValidation.Results;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Agents;

/// <summary>
/// <c>sweep</c>, <c>get_sweep</c> and <c>cancel_sweep</c> (C15): sweeps through <see cref="CreateSweepCommand"/>, with the
/// same workspace rules as <c>run_simulation</c> (a scratch sweep of <c>code</c> in <c>workspace</c>, or a sweep of a
/// simulation the caller may run), cancelled through <see cref="CancelSweepCommand"/> as the web app's Cancel does, and
/// their result: the counts and, per point, the stats over its seeds.
/// </summary>
public sealed partial class ChaoxTools
{
    /// <summary>The most points a result lists; <c>results_url</c> has every run.</summary>
    public const int MaxSweepPoints = 200;

    /// <summary>How long <c>cancel_sweep</c> waits for the scheduler to record the runs it stopped.</summary>
    private static readonly TimeSpan CancelWait = TimeSpan.FromSeconds(5);

    /// <summary>The spec's arguments: C15's keys, with <c>sample_seed</c> for the API's <c>sampleSeed</c>.</summary>
    internal static readonly (string Argument, string Key)[] SpecArguments =
    [
        ("axes", "axes"), ("mode", "mode"), ("samples", "samples"), ("sample_seed", "sampleSeed"), ("goal", "goal"),
        ("seeds", "seeds"), ("params", "params"), ("steps", "steps"), ("dt", "dt"), ("kind", "kind"), ("metrics", "metrics")
    ];

    private async Task<ToolResult> SweepAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var code = Code(args);
        var simulationText = Str(args, "simulation_id");
        if (code is null && simulationText is null)
            throw ToolErrorException.InvalidInput("Give code (a draft to sweep), simulation_id (a saved simulation) or both.");
        var version = Int(args, "version");
        if (version is not null && simulationText is null)
            throw ToolErrorException.InvalidInput("version needs a simulation_id.");

        var spec = new JsonObject();
        foreach (var (argument, key) in SpecArguments)
            if (args[argument] is { } value)
                spec[key] = value.DeepClone();

        CreateSweepCommand command;
        if (simulationText is not null)
        {
            var simulation = await EditableSimulationAsync(simulationText, caller, cancellationToken);
            if (Str(args, "workspace") is { } slug && !await IsWorkspaceAsync(simulation.WorkspaceId, slug, cancellationToken))
                throw ToolErrorException.InvalidInput($"Simulation {simulationText} isn't in workspace {slug}; leave workspace out.");
            command = new CreateSweepCommand(caller.UserId, simulation.Id, spec, caller.Origin, code, Version: version);
        }
        else
        {
            var workspace = await WorkspaceAsync(caller, Str(args, "workspace"), cancellationToken);
            command = new CreateSweepCommand(caller.UserId, null, spec, caller.Origin, code, workspace.Slug);
        }

        cancellationToken.ThrowIfCancellationRequested();
        Sweep sweep;
        try
        {
            sweep = await sender.Send(command with { ExpectedRuns = caller.ApprovedSweepRuns }, CancellationToken.None);
        }
        catch (ValidationException invalid)
        {
            // The API names the spec's fields in camelCase; the tool's argument is sample_seed.
            throw new ValidationException(invalid.Errors.Select(e => new ValidationFailure(
                e.PropertyName.Replace("sampleSeed", "sample_seed", StringComparison.Ordinal),
                e.ErrorMessage.Replace("sampleSeed", "sample_seed", StringComparison.Ordinal))));
        }
        caller.SweepStarted?.Invoke(sweep.Id);
        cancellationToken.ThrowIfCancellationRequested();
        await WaitForSweepAsync(sweep, Wait(args, defaultSeconds: MaxWaitSeconds), cancellationToken);
        return await SweepResultAsync(sweep, cancellationToken);
    }

    private async Task<ToolResult> GetSweepAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var idText = Str(args, "sweep_id")!;
        var found = Guid.TryParse(idText, out var id) ? await sweeps.FindAsync(id, cancellationToken) : null;
        if (found is null)
            throw ToolErrorException.NotFound($"No sweep with id {idText}.");
        Sweep sweep;
        try
        {
            sweep = (await SweepAccess.RequireReadableAsync(sweeps, simulations, access, ReaderFor(caller, found.WorkspaceId), id, cancellationToken)).Sweep;
        }
        catch (RuleException refused) when (refused.Status == 404)
        {
            throw ToolErrorException.NotFound($"No sweep with id {idText}.");
        }
        await WaitForSweepAsync(sweep, Wait(args, defaultSeconds: 0), cancellationToken);
        return await SweepResultAsync(sweep, cancellationToken);
    }

    /// <summary>
    /// <c>cancel_sweep</c>: no more of the sweep's runs start and the ones going are cancelled. A sweep that has ended
    /// keeps its status (its runs still going are cancelled too), so cancelling again changes nothing. A sweep the caller
    /// can't read is not found; one in another workspace than the caller's token is for can't be changed (forbidden),
    /// nor can a Viewer or someone outside its workspace who reads it because it is public (forbidden). Once asked, the cancel goes through even if the caller goes away. The
    /// answer waits a moment (<see cref="CancelWait"/>) for the stopped runs to be recorded.
    /// </summary>
    private async Task<ToolResult> CancelSweepAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var idText = Str(args, "sweep_id")!;
        var found = Guid.TryParse(idText, out var id) ? await sweeps.FindAsync(id, cancellationToken) : null;
        if (found is null)
            throw ToolErrorException.NotFound($"No sweep with id {idText}.");
        var reader = ReaderFor(caller, found.WorkspaceId);
        try
        {
            await SweepAccess.RequireReadableAsync(sweeps, simulations, access, reader, id, cancellationToken);
        }
        catch (RuleException refused) when (refused.Status == 404)
        {
            throw ToolErrorException.NotFound($"No sweep with id {idText}.");
        }
        if (reader is null)
            throw await ElsewhereAsync(caller, cancellationToken);

        var wasGoing = !found.Status.IsTerminal();
        cancellationToken.ThrowIfCancellationRequested();
        Sweep sweep;
        try
        {
            sweep = await sender.Send(new CancelSweepCommand(caller.UserId, id), CancellationToken.None);
        }
        catch (RuleException refused) when (refused.Status == 404)
        {
            // Readable but not the caller's to change (a public simulation's sweep), or deleted meanwhile.
            if (await sweeps.FindAsync(id, cancellationToken) is null)
                throw ToolErrorException.NotFound($"Sweep {idText} was deleted.");
            throw ToolErrorException.Forbidden("Only the members of its workspace who can edit there can cancel this sweep.");
        }
        await WaitForSweepAsync(sweep, CancelWait, cancellationToken);
        var result = await SweepResultAsync(sweep, cancellationToken);
        var lead = wasGoing && sweep.Status == SweepStatus.Canceled
            ? $"Cancelled sweep {sweep.Id:D}: no more of its runs start, and the runs still going were stopped."
            : $"Sweep {sweep.Id:D} had ended already ({sweep.Status.ToWire()}); cancelling it changed nothing.";
        return result with { Text = lead + "\n" + result.Text };
    }

    /// <summary>Waits until the sweep is over (ended, and its last runs recorded) or <paramref name="wait"/> passes.</summary>
    private async Task WaitForSweepAsync(Sweep sweep, TimeSpan wait, CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow + wait;
        while (!sweep.ResultsComplete && DateTime.UtcNow < deadline)
        {
            var left = deadline - DateTime.UtcNow;
            await Task.Delay(left < TimeSpan.FromSeconds(1) ? left : TimeSpan.FromSeconds(1), cancellationToken);
            if (!await sweeps.ReloadAsync(sweep, cancellationToken))
                throw ToolErrorException.NotFound($"Sweep {sweep.Id:D} was deleted.");
        }
    }

    private async Task<ToolResult> SweepResultAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        var table = await SweepViews.TableAsync(sweeps, sweep, cancellationToken);
        var running = (await sweeps.CountActiveChildrenAsync([sweep.Id], cancellationToken)).GetValueOrDefault(sweep.Id);
        var result = new JsonObject
        {
            ["sweep_id"] = sweep.Id.ToString("D"),
            ["status"] = sweep.Status.ToWire(),
            ["total"] = sweep.Total,
            ["done"] = sweep.Done,
            ["failed"] = sweep.Failed,
            ["running"] = running,
            ["points"] = SweepTables.PointAggregates(table, MaxSweepPoints),
            ["points_total"] = table.Points.Count,
            ["error"] = ErrorOf(sweep),
            ["results_url"] = signedLinks.Create($"/api/sweeps/{sweep.Id:D}/results?format=csv&aggregate=run"),
            ["url"] = SimulationLinks.Sweep(app.PublicUrl, sweep, workspace: null)
        };
        return new ToolResult(result, SweepText(result, table));
    }

    /// <summary>Why the sweep ended early, with the tool that reads the run it names. (People open that run in the app.)</summary>
    private static JsonNode? ErrorOf(Sweep sweep)
    {
        var error = sweep.ErrorJson is { } json ? JsonNode.Parse(json) : null;
        if ((string?)error?["code"] == "no-results" && (string?)error["message"] is { } message &&
            !message.Contains("get_run", StringComparison.Ordinal))
            error["message"] = message + " Read it with get_run.";
        return error;
    }

    /// <summary>A short summary: status, counts, a search's best try, and the first points' stats (no links).</summary>
    public static string SweepText(JsonObject result, SweepTable table)
    {
        var text = new StringBuilder();
        var status = (string?)result["status"];
        text.Append($"Sweep {result["sweep_id"]}: {status}, {result["done"]} of {result["total"]} runs done");
        text.Append($" ({result["failed"]} without a result, {result["running"]} running), {table.Points.Count} points.");
        if (result["error"] is JsonObject error)
            text.Append($" {error["message"]}");
        if (status is "queued" or "running")
            text.Append(" Call get_sweep with this sweep_id (wait_seconds up to 25) to follow it.");
        var columns = table.Columns.Take(6).ToList();
        var points = (result["points"] as JsonArray ?? []).OfType<JsonObject>().ToList();
        if (points.FirstOrDefault()?["coverage"]?["horizon"] is JsonValue horizon)
        {
            text.Append(horizon.ToString() switch
            {
                "mixed" => " Incompatible endpoints. Inspect the run rows instead of comparing means.",
                _ => " Only completed runs at the common full horizon count."
            });
        }
        // Values from a range print with the digits that tell them apart (0.311, not 0.311111111111).
        var param = ToolText.ParamFormatter(points.Select(p => p["params"] as JsonObject ?? []));
        string Parameters(JsonObject point) =>
            string.Join(", ", (point["params"] as JsonObject ?? []).Select(p => $"{p.Key}={param(p.Key, p.Value)}"));
        if (table.Spec.Goal is { } goal)
        {
            text.Append($"\nSearch for {goal.Metric} {(goal.Target is { } target ? $"near {Format(target)}" : goal.Highest ? "highest" : "lowest")}: ");
            text.Append(points.FirstOrDefault()?["goal"] is { } reached
                ? $"the best try is point {points[0]["point"]} ({Parameters(points[0])}) with {Format(reached)}."
                : "no try has that number yet.");
        }
        foreach (var point in points.Take(20))
        {
            var stats = columns.Count == 0
                ? "no values"
                : string.Join("; ", columns.Select(c =>
                {
                    var s = point["metrics"]?[c];
                    return s?["mean"] is JsonValue mean
                        ? $"{c} {Format(mean)}" + (s["std"] is { } std ? $" ± {Format(std)}" : "")
                        : $"{c} -";
                }));
            text.Append($"\n  {Parameters(point)} (n={point["n"]}): {stats}");
        }
        if (table.Points.Count > 20)
            text.Append($"\n  … {table.Points.Count - 20} more points in the structured result and results_url.");
        return text.ToString();
    }

    private static string Format(JsonNode? value) =>
        value is JsonValue v && v.TryGetValue<double>(out var d) ? d.ToString("G6", CultureInfo.InvariantCulture) : "-";
}
