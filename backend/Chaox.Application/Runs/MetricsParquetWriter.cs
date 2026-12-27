using Chaox.Application.Agents;
using Parquet;
using Parquet.Schema;

namespace Chaox.Application.Runs;

/// <summary>
/// <c>metrics.parquet</c> (CONTRACTS C17): a run's <c>metrics.csv</c> as Apache Parquet, generated when it is asked for
/// and never stored. The long format of the CSV, one row per metric per step: <c>step</c> int64, <c>t</c> double,
/// <c>name</c> string (dictionary-encoded: a run has at most 64 metrics), <c>value</c> double, null where the CSV has
/// none. Snappy-compressed, as pandas, Polars, DuckDB and Arrow read by default.
/// </summary>
/// <remarks>
/// Rows are read from the CSV as it streams in and written a row group at a time, so memory stays at one row group
/// (<see cref="RowGroupRows"/> rows, a few MB) whatever the size of the run: C1 allows 5 million metric rows. A file with
/// a new name on each row, which no run writes, gets smaller groups (<see cref="MaxNewNameChars"/>). Rows the
/// CSV reader doesn't understand, or without a time, are skipped, as <see cref="RecordingRows"/> does everywhere.
/// </remarks>
public static class MetricsParquetWriter
{
    /// <summary>The IANA media type of Parquet.</summary>
    public const string ContentType = "application/vnd.apache.parquet";

    /// <summary>Rows per row group: large enough for readers to scan fast, small enough to bound memory.</summary>
    public const int RowGroupRows = 100_000;

    /// <summary>The characters of names not seen before that a row group holds at most.</summary>
    private const int MaxNewNameChars = 2_000_000;

    private static readonly DataField<long> Step = new("step");
    private static readonly DataField<double> T = new("t");
    private static readonly DataField<string> Name = new("name", false);
    private static readonly DataField<double?> Value = new("value");

    public static readonly ParquetSchema Schema = new(Step, T, Name, Value);

    /// <summary>
    /// Writes the rows of <paramref name="csv"/> (<c>metrics.csv</c>) to <paramref name="output"/> as Parquet; returns how
    /// many it wrote. <paramref name="output"/> only needs to be writable (an HTTP response body).
    /// </summary>
    public static async Task<long> WriteAsync(
        TextReader csv, Stream output, CancellationToken cancellationToken, int rowGroupRows = RowGroupRows)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(rowGroupRows, 1);
        var options = new ParquetOptions { CompressionMethod = CompressionMethod.Snappy };
        options.ColumnEncodingHints[Name.Path.ToString()] = EncodingHint.Dictionary;

        var steps = new long[rowGroupRows];
        var times = new double[rowGroupRows];
        var names = new string[rowGroupRows];
        var values = new double?[rowGroupRows];
        // Metric names repeat on every row: one string per name, not one per row.
        var interned = new Dictionary<string, string>(StringComparer.Ordinal);
        var newNameChars = 0;
        var count = 0;
        long total = 0;

        var buffered = new BufferedOutput(output);
        await using (var writer = await ParquetWriter.CreateAsync(Schema, buffered, options, append: false, cancellationToken))
        {
            async Task FlushAsync()
            {
                if (count == 0)
                    return;
                using (var group = writer.CreateRowGroup())
                {
                    await group.WriteAsync<long>(Step, steps.AsMemory(0, count), cancellationToken: cancellationToken);
                    await group.WriteAsync<double>(T, times.AsMemory(0, count), cancellationToken: cancellationToken);
                    await group.WriteAsync(Name, new ArraySegment<string>(names, 0, count));
                    await group.WriteAsync<double>(Value, values.AsMemory(0, count), cancellationToken: cancellationToken);
                    group.CompleteValidate();
                }
                await buffered.DrainAsync(cancellationToken);
                total += count;
                count = 0;
                newNameChars = 0;
            }

            await foreach (var row in RecordingRows.MetricsAsync(csv, cancellationToken))
            {
                if (row.T is not { } t)
                    continue;
                if (!interned.TryGetValue(row.Name, out var name))
                {
                    // A pathological file with endless names keeps the table from growing without bound.
                    name = row.Name;
                    newNameChars += name.Length;
                    if (interned.Count < 4096)
                        interned[name] = name;
                }
                steps[count] = row.Step;
                times[count] = t;
                names[count] = name;
                values[count] = row.Value;
                if (++count == rowGroupRows || newNameChars > MaxNewNameChars)
                    await FlushAsync();
            }
            await FlushAsync();
        }
        // The footer, written when the writer was disposed.
        await buffered.DrainAsync(cancellationToken);
        return total;
    }

    /// <summary>
    /// The writer's way to a response body. Parquet.Net writes some parts synchronously (page headers, the footer),
    /// which a response body refuses, so writes go to a buffer that is drained asynchronously after each row group and
    /// at the end: it holds one row group's encoded bytes at most. It also counts the bytes, so it can say where it is
    /// (the writer asks, for the column chunk offsets), which a response body can't.
    /// </summary>
    private sealed class BufferedOutput(Stream inner) : Stream
    {
        private readonly MemoryStream _buffer = new();
        private long _drained;

        public async Task DrainAsync(CancellationToken cancellationToken)
        {
            var length = (int)_buffer.Length;
            if (length == 0)
                return;
            await inner.WriteAsync(_buffer.GetBuffer().AsMemory(0, length), cancellationToken);
            _drained += length;
            _buffer.SetLength(0);
        }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => Position;

        public override long Position
        {
            get => _drained + _buffer.Length;
            set => throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count) => _buffer.Write(buffer, offset, count);
        public override void Write(ReadOnlySpan<byte> buffer) => _buffer.Write(buffer);

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            _buffer.Write(buffer.Span);
            return ValueTask.CompletedTask;
        }

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            _buffer.Write(buffer, offset, count);
            return Task.CompletedTask;
        }

        // Drained by DrainAsync only: a flush in between has nowhere synchronous to go.
        public override void Flush() { }
        public override Task FlushAsync(CancellationToken cancellationToken) => Task.CompletedTask;
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            // The inner stream belongs to the caller (the response body).
            if (disposing)
                _buffer.Dispose();
            base.Dispose(disposing);
        }
    }
}
