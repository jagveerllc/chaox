using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Application.Runs;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Agents;

/// <summary>
/// Builds a C12 <c>RunResult</c> for a run: its record, plus what its recording says (<c>run.json</c>'s channels, time
/// and parameter values; each metric's last, min, max, mean and at most 100 points; the last 20 log entries) and signed
/// links to every file its manifest lists, for the inline player. A run without a recording (still going, cancelled,
/// an infrastructure error) has empty metrics and a null recording. An ended run's recording never changes, so what is
/// read from it is kept in memory for a while: following a run with <c>get_run</c> reads <c>metrics.csv</c> once.
/// </summary>
public sealed class RunResults(
    RecordingFiles files,
    ISignedLinks links,
    AppInstance app,
    RunResultCache cache,
    IWorkspaceRepository workspaces,
    ISimulationRepository simulations,
    ILogger<RunResults> logger)
{
    public const int MaxPoints = 100;
    public const int LogTail = 20;

    /// <summary>The most metrics a run reports: a run has at most 64 channels (C1).</summary>
    public const int MaxMetrics = 64;

    /// <summary>Changes of live parameters in a result; <c>run.json</c> has them all.</summary>
    public const int MaxChanges = 50;

    /// <summary>What a result takes from a recording: the manifest's fields it reads, the metrics and the log tail.</summary>
    public sealed record RecordingSummary(JsonObject? Manifest, JsonObject Metrics, JsonArray LogsTail);

    public async Task<JsonObject> BuildAsync(Run run, Simulation? simulation, CancellationToken cancellationToken)
    {
        var summary = await SummaryAsync(run, cancellationToken);
        var manifest = summary.Manifest?.DeepClone().AsObject();
        var metrics = summary.Metrics.DeepClone().AsObject();
        var logsTail = summary.LogsTail.DeepClone().AsArray();

        var version = run.SimulationVersionId is { } versionId ? simulation?.Versions.FirstOrDefault(v => v.Id == versionId) : null;
        if (version is not null)
            await simulations.LoadCodeAsync(version, cancellationToken);
        var result = new JsonObject
        {
            ["run_id"] = run.Id.ToString("D"),
            ["status"] = run.Status.ToWire(),
            ["kind"] = run.Kind.ToWire(),
            ["simulation_id"] = run.SimulationId?.ToString("D"),
            ["steps"] = run.Steps ?? Int(manifest?["steps"]),
            ["steps_completed"] = run.StepsCompleted,
            ["t"] = Number(manifest?["t"]),
            ["seed"] = run.Seed,
            ["params"] = manifest?["params"] is JsonObject values ? values.DeepClone() : ObjectOrEmpty(run.ParamsJson),
            ["duration_seconds"] = run.DurationSeconds,
            ["summary"] = ObjectOrNull(run.SummaryJson),
            ["error"] = Error(run.ErrorJson),
            ["metrics"] = metrics,
            ["channels"] = manifest?["channels"] is JsonObject channels && channels["order"] is JsonArray && channels["items"] is JsonObject
                ? channels.DeepClone()
                : EmptyChannels(),
            ["logs_tail"] = logsTail,
            ["url"] = await UrlAsync(run, cancellationToken),
            ["recording"] = Recording(run, manifest),
            ["params_schema"] = version?.ParamsSchemaJson is { } schema ? JsonNode.Parse(schema) as JsonArray : null
        };
        if (Changes(manifest?["changes"] ?? ArrayOrNull(run.ChangesJson)) is { Count: > 0 } changes)
            result["changes"] = changes;
        // What the workspace's members named the run in the web app, only when they did (C12: optional).
        if (run.Name is { } name)
            result["name"] = name;
        return result;
    }

    /// <summary>What the recording says (cached for an ended run; recordings never change once a run has ended).</summary>
    private async Task<RecordingSummary> SummaryAsync(Run run, CancellationToken cancellationToken)
    {
        var key = (run.Id, run.OutputUri);
        if (run.Status.IsTerminal() && cache.TryGet(key, out var cached))
            return cached;

        JsonObject? manifest = null;
        var metrics = new JsonObject();
        var logsTail = new JsonArray();
        var complete = true;
        try
        {
            manifest = Derived(await files.ManifestAsync(run, cancellationToken));
            if (manifest is not null)
            {
                var section = manifest["metrics"] as JsonObject;
                var names = section?["names"] is JsonArray listed
                    ? listed.Select(n => n is JsonValue v && v.TryGetValue<string>(out var name) ? name : null).OfType<string>()
                        .ToHashSet(StringComparer.Ordinal)
                    : null;
                try
                {
                    metrics = await MetricsAsync(run, section, names, cancellationToken);
                }
                catch (ToolErrorException ex)
                {
                    // A damaged CSV must neither enter the cache nor hide an independent log tail.
                    logger.LogWarning(ex, "Invalid metric recording for run {RunId}", run.Id);
                    complete = false;
                }
                logsTail = await LogsTailAsync(run, (string?)(manifest["logs"] as JsonObject)?["file"] ?? RunFiles.Logs, cancellationToken);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The record still answers; the recording's details are best effort (and not cached, so a retry reads again).
            logger.LogWarning(ex, "Couldn't read the recording of run {RunId}", run.Id);
            complete = false;
        }

        var summary = new RecordingSummary(manifest, metrics, logsTail);
        if (run.Status.IsTerminal() && manifest is not null && complete)
            cache.Set(key, summary);
        return summary;
    }

    /// <summary>
    /// Only the manifest fields a result reads, so a large <c>run.json</c> (it is the run's own, up to 1 MiB) isn't held
    /// whole: params, changes, steps, t, channels, the frame chunks' files, and the metrics' and logs' files and names.
    /// </summary>
    private static JsonObject? Derived(JsonObject? manifest)
    {
        if (manifest is null)
            return null;
        var derived = new JsonObject();
        foreach (var key in new[] { "params", "steps", "t", "channels" })
            if (manifest[key] is { } value)
                derived[key] = value.DeepClone();
        if (Changes(manifest["changes"]) is { Count: > 0 } changes)
            derived["changes"] = changes;
        // What was measured is for the player's chart; an agent reads how far the metric is from it in the summary.
        foreach (var item in ((derived["channels"] as JsonObject)?["items"] as JsonObject)?.Select(i => i.Value).OfType<JsonObject>() ?? [])
            item.Remove("measured");
        if ((manifest["frames"] as JsonObject)?["chunks"] is JsonArray chunks)
            derived["frames"] = new JsonObject
            {
                ["chunks"] = new JsonArray(chunks.Select(c => (JsonNode?)new JsonObject { ["file"] = (c as JsonObject)?["file"]?.DeepClone() }).ToArray())
            };
        foreach (var key in new[] { "metrics", "logs" })
            if (manifest[key] is JsonObject section)
            {
                var copy = new JsonObject { ["file"] = section["file"]?.DeepClone() };
                if (section["rows"] is { } rows)
                    copy["rows"] = rows.DeepClone();
                if (section["names"] is { } names)
                    copy["names"] = names.DeepClone();
                derived[key] = copy;
            }
        return derived;
    }

    /// <summary>Stable web links contain no file credentials. Opening one checks current access and retention.</summary>
    public async Task<string?> UrlAsync(Run run, CancellationToken cancellationToken)
    {
        var workspace = run.SimulationId is null ? await workspaces.GetByIdAsync(run.WorkspaceId, cancellationToken) : null;
        return SimulationLinks.Run(app.PublicUrl, run, workspace is { IsDeleted: false } ? workspace.Slug : null);
    }

    /// <summary>A one-line summary for clients that don't read structured content (no links, no recording).</summary>
    public static string Text(JsonObject result)
    {
        var status = (string?)result["status"];
        var text = $"Run {result["run_id"]}" + (result["name"] is JsonValue name ? $" (\"{name}\")" : string.Empty) + $" {status}";
        if (status is "queued" or "running")
            return text + $" ({result["steps_completed"]} steps so far). Call get_run with this run_id to follow it.";
        text += $": {result["steps_completed"]} steps";
        if (result["t"] is JsonValue t)
            text += $", t = {t.ToJsonString()}";
        if (result["duration_seconds"] is JsonValue duration)
            text += $", in {duration.ToJsonString()} s";
        text += ".";
        if (result["error"] is JsonObject error)
            text += $" Error: {error["message"]}" + (error["line"] is JsonValue line ? $" (line {line.ToJsonString()})" : string.Empty) + ".";
        if (result["changes"] is JsonArray changes)
            text += $" Changed while it ran: {Truncate(ChangesText(changes), 800)}.";
        if (result["summary"] is JsonObject summary && summary.Count > 0)
            text += $" Summary: {Truncate(summary.ToJsonString(), 500)}.";
        if (result["metrics"] is JsonObject metrics && metrics.Count > 0)
            text += " Metrics (last, min, max): " + Truncate(string.Join("; ", metrics.Select(m =>
                $"{m.Key} {m.Value?["last"]?.ToJsonString() ?? "null"}, {m.Value?["min"]?.ToJsonString() ?? "null"}, {m.Value?["max"]?.ToJsonString() ?? "null"}")), 800) + ".";
        return text;
    }

    private JsonObject? Recording(Run run, JsonObject? manifest)
    {
        if (manifest is null)
            return null;
        var paths = new List<string> { RunFiles.Manifest, RunFiles.Source };
        if ((manifest["frames"] as JsonObject)?["chunks"] is JsonArray chunks)
            paths.AddRange(chunks.Select(c => (string?)(c as JsonObject)?["file"] as string).OfType<string>());
        if ((string?)(manifest["metrics"] as JsonObject)?["file"] is { } metrics)
            paths.Add(metrics);
        if ((string?)(manifest["logs"] as JsonObject)?["file"] is { } logs)
            paths.Add(logs);

        var signed = new JsonObject();
        foreach (var path in paths.Where(RunFiles.IsAllowed).Distinct(StringComparer.Ordinal))
            signed[path] = links.Create(RunFiles.Address(run.Id, path));
        return new JsonObject { ["files"] = signed };
    }

    /// <summary>
    /// Each metric's summary, exactly as C12 says: <c>last</c> (the last row's value), <c>min</c>, <c>max</c> and
    /// <c>mean</c> over the non-null values, and <c>points</c>: every <c>[step, value]</c> row up to 100, else the rows at
    /// indices <c>round(i * (n - 1) / 99)</c> (half to even), <c>i</c> 0..99. Two passes, so memory holds no more than
    /// the points.
    /// </summary>
    /// <remarks>
    /// Only the metrics the manifest names (<paramref name="names"/>, when it lists them), and at most
    /// <see cref="MaxMetrics"/>, so a recording written by untrusted code can't make the answer grow without bound.
    /// </remarks>
    private async Task<JsonObject> MetricsAsync(Run run, JsonObject? section, IReadOnlySet<string>? names, CancellationToken cancellationToken)
    {
        var open = await files.OpenMetricsAsync(run, section, cancellationToken);
        if (open is null)
            return new JsonObject();

        var stats = new Dictionary<string, MetricStats>(StringComparer.Ordinal);
        using (var reader = await open(cancellationToken))
        {
            await foreach (var row in RecordingRows.VerifiedMetricsAsync(reader, section, run.StepsCompleted, cancellationToken))
            {
                if (!stats.TryGetValue(row.Name, out var s))
                {
                    if (stats.Count >= MaxMetrics || (names is not null && !names.Contains(row.Name)))
                        continue;
                    stats[row.Name] = s = new MetricStats();
                }
                s.Add(row.Value);
            }
        }

        var points = stats.ToDictionary(s => s.Key, s => new JsonArray(), StringComparer.Ordinal);
        var seen = new Dictionary<string, long>(StringComparer.Ordinal);
        using (var reader = await open(cancellationToken))
        {
            await foreach (var row in RecordingRows.VerifiedMetricsAsync(reader, section, run.StepsCompleted, cancellationToken))
            {
                if (!stats.TryGetValue(row.Name, out var s))
                    continue;
                s.AddScaledIfNeeded(row.Value);
                var index = seen.GetValueOrDefault(row.Name);
                seen[row.Name] = index + 1;
                if (s.Keeps(index))
                    points[row.Name].Add(new JsonArray(row.Step, row.Value));
            }
        }

        var result = new JsonObject();
        foreach (var (name, s) in stats)
        {
            if (seen.GetValueOrDefault(name) != s.Rows)
                throw new ToolErrorException(ToolErrorCodes.Unavailable, "The metric recording changed while it was being read.");
            result[name] = new JsonObject
            {
                ["last"] = s.Last,
                ["min"] = s.Min,
                ["max"] = s.Max,
                ["mean"] = s.Mean,
                ["points"] = points[name]
            };
        }
        return result;
    }

    private async Task<JsonArray> LogsTailAsync(Run run, string path, CancellationToken cancellationToken)
    {
        var open = await files.OpenAsync(run, path, cancellationToken);
        if (open is null)
            return [];
        var tail = new Queue<LogRow>(LogTail + 1);
        using var reader = await open(cancellationToken);
        await foreach (var entry in RecordingRows.LogsAsync(reader, cancellationToken))
        {
            tail.Enqueue(entry);
            if (tail.Count > LogTail)
                tail.Dequeue();
        }
        return new JsonArray(tail.Select(e => (JsonNode?)LogJson(e)).ToArray());
    }

    public static JsonObject LogJson(LogRow entry) => new()
    {
        ["step"] = entry.Step,
        ["t"] = entry.T,
        ["level"] = entry.Level,
        ["message"] = entry.Message
    };

    public static JsonObject EmptyChannels() => new() { ["order"] = new JsonArray(), ["items"] = new JsonObject() };

    /// <summary>A run's error as the contract shapes it (it needs a message), else null.</summary>
    private static JsonObject? Error(string? json)
    {
        if (ObjectOrNull(json) is not { } error)
            return null;
        if (error["message"] is not JsonValue message || message.GetValueKind() != JsonValueKind.String)
            error["message"] = "The run failed.";
        return error;
    }

    private static JsonObject? ObjectOrNull(string? json)
    {
        if (string.IsNullOrEmpty(json))
            return null;
        try
        {
            return JsonNode.Parse(json) as JsonObject;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static JsonArray? ArrayOrNull(string? json) => json is null ? null : JsonNode.Parse(json) as JsonArray;

    /// <summary>The first <see cref="MaxChanges"/> well-formed changes of a run.</summary>
    private static JsonArray Changes(JsonNode? value) => new(
        (value as JsonArray ?? []).OfType<JsonObject>()
        .Where(change => Int(change["step"]) is not null && change["params"] is JsonObject)
        .Take(MaxChanges)
        .Select(change => (JsonNode?)new JsonObject { ["step"] = change["step"]!.DeepClone(), ["params"] = change["params"]!.DeepClone() })
        .ToArray());

    /// <summary>Changes in one line: <c>step 120: density=0.6; step 300: density=0.2</c>.</summary>
    private static string ChangesText(JsonArray changes) => string.Join("; ", changes.OfType<JsonObject>().Select(change =>
        $"step {change["step"]}: " + string.Join(", ", change["params"]!.AsObject().Select(p => $"{p.Key}={p.Value?.ToJsonString()}"))));

    private static JsonObject ObjectOrEmpty(string? json) => ObjectOrNull(json) ?? new JsonObject();

    private static int? Int(JsonNode? node) => node is JsonValue v && v.TryGetValue<int>(out var i) ? i : null;

    private static double? Number(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;

    private static string Truncate(string text, int length) => text.Length <= length ? text : text[..length] + "…";

    private sealed class MetricStats
    {
        public long Rows;
        public long Count;
        private double _sum;
        private double _scaledSum;
        private double Scale => Math.Max(Math.Abs(Min!.Value), Math.Abs(Max!.Value));
        public double? Mean => Count == 0 ? null : double.IsFinite(_sum)
            ? _sum / Count : Math.Clamp(_scaledSum / Count, -1, 1) * Scale;
        public double? Min;
        public double? Max;
        public double? Last;
        private HashSet<long>? _keep;

        public void Add(double? value)
        {
            Rows++;
            Last = value;
            if (value is not { } v)
                return;
            Count++;
            _sum += v;
            Min = Min is { } min ? Math.Min(min, v) : v;
            Max = Max is { } max ? Math.Max(max, v) : v;
        }

        // When the sum of finite values overflows, reuse the points pass to sum them at a safe scale.
        public void AddScaledIfNeeded(double? value)
        {
            if (!double.IsFinite(_sum) && value is { } v)
                _scaledSum += v / Scale;
        }

        /// <summary>Whether the row at <paramref name="index"/> (of this metric's rows) is one of the points.</summary>
        public bool Keeps(long index)
        {
            if (Rows <= MaxPoints)
                return true;
            _keep ??= Enumerable.Range(0, MaxPoints)
                .Select(i => (long)Math.Round(i * (double)(Rows - 1) / (MaxPoints - 1), MidpointRounding.ToEven))
                .ToHashSet();
            return _keep.Contains(index);
        }
    }
}

/// <summary>
/// What ended runs' recordings say (<see cref="RunResults.RecordingSummary"/>), kept for a few minutes in a cache of its
/// own with a size limit: each entry counts its JSON's length, entries over <see cref="MaxEntryBytes"/> aren't kept, and
/// the least recently used go first once <see cref="MaxBytes"/> is reached.
/// </summary>
public sealed class RunResultCache : IDisposable
{
    public const long MaxBytes = 32 * 1024 * 1024;
    public const long MaxEntryBytes = 2 * 1024 * 1024;
    private const double CompactionPercentage = 0.25;

    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(10);

    private readonly Microsoft.Extensions.Caching.Memory.MemoryCache _cache = new(new Microsoft.Extensions.Caching.Memory.MemoryCacheOptions
    {
        SizeLimit = MaxBytes,
        CompactionPercentage = CompactionPercentage,
        TrackStatistics = true
    });

    public bool TryGet((Guid RunId, string? OutputUri) key, out RunResults.RecordingSummary summary)
    {
        summary = null!;
        if (_cache.TryGetValue(key, out var value) && value is RunResults.RecordingSummary found)
        {
            summary = found;
            return true;
        }
        return false;
    }

    public void Set((Guid RunId, string? OutputUri) key, RunResults.RecordingSummary summary)
    {
        var size = (summary.Manifest?.ToJsonString().Length ?? 0) + summary.Metrics.ToJsonString().Length + summary.LogsTail.ToJsonString().Length;
        if (size > MaxEntryBytes)
            return;
        // MemoryCache refuses an entry that doesn't fit and only compacts later, on the thread pool. Making room
        // here instead keeps the newest result (the one an agent asks about next), and the least recently read go.
        while (_cache.Count > 0 && CurrentBytes + size > MaxBytes)
            _cache.Compact(Math.Max(CompactionPercentage, 1.0 / _cache.Count));
        Microsoft.Extensions.Caching.Memory.CacheExtensions.Set(_cache, key, summary,
            new Microsoft.Extensions.Caching.Memory.MemoryCacheEntryOptions { Size = Math.Max(1, size), AbsoluteExpirationRelativeToNow = CacheFor });
    }

    /// <summary>The bytes the cache holds now (for tests).</summary>
    public long CurrentBytes => _cache.GetCurrentStatistics()?.CurrentEstimatedSize ?? 0;

    public void Dispose() => _cache.Dispose();
}
