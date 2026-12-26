using System.Diagnostics.CodeAnalysis;
using System.Text.RegularExpressions;
using Chaox.Application.Storage;

namespace Chaox.Application.Runs;

/// <summary>
/// The files of a run's C4 recording under <c>runs/{id}/</c>, and the only paths the API serves or accepts. Anything
/// else (other names, nesting, <c>..</c>, backslashes, encoded separators) is refused, so a path can never leave the
/// run's prefix. The API also serves files it generates from the recording on request (<see cref="IsGenerated"/>);
/// those are never stored, uploaded or read from storage.
/// </summary>
public static partial class RunFiles
{
    public const string Manifest = "run.json";
    public const string Source = "sim.py";
    public const string Metrics = "metrics.csv";
    public const string Logs = "logs.jsonl";

    /// <summary>A run's model calls (C18), when it made any.</summary>
    public const string Llm = "llm.jsonl";

    /// <summary><c>metrics.csv</c> as Parquet (C17), generated when it is asked for.</summary>
    public const string MetricsParquet = "metrics.parquet";

    /// <summary>
    /// The most frame chunks an uploaded recording may have. A run records at most 2,000 frames (C2 <c>max_frames</c>)
    /// and a chunk holds up to 100, so a recording has about 20; the runtime starts a chunk early only when one would
    /// pass ~8 MB, which the 256 MB recording cap allows a few dozen times. 200 leaves room for both.
    /// </summary>
    public const int MaxChunks = 200;

    /// <summary>The object key prefix of a run: <c>runs/{id}</c>.</summary>
    public static string OutputPath(Guid runId) => $"runs/{runId:D}";

    /// <summary>The URI of one of a run's files (the path must be <see cref="IsAllowed"/>).</summary>
    public static string ObjectUri(StorageOptions storage, Guid runId, string path) =>
        storage.UriFor($"{OutputPath(runId)}/{path}");

    /// <summary>
    /// Whether <paramref name="path"/> is a recording file: <c>run.json</c>, <c>sim.py</c>, <c>metrics.csv</c>,
    /// <c>logs.jsonl</c>, <c>llm.jsonl</c> or <c>frames/NNNNNN.cxf.gz</c> (six to nine digits), exactly.
    /// </summary>
    public static bool IsAllowed([NotNullWhen(true)] string? path) =>
        path is Manifest or Source or Metrics or Logs or Llm || (path is not null && FramePattern().IsMatch(path));

    public static bool IsFrameChunk(string path) => FramePattern().IsMatch(path);

    /// <summary>Whether <paramref name="path"/> is a file the API generates from the recording: <c>metrics.parquet</c>.</summary>
    public static bool IsGenerated([NotNullWhen(true)] string? path) => path is MetricsParquet;

    /// <summary>
    /// Whether <c>GET /api/runs/{id}/files/{path}</c> (and a signed link) serves <paramref name="path"/>: a recording file
    /// or a generated one. Uploads and storage reads take <see cref="IsAllowed"/> paths only.
    /// </summary>
    public static bool IsServed([NotNullWhen(true)] string? path) => IsAllowed(path) || IsGenerated(path);

    /// <summary>The API's route for one of a run's files.</summary>
    public static string Address(Guid runId, string path) => $"/api/runs/{runId:D}/files/{path}";

    /// <summary>
    /// The content type a file is served with. Recording files are user data, so nothing is served as a type a browser
    /// would render or run: <c>sim.py</c> is plain text, frame chunks are opaque gzip bytes (the player decompresses
    /// them; no <c>Content-Encoding</c>, which would make the browser do it).
    /// </summary>
    public static string ContentType(string path) => path switch
    {
        Manifest => "application/json",
        Source => "text/plain; charset=utf-8",
        Metrics => "text/csv; charset=utf-8",
        Logs or Llm => "application/x-ndjson",
        MetricsParquet => MetricsParquetWriter.ContentType,
        _ => "application/gzip"
    };

    /// <summary>
    /// Whether <paramref name="uri"/> is this run's output prefix (or an object under it) in the configured bucket and
    /// the provider's scheme. Empty is allowed (a report without one).
    /// </summary>
    public static bool IsRunOutput(string? uri, Guid runId, StorageOptions storage)
    {
        if (string.IsNullOrEmpty(uri))
            return true;
        if (!storage.IsConfigured)
            return false;

        // Exact scheme match (lowercase, as the services write it); TryParse alone would accept "GS://".
        if (!uri.StartsWith(storage.Scheme + "://", StringComparison.Ordinal) ||
            !Storage.ObjectUri.TryParse(uri, out var parsed) ||
            parsed.Key.Length == 0 ||
            !string.Equals(parsed.Bucket, storage.Bucket, StringComparison.Ordinal))
        {
            return false;
        }

        var prefix = OutputPath(runId);
        var key = parsed.Key.TrimEnd('/');
        return key.Equals(prefix, StringComparison.OrdinalIgnoreCase) ||
               key.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase);
    }

    [GeneratedRegex(@"\Aframes/[0-9]{6,9}\.cxf\.gz\z", RegexOptions.CultureInvariant)]
    private static partial Regex FramePattern();
}
