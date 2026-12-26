using System.Globalization;
using System.IO.Pipelines;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Agents;

/// <summary>
/// Reads an ended run's recording files (C4) from object storage for the tools: <c>run.json</c> whole, and
/// <c>metrics.csv</c> and <c>logs.jsonl</c> as streams of records, so a run with millions of metric rows is never held
/// in memory. Small files are fetched once and read from memory.
/// </summary>
public sealed class RecordingFiles(IObjectStorage storage, IOptions<StorageOptions> storageOptions)
{
    /// <summary>Files up to this size are downloaded once and read from memory.</summary>
    private const long InMemoryBytes = 8 * 1024 * 1024;

    public bool Available(Run run) =>
        storageOptions.Value.IsConfigured && run.Status.HasRecording() && run.OutputUri is not null;

    /// <summary>The run's <c>run.json</c> as an object, or null when it has none (or it isn't readable).</summary>
    public async Task<JsonObject?> ManifestAsync(Run run, CancellationToken cancellationToken)
    {
        if (!Available(run))
            return null;
        var uri = RunFiles.ObjectUri(storageOptions.Value, run.Id, RunFiles.Manifest);
        if (await storage.GetInfoAsync(uri, cancellationToken) is not { } info || info.Length > RunManifest.MaxBytes)
            return null;
        var bytes = await storage.DownloadAsync(uri, cancellationToken);
        if (bytes is null)
            return null;
        try
        {
            return JsonNode.Parse(bytes, documentOptions: RunJson.Written) as JsonObject;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>A missing file that should contain readings is a failed read, never an empty result to cache.
    /// The sweep scheduler retries such reads for its normal recording grace period.</summary>
    public async Task<Func<CancellationToken, Task<TextReader>>?> OpenMetricsAsync(
        Run run, JsonObject? section, CancellationToken cancellationToken)
    {
        var path = section?["file"] is JsonValue file && file.TryGetValue<string>(out var f) ? f : RunFiles.Metrics;
        var open = await OpenAsync(run, path, cancellationToken);
        if (open is null && section?["rows"] is JsonValue rows && rows.TryGetValue<int>(out var count) && count > 0)
            throw new ToolErrorException(ToolErrorCodes.Unavailable, "The recording's metric file is missing.");
        return open;
    }

    /// <summary>
    /// Opens one of the run's files for reading, as many times as <paramref name="read"/> needs (for two passes).
    /// Null when the file doesn't exist.
    /// </summary>
    public async Task<Func<CancellationToken, Task<TextReader>>?> OpenAsync(
        Run run, string path, CancellationToken cancellationToken, long maxBytes = long.MaxValue, Func<long, Task>? count = null)
    {
        if (!Available(run) || !RunFiles.IsAllowed(path))
            return null;
        var uri = RunFiles.ObjectUri(storageOptions.Value, run.Id, path);
        if (await storage.GetInfoAsync(uri, cancellationToken) is not { } info)
            return null;
        if (info.Length > maxBytes)
            throw new ToolErrorException(ToolErrorCodes.TooLarge, "The recording exceeds the inspection limit.");
        // Both streaming and in-memory reads of a download wait for the workspace's allowance.
        if (count is not null)
            await count(info.Length);
        if (info.Length <= InMemoryBytes)
        {
            var bytes = await storage.DownloadAsync(uri, cancellationToken) ?? [];
            return _ => Task.FromResult<TextReader>(new StreamReader(new MemoryStream(bytes, writable: false), Encoding.UTF8));
        }
        return token => Task.FromResult<TextReader>(new StreamReader(new StorageStream(storage, uri, token), Encoding.UTF8));
    }

    /// <summary>A read-only stream of an object, fed by a download into a pipe; disposing it stops the download.</summary>
    private sealed class StorageStream : Stream
    {
        private readonly Pipe _pipe = new();
        private readonly CancellationTokenSource _stop;
        private readonly Task _download;
        private readonly Stream _reader;

        public StorageStream(IObjectStorage storage, string uri, CancellationToken cancellationToken)
        {
            _stop = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            _reader = _pipe.Reader.AsStream();
            _download = Task.Run(async () =>
            {
                try
                {
                    await using var writer = _pipe.Writer.AsStream();
                    await storage.DownloadToAsync(uri, writer, _stop.Token);
                    await _pipe.Writer.CompleteAsync();
                }
                catch (Exception ex)
                {
                    await _pipe.Writer.CompleteAsync(ex);
                }
            });
        }

        public override int Read(byte[] buffer, int offset, int count) => _reader.Read(buffer, offset, count);

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            _reader.ReadAsync(buffer, cancellationToken);

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            _reader.ReadAsync(buffer, offset, count, cancellationToken);

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _stop.Cancel();
                _pipe.Reader.Complete();
                try
                {
                    _download.Wait(TimeSpan.FromSeconds(5));
                }
                catch (AggregateException)
                {
                    // The download stops with an error once nothing reads it any more.
                }
                _stop.Dispose();
            }
            base.Dispose(disposing);
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}

/// <summary>A row of <c>metrics.csv</c> (<c>step,t,name,value</c>; the value is null when it was empty).</summary>
public readonly record struct MetricRow(long Step, string StepText, double? T, string TText, string Name, double? Value, string ValueText);

/// <summary>An entry of <c>logs.jsonl</c>.</summary>
public sealed record LogRow(long? Step, double? T, string Level, string Message);

/// <summary>Parsers for the recording's text files, tolerant of rows they don't understand (skipped).</summary>
public static class RecordingRows
{
    public static readonly IReadOnlySet<string> Levels = new HashSet<string>(StringComparer.Ordinal) { "debug", "info", "warn", "error" };

    /// <summary>The data rows of <c>metrics.csv</c> (the header is skipped).</summary>
    public static async IAsyncEnumerable<MetricRow> MetricsAsync(TextReader reader, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        var first = true;
        await foreach (var record in CsvRecordsAsync(reader, cancellationToken))
        {
            if (first)
            {
                first = false;
                if (record.Count > 0 && record[0] == "step")
                    continue;
            }
            if (record.Count < 4 || !long.TryParse(record[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var step))
                continue;
            yield return new MetricRow(step, record[0], Number(record[1]), record[1], record[2], Number(record[3]), record[3]);
        }
    }

    /// <summary>
    /// A C4 stream that can supply last values, extrema and comparisons. Consumers must finish the iterator
    /// before using any rows. Raw exports retain their separate best-effort reader.
    /// </summary>
    public static async IAsyncEnumerable<(int Step, double T, string Name, double? Value)> VerifiedMetricsAsync(
        TextReader reader, JsonObject? metrics, int stepsCompleted,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        static ToolErrorException Invalid() => new(ToolErrorCodes.Unavailable,
            "The metric recording is incomplete or invalid. No observations can be verified.");

        const NumberStyles decimalNumber = NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint | NumberStyles.AllowExponent;
        static double? Reading(string text) =>
            !text.Contains('\0') && double.TryParse(text, decimalNumber, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n)
                ? n : null;

        if (metrics?["rows"] is not JsonValue count || !count.TryGetValue<int>(out var expected) || expected is < 0 or > 5_000_000)
            throw Invalid();
        var previous = new Dictionary<string, int>(StringComparer.Ordinal);
        var total = 0;
        var header = false;
        await foreach (var fields in CsvRecordsAsync(reader, cancellationToken, strict: true))
        {
            if (!header)
            {
                if (!fields.SequenceEqual(["step", "t", "name", "value"]))
                    throw Invalid();
                header = true;
                continue;
            }
            if (++total > expected || fields.Count != 4 ||
                fields[0].Contains('\0') || !int.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out var step) ||
                step <= previous.GetValueOrDefault(fields[2], -1) || step > stepsCompleted ||
                Reading(fields[1]) is not { } time)
                throw Invalid();
            var value = Reading(fields[3]);
            if (value is null && fields[3].Length != 0)
                throw Invalid();
            var name = fields[2];
            if (string.IsNullOrWhiteSpace(name) || (name.Length > 200 && name.EnumerateRunes().Count() > 200))
                throw Invalid();
            previous[name] = step;
            if (previous.Count > RunResults.MaxMetrics)
                throw Invalid();
            yield return (step, time, name, value);
        }
        if (!header || total != expected)
            throw Invalid();
    }

    /// <summary>The entries of <c>logs.jsonl</c>; a level the contract doesn't know is reported as <c>info</c>.</summary>
    public static async IAsyncEnumerable<LogRow> LogsAsync(TextReader reader, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        while (await reader.ReadLineAsync(cancellationToken) is { } line)
        {
            if (string.IsNullOrWhiteSpace(line))
                continue;
            LogRow? row = null;
            try
            {
                if (JsonNode.Parse(line, documentOptions: RunJson.Written) is JsonObject entry)
                {
                    var level = (entry["level"] as JsonValue)?.TryGetValue<string>(out var l) == true && Levels.Contains(l) ? l : "info";
                    var message = (entry["message"] as JsonValue)?.TryGetValue<string>(out var m) == true ? m : string.Empty;
                    row = new LogRow(Long(entry["step"]), Double(entry["t"]), level, message);
                }
            }
            catch (JsonException)
            {
                // Not a log entry.
            }
            if (row is not null)
                yield return row;
        }
    }

    /// <summary>CSV records (RFC 4180: quoted fields may hold commas, quotes as <c>""</c>, and line breaks).</summary>
    public static async IAsyncEnumerable<List<string>> CsvRecordsAsync(TextReader reader, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default, bool strict = false)
    {
        var buffer = new char[16 * 1024];
        var field = new StringBuilder();
        var record = new List<string>();
        var quoted = false;
        var quote = false; // the previous character was a quote inside a quoted field
        var any = false;
        var carriageReturn = false;
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), cancellationToken)) > 0)
        {
            for (var i = 0; i < read; i++)
            {
                var c = buffer[i];
                if (carriageReturn && c != '\n')
                    throw new ToolErrorException(ToolErrorCodes.Unavailable, "Invalid line ending in a recording row.");
                carriageReturn = false;
                if (strict && (field.Length > 65536 || record.Count > 4))
                    throw new ToolErrorException(ToolErrorCodes.Unavailable, "Invalid recording row.");
                if (quoted)
                {
                    if (quote)
                    {
                        quote = false;
                        if (c == '"')
                        {
                            field.Append('"');
                            continue;
                        }
                        if (strict && c is not (',' or '\r' or '\n'))
                            throw new ToolErrorException(ToolErrorCodes.Unavailable, "Malformed quoted recording field.");
                        quoted = false; // the closing quote; c is handled below
                    }
                    else if (c == '"')
                    {
                        quote = true;
                        continue;
                    }
                    else
                    {
                        field.Append(c);
                        continue;
                    }
                }

                switch (c)
                {
                    case '"' when field.Length == 0:
                        quoted = true;
                        any = true;
                        break;
                    case ',':
                        record.Add(field.ToString());
                        field.Clear();
                        any = true;
                        break;
                    case '\r':
                        carriageReturn = strict;
                        break;
                    case '\n':
                        if (strict && !any && field.Length == 0)
                            throw new ToolErrorException(ToolErrorCodes.Unavailable, "Empty metric record.");
                        if (any || field.Length > 0)
                        {
                            record.Add(field.ToString());
                            yield return record;
                        }
                        record = [];
                        field.Clear();
                        any = false;
                        break;
                    default:
                        field.Append(c);
                        any = true;
                        break;
                }
            }
        }
        if (strict && quoted && !quote)
            throw new ToolErrorException(ToolErrorCodes.Unavailable, "Unclosed quoted recording field.");
        // The runtime always writes LF. Losing only the final digits can preserve both the
        // row count and a plausible numeric value, so strict inspection needs that terminator.
        if (strict && (any || carriageReturn || field.Length > 0))
            throw new ToolErrorException(ToolErrorCodes.Unavailable, "The final recording row is missing its line ending.");
        if (any || field.Length > 0)
        {
            record.Add(field.ToString());
            yield return record;
        }
    }

    /// <summary>A CSV field: quoted when it holds a comma, a quote or a line break.</summary>
    public static string CsvField(string value) =>
        value.AsSpan().IndexOfAny(",\"\r\n") < 0 ? value : "\"" + value.Replace("\"", "\"\"") + "\"";

    /// <summary>A finite number, else null (empty, NaN, infinite, unreadable).</summary>
    public static double? Number(string text) =>
        double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value) ? value : null;

    private static long? Long(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<long>(out var l) ? l : null;

    private static double? Double(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;
}
