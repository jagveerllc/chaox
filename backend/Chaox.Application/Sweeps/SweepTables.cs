using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Runs;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;

namespace Chaox.Application.Sweeps;

/// <summary>One run of a sweep in its results: where it sits, how it is, and its numbers once it ended.</summary>
/// <param name="Params">The point's swept values (the fixed ones are the spec's <c>params</c>).</param>
/// <param name="Values">Its numbers by column (empty until it ended, and for a run without a recording).</param>
public sealed record SweepRow(int Index, int Point, long Seed, RunStatus Status, Guid RunId, JsonObject Params, JsonObject Values)
{
    public SweepHorizon? Horizon { get; init; }
    public string Eligibility { get; init; } = "unknown";
    public bool Included => Eligibility == "common";
}

/// <summary>A sweep's results: its rows, the columns their values fill, and the per-point aggregate.</summary>
public sealed record SweepTable(SweepSpec Spec, IReadOnlyList<JsonObject> Points, IReadOnlyList<SweepRow> Rows, IReadOnlyList<string> Columns)
{
    /// <summary>For a search, the goal's number for each try that has one (<see cref="SweepSearch.Reached"/>), by point.</summary>
    public IReadOnlyDictionary<int, double> Reached { get; init; } = new Dictionary<int, double>();

    /// <summary>The points in the order results list them: a search's best try first, else as they are.</summary>
    public IEnumerable<int> Order => Spec.Goal is null
        ? Enumerable.Range(0, Points.Count)
        : Enumerable.Range(0, Points.Count).OrderBy(p => Spec.Goal.Distance(Reached.TryGetValue(p, out var value) ? value : null));
}

/// <summary>
/// The results of a sweep (C15), built from its runs and their recorded ends: one row per run it started (runs that
/// haven't ended have their status and no values), and per point the mean, sample standard deviation, min and max
/// over eligible seeds of each column. The aggregate counts only completed runs at a common full horizon. Raw results
/// include partial runs.
/// </summary>
public static class SweepTables
{
    /// <summary>The most value columns a sweep's results have (a run's summary is the user's, so it is capped).</summary>
    public const int MaxColumns = 200;

    /// <summary>A run's summary numbers, at most this many.</summary>
    public const int MaxSummaryValues = 100;

    public const string SummaryPrefix = "summary.";

    public static SweepTable Build(SweepSpec spec, IReadOnlyList<SweepChild> children, IReadOnlyList<SweepResult> results)
    {
        var started = children.Select(c => c.Index).Concat(results.Select(r => r.Index)).DefaultIfEmpty(0).Max();
        var points = spec.Points(spec.Goal is null ? null : SweepSearch.Distances(spec, results, started));
        var recorded = results.ToDictionary(r => r.Index);
        var rows = new List<SweepRow>();
        var indexes = children.Select(c => c.Index).Union(recorded.Keys).Where(i => i >= 0 && i < spec.Total).Distinct().Order();
        var byIndex = children.GroupBy(c => c.Index).ToDictionary(g => g.Key, g => g.First());
        foreach (var index in indexes)
        {
            var (point, seed) = spec.Child(index);
            var result = recorded.GetValueOrDefault(index);
            var child = byIndex.GetValueOrDefault(index);
            var values = result is not null ? Values(result.ValuesJson) : new JsonObject();
            rows.Add(new SweepRow(index, point, seed, result?.Status ?? child!.Status, result?.RunId ?? child!.RunId,
                points[point], values) { Horizon = SweepHorizon.Extract(values) });
        }
        // Never pool endpoints from different simulation times. Decide this over the entire sweep, even when
        // an agent asks for just the first page.
        var completed = rows.Where(r => r.Status == RunStatus.Completed).ToList();
        var mixed = completed.Where(r => r.Horizon?.IsFull(spec) == true).Select(r => r.Horizon).Distinct().Take(2).Count() > 1;
        for (var i = 0; i < rows.Count; i++)
        {
            var row = rows[i];
            var eligibility = row.Status != RunStatus.Completed ? "incomplete"
                : !recorded.ContainsKey(row.Index) ? "unknown"
                : row.Horizon is not { Steps: > 0, StepsCompleted: >= 0, Dt: > 0 } endpoint ? "unknown"
                : !endpoint.IsFull(spec) ? "short"
                : mixed ? "mixed" : "common";
            rows[i] = row with { Eligibility = eligibility };
        }
        var reached = new Dictionary<int, double>();
        if (spec.Goal is not null)
            foreach (var runs in rows.GroupBy(r => r.Point))
                if (SweepSearch.Reached(spec, runs.Select(r => (r.Status, r.Values))) is { } value)
                    reached[runs.Key] = value;
        return new SweepTable(spec, points, rows, Columns(spec, rows)) { Reached = reached };
    }

