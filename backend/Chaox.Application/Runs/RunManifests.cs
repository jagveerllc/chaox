using System.Globalization;
using System.Text.Json;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs;

/// <summary>
/// What the API reads from a recording's <c>run.json</c> (C4). It is written by the run (the user's process, in the
/// browser or a run pod), so every field is checked and anything unexpected is ignored.
/// </summary>
public sealed record RunManifest(
    string Format,
    string? RuntimeVersion,
    string? CodeSha256,
    JsonElement? Params,
    JsonElement? Changes,
    long? Seed,
    int? Steps,
    double? Dt,
    int? RecordEvery,
    RunStatus? Status,
    int StepsCompleted,
    DateTime? StartedAtUtc,
    double? DurationSeconds,
    JsonElement? Summary,
    JsonElement? Error,
    IReadOnlyList<string> ChunkFiles,
    string? MetricsFile,
    string? LogsFile)
{
    public const string FormatV1 = "chaox-run/1";

    /// <summary>The most a <c>run.json</c> may be.</summary>
    public const int MaxBytes = 1024 * 1024;

    /// <summary>Parses <c>run.json</c>; null with the reason when it isn't a <c>chaox-run/1</c> manifest object.</summary>
    public static RunManifest? Parse(ReadOnlySpan<byte> json, out string? error)
    {
        error = null;
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(json.ToArray(), RunJson.Written);
        }
        catch (JsonException)
        {
            error = "run.json is not valid JSON.";
            return null;
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                error = "run.json must be a JSON object.";
                return null;
            }
            var format = String(root, "format");
            if (format != FormatV1)
            {
                error = $"run.json's format must be \"{FormatV1}\".";
                return null;
            }

            RunStatus? status = RunStatusExtensions.TryParseWire(String(root, "status"), out var parsed) ? parsed : null;
            var runtime = String(root, "chaox");
            var started = String(root, "started_at") is { } startedText &&
                          DateTime.TryParse(startedText, CultureInfo.InvariantCulture,
                              DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var startedAt)
                ? startedAt
                : (DateTime?)null;

            var chunks = new List<string>();
            if (root.TryGetProperty("frames", out var frames) && frames.ValueKind == JsonValueKind.Object &&
                frames.TryGetProperty("chunks", out var list) && list.ValueKind == JsonValueKind.Array)
            {
                foreach (var chunk in list.EnumerateArray())
                {
                    if (chunk.ValueKind == JsonValueKind.Object && String(chunk, "file") is { } file)
                        chunks.Add(file);
                }
            }

            return new RunManifest(
                format,
                RunJson.IsRuntimeVersion(runtime) ? runtime : null,
                String(root, "code_sha256"),
                root.TryGetProperty("params", out var p) ? p.Clone() : null,
                root.TryGetProperty("changes", out var changes) ? changes.Clone() : null,
                Int64(root, "seed"),
                Int32(root, "steps"),
                Double(root, "dt"),
                Int32(root, "record_every"),
                status,
                Math.Max(0, Int32(root, "steps_completed") ?? 0),
                started,
                Double(root, "duration_seconds"),
                root.TryGetProperty("summary", out var summary) ? summary.Clone() : null,
                root.TryGetProperty("error", out var err) ? err.Clone() : null,
                chunks,
                Nested(root, "metrics"),
                Nested(root, "logs"));
        }
    }

    private static string? String(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static string? Nested(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Object ? String(value, "file") : null;

    private static int? Int32(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) && number >= 0
            ? number
            : null;

    private static long? Int64(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number)
            ? number
            : null;

    private static double? Double(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetDouble(out var number) && double.IsFinite(number) && number >= 0
            ? number
            : null;
}

/// <summary>Reads an ended server run's <c>run.json</c> from object storage, and what its recording takes there.</summary>
public sealed class RunManifests(IObjectStorage storage, IOptions<StorageOptions> storageOptions, ILogger<RunManifests> logger)
{
    private static readonly TimeSpan ReadTimeout = TimeSpan.FromSeconds(10);

    /// <summary>The bytes stored for the run: a cancelled one or one with an error can have left some too.</summary>
    public async Task<long> SizeAsync(Run run, CancellationToken cancellationToken)
    {
        if (!storageOptions.Value.IsConfigured)
            return 0;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(ReadTimeout);
        return await storage.SizeOfPrefixAsync(storageOptions.Value.UriFor(RunFiles.OutputPath(run.Id) + "/"), timeout.Token);
    }

    /// <summary>The run's parsed <c>run.json</c>; null when it has none, or it can't be read or parsed.</summary>
    public async Task<RunManifest?> ReadAsync(Run run, CancellationToken cancellationToken)
    {
        var options = storageOptions.Value;
        if (!options.IsConfigured || run.OutputUri is null || !RunFiles.IsRunOutput(run.OutputUri, run.Id, options))
            return null;

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(ReadTimeout);
        var uri = RunFiles.ObjectUri(options, run.Id, RunFiles.Manifest);
        var info = await storage.GetInfoAsync(uri, timeout.Token);
        if (info is null || info.Length > RunManifest.MaxBytes)
        {
            logger.LogInformation("Run {RunId} has no readable run.json ({Size} bytes)", run.Id, info?.Length);
            return null;
        }

        var bytes = await storage.DownloadAsync(uri, timeout.Token);
        if (bytes is null)
            return null;
        var manifest = RunManifest.Parse(bytes, out var error);
        if (manifest is null)
            logger.LogWarning("The run.json of run {RunId} was not accepted: {Error}", run.Id, error);
        return manifest;
    }
}
