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
        private bool _disposed;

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
            if (disposing && !_disposed)
            {
                _disposed = true;
                // The download ends by itself once it is canceled and nothing reads it: no thread waits for that here.
                _stop.Cancel();
                _pipe.Reader.Complete();
                _download.ContinueWith(_ => _stop.Dispose(), TaskScheduler.Default);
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
public readonly record struct MetricRow(long Step, double? T, string Name, double? Value);

/// <summary>An entry of <c>logs.jsonl</c>.</summary>
public sealed record LogRow(long? Step, double? T, string Level, string Message);

/// <summary>
/// Parsers for the recording's text files, tolerant of rows they don't understand (skipped). A recording is what a run
/// wrote or a person uploaded, so a line or a field without an end is read past and never held.
/// </summary>
public static class RecordingRows
{
    /// <summary>The longest line or field that is read, as in the runtime's own reader.</summary>
    public const int MaxTextChars = 64 * 1024;

    /// <summary>The runtime cuts a log message to this many characters.</summary>
    private const int MaxMessageRunes = 2000;

    /// <summary>The longest name that a metric has.</summary>
    private const int MaxNameRunes = 200;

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
            if (record.Count < 4 || !long.TryParse(record[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var step) ||
                IsLongerThan(record[2], MaxNameRunes))
                continue;
            yield return new MetricRow(step, Number(record[1]), record[2], Number(record[3]));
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
            if (string.IsNullOrWhiteSpace(name) || IsLongerThan(name, MaxNameRunes))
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
        await foreach (var line in LinesAsync(reader, cancellationToken))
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
                    if (IsLongerThan(message, MaxMessageRunes))
                        message = string.Concat(message.EnumerateRunes().Take(MaxMessageRunes));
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

    private static bool IsLongerThan(string text, int runes) => text.Length > runes && text.EnumerateRunes().Count() > runes;

    /// <summary>The lines of a text, without those of more than <see cref="MaxTextChars"/>.</summary>
    private static async IAsyncEnumerable<string> LinesAsync(TextReader reader, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken)
    {
        var buffer = new char[16 * 1024];
        var line = new StringBuilder();
        var tooLong = false;
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), cancellationToken)) > 0)
        {
            for (var start = 0; start < read;)
            {
                var end = Array.IndexOf(buffer, '\n', start, read - start);
                var length = (end < 0 ? read : end) - start;
                tooLong |= line.Length + length > MaxTextChars;
                if (!tooLong)
                    line.Append(buffer, start, length);
                start += length + 1;
                if (end < 0)
                    continue;
                if (!tooLong)
                    yield return line.ToString();
                line.Clear();
                tooLong = false;
            }
        }
        if (!tooLong)
            yield return line.ToString();
    }

    /// <summary>
    /// CSV records (RFC 4180: quoted fields may hold commas, quotes as <c>""</c>, and line breaks). One with a field of more
    /// than <see cref="MaxTextChars"/> is left out, and of one with more than five fields the first five are given: both can't
    /// be a row of metrics. <paramref name="strict"/> refuses the whole file instead, also for any other mistake.
    /// </summary>
    public static async IAsyncEnumerable<List<string>> CsvRecordsAsync(TextReader reader, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default, bool strict = false)
    {
        var buffer = new char[16 * 1024];
        var field = new StringBuilder();
        var record = new List<string>();
        var quoted = false;
        var quote = false; // the previous character was a quote inside a quoted field
        var any = false;
        var carriageReturn = false;
        var tooLong = false;
        int read;

        void Append(char c)
        {
            if (field.Length < MaxTextChars)
                field.Append(c);
            else
                tooLong = true;
        }

        void EndField()
        {
            if (record.Count < 5)
                record.Add(field.ToString());
            field.Clear();
        }

        while ((read = await reader.ReadAsync(buffer.AsMemory(), cancellationToken)) > 0)
        {
            for (var i = 0; i < read; i++)
            {
                var c = buffer[i];
                if (carriageReturn && c != '\n')
                    throw new ToolErrorException(ToolErrorCodes.Unavailable, "Invalid line ending in a recording row.");
                carriageReturn = false;
                if (strict && (tooLong || record.Count > 4))
                    throw new ToolErrorException(ToolErrorCodes.Unavailable, "Invalid recording row.");
                if (quoted)
                {
                    if (quote)
                    {
                        quote = false;
                        if (c == '"')
                        {
                            Append('"');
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
                        Append(c);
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
                        EndField();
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
                            EndField();
                            if (!tooLong)
                                yield return record;
                        }
                        record = [];
                        tooLong = false;
                        any = false;
                        break;
                    default:
                        Append(c);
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
            EndField();
            if (!tooLong)
                yield return record;
        }
    }

    /// <summary>A finite number, else null (empty, NaN, infinite, unreadable).</summary>
    public static double? Number(string text) =>
        double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value) ? value : null;

    private static long? Long(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<long>(out var l) ? l : null;

    private static double? Double(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;
}