    /// <summary>
    /// The value columns: a search's goal and the spec's metrics first (in its order), then the summary numbers, then any
    /// other metric, each group sorted; at most <see cref="MaxColumns"/>.
    /// </summary>
    public static IReadOnlyList<string> Columns(SweepSpec spec, IReadOnlyList<SweepRow> rows)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows)
            foreach (var (name, _) in row.Values)
                seen.Add(name);
        var goal = spec.Goal?.Columns.Where(seen.Contains).Take(1) ?? [];
        var first = goal.Concat(spec.Metrics?.Select(MetricName).Where(seen.Contains) ?? []).Distinct().ToList();
        var summary = seen.Where(n => n.StartsWith(SummaryPrefix, StringComparison.Ordinal) && !first.Contains(n)).Order(StringComparer.Ordinal);
        var rest = seen.Where(n => !n.StartsWith(SummaryPrefix, StringComparison.Ordinal) && !first.Contains(n)).Order(StringComparer.Ordinal);
        return first.Concat(summary).Concat(rest).Take(MaxColumns).ToList();
    }

    /// <summary>The per-point aggregate, as the API's <c>aggregate=point</c> and the <c>sweep</c> tool's <c>points</c>.</summary>
    public static JsonArray PointAggregates(SweepTable table, int? limit = null) =>
        new(Points(table, limit).Select(p => (JsonNode?)p).ToArray());

    /// <summary>
    /// The per-point aggregates one at a time, <c>{point, params, n, metrics}</c>, so a writer can send each before the
    /// next is made. A search's have <c>goal</c> too, the number each try reached, and come best first.
    /// </summary>
    public static IEnumerable<JsonObject> Points(SweepTable table, int? limit = null)
    {
        var byPoint = table.Rows.GroupBy(r => r.Point).ToDictionary(g => g.Key, g => g.ToList());
        var horizon = table.Rows.FirstOrDefault(r => r.Included || r.Eligibility == "mixed")?.Eligibility ?? "unknown";
        foreach (var p in table.Order.Take(limit ?? int.MaxValue))
        {
            var all = byPoint.GetValueOrDefault(p) ?? [];
            var rows = all.Where(r => r.Included).ToList();
            var completed = all.Count(r => r.Status == RunStatus.Completed);
            var timedOut = all.Count(r => r.Status == RunStatus.TimeLimit);
            var metrics = new JsonObject();
            foreach (var column in table.Columns)
            {
                var values = rows.Select(r => Finite(r.Values[column])).OfType<double>().ToList();
                metrics[column] = Stats(values);
            }
            var point = new JsonObject
            {
                ["point"] = p,
                ["params"] = table.Points[p].DeepClone(),
                ["n"] = rows.Count,
                ["coverage"] = new JsonObject
                {
                    ["completed"] = completed,
                    ["time_limit"] = timedOut,
                    ["excluded"] = completed + timedOut - rows.Count,
                    ["horizon"] = horizon
                },
                ["metrics"] = metrics
            };
            if (table.Spec.Goal is not null)
                point["goal"] = table.Reached.TryGetValue(p, out var goal) ? goal : null;
            yield return point;
        }
    }

    /// <summary><c>{n, mean, std, min, max}</c> of the values; std is the sample standard deviation (n − 1), null below two values.</summary>
    public static JsonObject Stats(IReadOnlyList<double> values)
    {
        if (values.Count == 0)
            return new JsonObject { ["n"] = 0, ["mean"] = null, ["std"] = null, ["min"] = null, ["max"] = null };
        var mean = CompensatedSum(values) / values.Count;
        var min = values.Min();
        var max = values.Max();
        var scale = Math.Max(Math.Abs(min), Math.Abs(max));
        if (!double.IsFinite(mean))
            mean = Math.Clamp(CompensatedSum(values.Select(v => v / scale)) / values.Count, -1, 1) * scale;
        var std = values.Count < 2 ? double.NaN : Math.Sqrt(values.Sum(v => (v - mean) * (v - mean)) / (values.Count - 1));
        if (values.Count > 1 && (!double.IsFinite(std) || (std == 0 && min != max)))
        {
            var scaled = mean / scale;
            std = scale * Math.Sqrt(values.Sum(v => Math.Pow(v / scale - scaled, 2)) / (values.Count - 1));
        }
        return new JsonObject
        {
            ["n"] = values.Count,
            ["mean"] = Finite(mean),
            ["std"] = Finite(std),
            ["min"] = min,
            ["max"] = max
        };
    }

    // Neumaier summation preserves small terms when the largest observations cancel.
    private static double CompensatedSum(IEnumerable<double> values)
    {
        double sum = 0, correction = 0;
        foreach (var value in values)
        {
            var total = sum + value;
            correction += Math.Abs(sum) >= Math.Abs(value) ? sum - total + value : value - total + sum;
            sum = total;
        }
        return sum + correction;
    }

    /// <summary>A run's row as JSON: <c>{point, seed, status, runId, params, values}</c>.</summary>
    private static JsonObject RunRow(SweepRow r, IReadOnlyList<string> columns)
    {
        var row = new JsonObject
        {
            ["point"] = r.Point,
            ["seed"] = r.Seed,
            ["status"] = r.Status.ToWire(),
            ["runId"] = r.RunId.ToString("D"),
            ["params"] = r.Params.DeepClone(),
            ["values"] = Restricted(r.Values, columns)
        };
        if (r.Horizon is not null)
            row["horizon"] = r.Horizon.ToJson();
        if (r.Status == RunStatus.Completed)
            row["eligibility"] = r.Eligibility;
        return row;
    }

    /// <summary>
    /// Writes the results as the API's JSON, <c>{columns, rows}</c> or with <paramref name="points"/> <c>{columns,
    /// points}</c>, one row or point at a time: nothing holds the whole document, and the stream gets it as it is made.
    /// A search's rows come with <c>goals</c>: the number each try reached, in the points' order, or null.
    /// </summary>
    public static async Task WriteJsonAsync(SweepTable table, bool points, Stream stream, CancellationToken cancellationToken)
    {
        await using var json = new Utf8JsonWriter(stream);
        json.WriteStartObject();
        json.WriteStartArray("columns");
        foreach (var column in table.Columns)
            json.WriteStringValue(column);
        json.WriteEndArray();
        json.WriteStartArray(points ? "points" : "rows");
        var items = points ? Points(table) : table.Rows.Select(r => RunRow(r, table.Columns));
        foreach (var item in items)
        {
            item.WriteTo(json);
            if (json.BytesPending >= FlushBytes)
                await json.FlushAsync(cancellationToken);
        }
        json.WriteEndArray();
        if (!points && table.Spec.Goal is not null)
        {
            json.WriteStartArray("goals");
            for (var p = 0; p < table.Points.Count; p++)
                if (table.Reached.TryGetValue(p, out var goal))
                    json.WriteNumberValue(goal);
                else
                    json.WriteNullValue();
            json.WriteEndArray();
        }
        json.WriteEndObject();
        await json.FlushAsync(cancellationToken);
    }

    /// <summary>
    /// Writes <c>results.csv</c> (or with <paramref name="points"/> <c>points.csv</c>) as UTF-8 without a byte order
    /// mark, one line at a time.
    /// </summary>
    public static async Task WriteCsvAsync(SweepTable table, bool points, Stream stream, CancellationToken cancellationToken)
    {
        await using var writer = new StreamWriter(stream, Utf8, FlushBytes, leaveOpen: true);
        foreach (var line in points ? PointsCsvLines(table) : RunsCsvLines(table))
        {
            cancellationToken.ThrowIfCancellationRequested();
            await writer.WriteAsync(line);
        }
        await writer.FlushAsync(cancellationToken);
    }

    private const int FlushBytes = 64 * 1024;

    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);

    /// <summary>
    /// <c>results.csv</c>: <c>point, seed, status, run_id</c>, a column per swept parameter, then the value columns. Empty
    /// cells for values a run doesn't have.
    /// </summary>
    private static IEnumerable<string> RunsCsvLines(SweepTable table)
    {
        var axes = table.Spec.Axes.Select(a => a.Name).ToList();
        yield return Header(["point", "seed", "status", "run_id"], axes, table.Columns);
        foreach (var row in table.Rows)
        {
            var cells = new List<string>
            {
                Cell(row.Point), Cell(row.Seed), row.Status.ToWire(), row.RunId.ToString("D")
            };
            cells.AddRange(axes.Select(a => Cell(row.Params[a])));
            cells.AddRange(table.Columns.Select(c => Cell(row.Values[c])));
            yield return Line(cells, escaped: false);
        }
    }

    /// <summary>
    /// <c>points.csv</c>: <c>point, n</c>, a column per swept parameter, then <c>{column}.mean</c>, <c>.std</c>, <c>.min</c>
    /// and <c>.max</c> for each value column.
    /// </summary>
    private static IEnumerable<string> PointsCsvLines(SweepTable table)
    {
        var axes = table.Spec.Axes.Select(a => a.Name).ToList();
        var header = new List<string>();
        foreach (var column in table.Columns)
            header.AddRange([column + ".mean", column + ".std", column + ".min", column + ".max"]);
        yield return Header(["point", "n"], axes, header);
        foreach (var point in Points(table))
        {
            var cells = new List<string> { Cell(point["point"]), Cell(point["n"]) };
            cells.AddRange(axes.Select(a => Cell(point["params"]![a])));
            foreach (var column in table.Columns)
            {
                var stats = point["metrics"]![column]!;
                cells.AddRange([Cell(stats["mean"]), Cell(stats["std"]), Cell(stats["min"]), Cell(stats["max"])]);
            }
            yield return Line(cells, escaped: false);
        }
    }

    /// <summary>
    /// A run's numbers: its summary's numbers as <c>summary.key</c> (nested objects' keys joined with dots; booleans,
    /// text and lists left out; at most <see cref="MaxSummaryValues"/>), then <paramref name="lastValues"/> (each metric's
    /// last value, null when it was null).
    /// </summary>
    public static JsonObject RunValues(string? summaryJson, IReadOnlyDictionary<string, double?> lastValues)
    {
        var values = new JsonObject();
        if (!string.IsNullOrEmpty(summaryJson))
        {
            try
            {
                if (JsonNode.Parse(summaryJson, documentOptions: RunJson.Written) is JsonObject summary)
                    Flatten(summary, SummaryPrefix.TrimEnd('.'), values, depth: 0);
            }
            catch (JsonException)
            {
                // A summary is stored only when it parses; nothing to add otherwise.
            }
        }
        foreach (var (name, value) in lastValues)
        {
            if (values.Count >= MaxColumns)
                break;
            values[MetricName(name)] = value is { } v && double.IsFinite(v) ? v : null;
        }
        return values;
    }

    private static void Flatten(JsonObject node, string prefix, JsonObject into, int depth)
    {
        foreach (var (key, value) in node)
        {
            if (into.Count >= MaxSummaryValues)
                return;
            var name = $"{prefix}.{Segment(key)}";
            if (name.Length > 200)
                continue;
            switch (value)
            {
                case JsonObject child when depth < 8:
                    Flatten(child, name, into, depth + 1);
                    break;
                case JsonValue scalar when scalar.GetValueKind() == JsonValueKind.Number && Finite(scalar) is { } number:
                    into[name] = number;
                    break;
            }
        }
    }

    internal static string Segment(string key) => key.Replace("\\", "\\\\").Replace(".", "\\.");

    // The namespace is independent of what other values happen to exist on a given row.
    internal static string MetricName(string name) =>
        name.StartsWith(SummaryPrefix, StringComparison.Ordinal) || name.StartsWith("metric.", StringComparison.Ordinal)
            ? "metric." + name : name;

    // Compare actual spreadsheet-safe header cells, including the leading quote on formula-like names.
    private static string Header(string[] standard, IEnumerable<string> axes, IEnumerable<string> values)
    {
        var seen = new HashSet<string>(standard, StringComparer.Ordinal);
        string Unique(string name, string prefix)
        {
            while (!seen.Add(Text(name))) name = prefix + name;
            return name;
        }
        return Line([.. standard, .. axes.Select(name => Unique(name, "param.")), .. values.Select(name => Unique(name, "value."))]);
    }

    private static JsonObject Restricted(JsonObject values, IReadOnlyList<string> columns)
    {
        var kept = new JsonObject();
        foreach (var column in columns)
            if (values.ContainsKey(column))
                kept[column] = values[column]?.DeepClone();
        return kept;
    }

    internal static JsonObject Values(string json)
    {
        try
        {
            return JsonNode.Parse(json) as JsonObject ?? new JsonObject();
        }
        catch (JsonException)
        {
            return new JsonObject();
        }
    }

    private static double? Finite(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;

    private static double? Finite(double value) => double.IsFinite(value) ? value : null;

    private static string Cell(JsonNode? node) => node switch
    {
        null => string.Empty,
        // JSON's own text for a number: invariant, and the shortest that reads back to the same value.
        JsonValue v when v.GetValueKind() == JsonValueKind.Number => v.ToJsonString(),
        JsonValue v when v.GetValueKind() is JsonValueKind.True or JsonValueKind.False => v.GetValue<bool>() ? "true" : "false",
        JsonValue v when v.TryGetValue<string>(out var text) => Text(text),
        _ => Text(node.ToJsonString())
    };

    private static string Cell(long value) => value.ToString(CultureInfo.InvariantCulture);

    /// <summary>
    /// A text cell, quoted as RFC 4180 needs, with a leading <c>'</c> when it would start a spreadsheet formula
    /// (<c>= + - @</c>, tab, carriage return): parameter values and column names come from the simulation's code.
    /// </summary>
    public static string Text(string text)
    {
        if (text.Length > 0 && text[0] is '=' or '+' or '-' or '@' or '\t' or '\r')
            text = "'" + text;
        return text.IndexOfAny([',', '"', '\n', '\r']) >= 0 ? "\"" + text.Replace("\"", "\"\"") + "\"" : text;
    }

    private static string Line(IEnumerable<string> cells, bool escaped = true) =>
        string.Join(',', escaped ? cells.Select(Text) : cells) + "\n";
}
