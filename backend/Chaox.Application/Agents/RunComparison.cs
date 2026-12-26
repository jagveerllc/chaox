using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Chaox.Application.Agents;

/// <summary>
/// <c>compare_runs</c> (C12): two to six runs' <c>RunResult</c>s side by side, as the local server builds them
/// (<c>runtime/src/chaox/_compare.py</c>; both follow <c>shared/mcp/README.md</c>): the parameters whose values
/// differ and those every run shares (sorted by name), and each metric's last, min, max and mean per run with at most
/// <c>points</c> of each run's points, picked as <c>round(i * (m - 1) / (points - 1))</c>, half to even.
/// </summary>
public static class RunComparison
{
    /// <summary>Metrics returned when the caller doesn't name them.</summary>
    public const int DefaultMetrics = 32;

    public const int DefaultPoints = 20;

    /// <summary>The fields of a run result a comparison keeps.</summary>
    public static readonly string[] RunFields =
    [
        "run_id", "status", "kind", "simulation_id", "steps", "steps_completed", "t", "seed", "params", "changes", "duration_seconds",
        "summary", "error", "url"
    ];

    private static readonly string[] Stats = ["last", "min", "max", "mean"];

    /// <summary>The first id given more than once, else null.</summary>
    public static string? Duplicate(IEnumerable<string> runIds)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        return runIds.FirstOrDefault(id => !seen.Add(id));
    }

    /// <summary>At most <paramref name="count"/> of <paramref name="points"/>, evenly spaced, first and last included (one: the last).</summary>
    public static JsonArray PickPoints(JsonArray? points, int count)
    {
        var list = points?.ToList() ?? [];
        var m = list.Count;
        IEnumerable<JsonNode?> picked;
        if (m <= count)
            picked = list;
        else if (count <= 0)
            picked = [];
        else if (count == 1)
            picked = [list[^1]];
        else
            picked = Enumerable.Range(0, count)
                .Select(i => list[(int)Math.Round(i * (double)(m - 1) / (count - 1), MidpointRounding.ToEven)]);
        return new JsonArray(picked.Select(p => p?.DeepClone()).ToArray());
    }

    /// <summary>The comparison of <paramref name="results"/> (C12 <c>RunResult</c>s, in the order asked) and its text summary.</summary>
    public static (JsonObject Result, string Text) Compare(IReadOnlyList<JsonObject> results, IReadOnlyList<string>? names, int points)
    {
        var runs = results.Select(result =>
        {
            var run = new JsonObject();
            foreach (var field in RunFields)
                run[field] = result[field]?.DeepClone();
            if (run["changes"] is null)
                run.Remove("changes");
            // A hosted run its members named; local runs have no names.
            if (result["name"] is JsonValue name)
                run["name"] = name.DeepClone();
            if (run["params"] is not JsonObject)
                run["params"] = new JsonObject();
            return run;
        }).ToList();
        var paramsOf = runs.Select(run => run["params"]!.AsObject()).ToList();

        var differ = new JsonObject();
        var same = new JsonObject();
        foreach (var name in paramsOf.SelectMany(p => p.Select(e => e.Key)).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal))
        {
            var present = paramsOf.Select(p => p.ContainsKey(name)).ToList();
            var values = paramsOf.Select(p => p[name]).ToList();
            if (present.All(x => x) && values.Skip(1).All(v => Same(values[0], v)))
                same[name] = values[0]?.DeepClone();
            else
                differ[name] = new JsonArray(values.Select((v, i) => present[i] ? v?.DeepClone() : null).ToArray());
        }

        var recorded = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var result in results)
            if (result["metrics"] is JsonObject metricsOf)
                foreach (var (name, _) in metricsOf)
                    if (seen.Add(name))
                        recorded.Add(name);
        var chosen = names is null
            ? recorded.Take(DefaultMetrics).ToList()
            : names.Where(seen.Contains).Distinct(StringComparer.Ordinal).ToList();

        var metrics = new JsonObject();
        foreach (var name in chosen)
        {
            var summaries = results.Select(r => (r["metrics"] as JsonObject)?[name] as JsonObject).ToList();
            var entry = new JsonObject();
            foreach (var stat in Stats)
                entry[stat] = new JsonArray(summaries.Select(s => s?[stat]?.DeepClone()).ToArray());
            entry["points"] = new JsonArray(summaries.Select(s => s is null ? null : (JsonNode)PickPoints(s["points"] as JsonArray, points)).ToArray());
            metrics[name] = entry;
        }

        var comparison = new JsonObject
        {
            ["runs"] = new JsonArray(runs.Select(r => (JsonNode?)r).ToArray()),
            ["params"] = differ,
            ["same_params"] = same,
            ["metrics"] = metrics,
            ["metrics_total"] = recorded.Count
        };
        var missing = (names ?? []).Where(n => !seen.Contains(n)).ToList();
        return (comparison, Text(comparison, missing));
    }

    /// <summary>JSON equality: 1 and 1.0 are the same number, true is not 1.</summary>
    private static bool Same(JsonNode? a, JsonNode? b)
    {
        if (a is null || b is null)
            return a is null && b is null;
        if (a is JsonValue x && b is JsonValue y)
        {
            var kind = x.GetValueKind();
            // true and false are kinds of their own, so a boolean never equals a number.
            if (kind != y.GetValueKind())
                return false;
            return kind switch
            {
                JsonValueKind.Number => x.TryGetValue<double>(out var p) && y.TryGetValue<double>(out var q) && p == q,
                JsonValueKind.String => string.Equals(x.GetValue<string>(), y.GetValue<string>(), StringComparison.Ordinal),
                _ => JsonNode.DeepEquals(a, b)
            };
        }
        return JsonNode.DeepEquals(a, b);
    }

    private static string Format(JsonNode? value, int limit = 40)
    {
        var text = value switch
        {
            null => "-",
            JsonValue v when v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) =>
                d.ToString("G6", CultureInfo.InvariantCulture),
            JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
            _ => value.ToJsonString()
        };
        text = text.Replace('|', '/').Replace('\n', ' ');
        return text.Length <= limit ? text : text[..(limit - 1)] + "…";
    }

    private static string Text(JsonObject result, IReadOnlyList<string> missing)
    {
        var runs = result["runs"]!.AsArray().Select(r => r!.AsObject()).ToList();
        var differ = result["params"]!.AsObject();
        var same = result["same_params"]!.AsObject();
        var metrics = result["metrics"]!.AsObject();
        var simulations = runs.Select(r => (string?)r["simulation_id"]).Distinct().ToList();
        var text = new StringBuilder();
        text.Append($"Compared {runs.Count} runs")
            .Append(simulations is [{ } only] ? $" of simulation {only}" : string.Empty)
            .AppendLine(".");
        if (differ.Count > 0)
            text.AppendLine($"Parameters that differ: {string.Join(", ", differ.Select(p => p.Key))}.");
        else
            text.AppendLine("Every run has the same parameter values.");
        if (same.Count > 0)
            text.AppendLine($"Same in every run: {string.Join(", ", same.Take(20).Select(p => $"{p.Key}={Format(p.Value)}"))}.");

        var shown = metrics.Select(m => m.Key).Take(8).ToList();
        var header = new List<string> { "run", "status", "seed" };
        header.AddRange(differ.Select(p => p.Key));
        header.AddRange(shown.Select(name => $"{name} (last)"));
        text.AppendLine();
        text.AppendLine("| " + string.Join(" | ", header.Select(h => Format(JsonValue.Create(h)))) + " |");
        text.AppendLine("|" + string.Concat(Enumerable.Repeat("---|", header.Count)));
        for (var i = 0; i < runs.Count; i++)
        {
            var cells = new List<JsonNode?> { runs[i]["run_id"], runs[i]["status"], runs[i]["seed"] };
            cells.AddRange(differ.Select(p => p.Value!.AsArray()[i]));
            cells.AddRange(shown.Select(name => metrics[name]!["last"]!.AsArray()[i]));
            text.AppendLine("| " + string.Join(" | ", cells.Select(c => Format(c))) + " |");
        }
        text.AppendLine();
        foreach (var run in runs)
            if (run["error"] is JsonObject error && (string?)error["message"] is { } message)
                text.AppendLine($"Run {run["run_id"]} error: {(message.Length <= 300 ? message : message[..300])}");
        var total = (int)result["metrics_total"]!;
        if (total > metrics.Count)
            text.AppendLine(metrics.Count > 0
                ? $"{metrics.Count} of {total} metrics shown; pass metrics to pick others."
                : $"{total} metrics recorded; none of those asked for.");
        if (missing.Count > 0)
            text.AppendLine($"No run recorded: {string.Join(", ", missing.Take(20))}.");
        if (metrics.Count > shown.Count)
            text.AppendLine("The structured result has min, max, mean and points for every metric shown.");
        return text.ToString().TrimEnd();
    }
}
