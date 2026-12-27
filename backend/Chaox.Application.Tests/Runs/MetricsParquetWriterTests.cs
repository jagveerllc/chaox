using System.Globalization;
using System.Text;
using Chaox.Application.Runs;
using Parquet;
using Parquet.Meta;
using Parquet.Schema;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// <c>metrics.parquet</c> (C17): metrics.csv in Parquet's long format, read back with a Parquet reader; written a row
/// group at a time as the CSV streams in, to a stream that can't seek (a response body).
/// </summary>
public sealed class MetricsParquetWriterTests
{
    private sealed record Row(long Step, double T, string Name, double? Value);

    private static async Task<(List<Row> Rows, ParquetReader Reader)> ReadAsync(byte[] bytes)
    {
        var reader = await ParquetReader.CreateAsync(new MemoryStream(bytes));
        var fields = reader.Schema.DataFields;
        var rows = new List<Row>();
        for (var g = 0; g < reader.RowGroupCount; g++)
        {
            using var group = reader.OpenRowGroupReader(g);
            var n = (int)group.RowCount;
            var steps = new long[n];
            var times = new double[n];
            var names = new string[n];
            var values = new double?[n];
            await group.ReadAsync<long>(fields[0], steps);
            await group.ReadAsync<double>(fields[1], times);
            await group.ReadAsync(fields[2], names);
            await group.ReadAsync<double>(fields[3], values);
            for (var i = 0; i < n; i++)
                rows.Add(new Row(steps[i], times[i], names[i], values[i]));
        }
        return (rows, reader);
    }

    private static async Task<byte[]> WriteAsync(string csv, int rowGroupRows = MetricsParquetWriter.RowGroupRows)
    {
        var output = new ForwardOnlyStream();
        await MetricsParquetWriter.WriteAsync(new StringReader(csv), output, CancellationToken.None, rowGroupRows);
        return output.ToArray();
    }

    [Fact]
    public async Task TheCsv_RoundTrips_InTheLongFormat()
    {
        var csv = "step,t,name,value\n" +
                  "0,0,infected,1\n0,0,\"mean, speed\",0.5\n" +
                  "1,0.1,infected,\n" + // no value: null
                  "1,0.1,\"mean, speed\",NaN\n" + // not finite: null, as everywhere
                  "2,0.2,infected,3.25\n2,0.2,\"mean, speed\",-1e-300\n";

        var (rows, reader) = await ReadAsync(await WriteAsync(csv));

        Assert.Equal(
            [
                new Row(0, 0, "infected", 1), new Row(0, 0, "mean, speed", 0.5),
                new Row(1, 0.1, "infected", null), new Row(1, 0.1, "mean, speed", null),
                new Row(2, 0.2, "infected", 3.25), new Row(2, 0.2, "mean, speed", -1e-300)
            ],
            rows);
        var fields = reader.Schema.DataFields;
        Assert.Equal(["step", "t", "name", "value"], fields.Select(f => f.Name));
        // As other readers (Arrow, pandas, DuckDB) see it: int64, double, a UTF-8 string, an optional double.
        var schema = reader.Metadata!.Schema.Skip(1).ToList();
        Assert.Equal([Parquet.Meta.Type.INT64, Parquet.Meta.Type.DOUBLE, Parquet.Meta.Type.BYTE_ARRAY, Parquet.Meta.Type.DOUBLE],
            schema.Select(e => e.Type!.Value));
        Assert.NotNull(schema[2].LogicalType?.STRING);
        Assert.Equal(
            [FieldRepetitionType.REQUIRED, FieldRepetitionType.REQUIRED, FieldRepetitionType.REQUIRED, FieldRepetitionType.OPTIONAL],
            schema.Select(e => e.RepetitionType!.Value));
    }

    [Fact]
    public async Task Names_AreDictionaryEncoded_AndColumnsCompressed()
    {
        var csv = new StringBuilder("step,t,name,value\n");
        for (var step = 0; step < 2000; step++)
            foreach (var name in new[] { "S", "I", "R" })
                csv.Append(CultureInfo.InvariantCulture, $"{step},{step * 0.1},{name},{step}\n");

        var (_, reader) = await ReadAsync(await WriteAsync(csv.ToString()));

        var columns = reader.Metadata!.RowGroups[0].Columns;
        Assert.Contains(columns[2].MetaData!.Encodings, e => e is Parquet.Meta.Encoding.RLE_DICTIONARY or Parquet.Meta.Encoding.PLAIN_DICTIONARY);
        Assert.All(columns, c => Assert.Equal(CompressionCodec.SNAPPY, c.MetaData!.Codec));
    }

    [Fact]
    public async Task RowGroups_AreWrittenAsTheCsvIsRead()
    {
        var csv = "step,t,name,value\n" + string.Concat(Enumerable.Range(0, 10).Select(i => $"{i},{i},x,{i}\n"));

        var (rows, reader) = await ReadAsync(await WriteAsync(csv, rowGroupRows: 3));

        Assert.Equal(4, reader.RowGroupCount);
        Assert.Equal(Enumerable.Range(0, 10).Select(i => (long)i), rows.Select(r => r.Step));
    }

    [Fact]
    public async Task AnEmptyCsv_IsAnEmptyParquetFile()
    {
        foreach (var csv in new[] { "step,t,name,value\n", "" })
        {
            var (rows, reader) = await ReadAsync(await WriteAsync(csv));
            Assert.Empty(rows);
            Assert.Equal(4, reader.Schema.DataFields.Length);
        }
    }

    [Fact]
    public async Task RowsItCantRead_AreSkipped()
    {
        var csv = "step,t,name,value\nx,0,a,1\n1,,a,1\n2,0.2,a\n3,0.3,a,7\n4.5,0.4,a,1\n";

        var (rows, _) = await ReadAsync(await WriteAsync(csv));

        Assert.Equal([new Row(3, 0.3, "a", 7)], rows);
    }

    [Fact]
    public async Task ANewNameOnEachRow_MakesSmallerRowGroups()
    {
        var csv = "step,t,name,value\n" + string.Concat(Enumerable.Range(0, 25_000).Select(i => $"{i},{i},{i.ToString().PadLeft(200, 'n')},{i}\n"));

        var (rows, reader) = await ReadAsync(await WriteAsync(csv));

        Assert.Equal(3, reader.RowGroupCount);
        Assert.Equal(25_000, rows.Count);
        Assert.Equal("24999".PadLeft(200, 'n'), rows[^1].Name);
    }

    [Fact]
    public async Task AMillionRows_StreamThrough_ARowGroupAtATime()
    {
        const int total = 1_000_000;
        var csv = new GeneratedCsv(total);
        var output = new ForwardOnlyStream { OnWrite = () => csv.Produced };

        var written = await MetricsParquetWriter.WriteAsync(csv, output, CancellationToken.None);

        Assert.Equal(total, written);
        // Bytes went out long before the CSV ended: the first row group as soon as its rows were read.
        Assert.InRange(output.RowsReadAtFirstWrite, MetricsParquetWriter.RowGroupRows, MetricsParquetWriter.RowGroupRows + 2000);
        Assert.Equal(total / MetricsParquetWriter.RowGroupRows + 1, output.Writes); // a write per row group, and the footer
        var reader = await ParquetReader.CreateAsync(new MemoryStream(output.ToArray()));
        Assert.Equal(total / MetricsParquetWriter.RowGroupRows, reader.RowGroupCount);
        Assert.Equal(total, reader.Metadata!.NumRows);
        using var last = reader.OpenRowGroupReader(reader.RowGroupCount - 1);
        var steps = new long[last.RowCount];
        await last.ReadAsync<long>(reader.Schema.DataFields[0], steps);
        Assert.Equal((total - 1) / 4, steps[^1]);
    }

    [Fact]
    public async Task ItStops_WhenCancelled()
    {
        using var cancel = new CancellationTokenSource();
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            MetricsParquetWriter.WriteAsync(new GeneratedCsv(10), new ForwardOnlyStream(), cancel.Token));
    }

    /// <summary>A metrics.csv of <c>rows</c> rows (four metrics per step), made as it is read, never held whole.</summary>
    private sealed class GeneratedCsv(int rows) : TextReader
    {
        private string _pending = "step,t,name,value\n";
        private int _offset;
        public int Produced { get; private set; }

        public override int Read(char[] buffer, int index, int count)
        {
            var written = 0;
            while (written < count)
            {
                if (_offset == _pending.Length)
                {
                    if (Produced == rows)
                        break;
                    var step = Produced / 4;
                    _pending = string.Create(CultureInfo.InvariantCulture,
                        $"{step},{step * 0.01},metric {Produced % 4},{(Produced % 7 == 0 ? "" : (Produced * 0.5).ToString(CultureInfo.InvariantCulture))}\n");
                    _offset = 0;
                    Produced++;
                }
                var n = Math.Min(count - written, _pending.Length - _offset);
                _pending.CopyTo(_offset, buffer, index + written, n);
                _offset += n;
                written += n;
            }
            return written;
        }

        public override ValueTask<int> ReadAsync(Memory<char> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var array = new char[buffer.Length];
            var n = Read(array, 0, array.Length);
            array.AsMemory(0, n).CopyTo(buffer);
            return ValueTask.FromResult(n);
        }
    }

    /// <summary>
    /// A stream like a response body: written forward only, and asynchronously only (Kestrel refuses synchronous I/O).
    /// It notes when data first arrives.
    /// </summary>
    private sealed class ForwardOnlyStream : Stream
    {
        private readonly MemoryStream _bytes = new();
        public Func<int>? OnWrite { get; init; }
        /// <summary>The CSV rows read when the first bytes were written.</summary>
        public int RowsReadAtFirstWrite { get; private set; }
        public int Writes { get; private set; }

        public byte[] ToArray() => _bytes.ToArray();

        public override void Write(byte[] buffer, int offset, int count) =>
            throw new InvalidOperationException("Synchronous operations are disallowed.");

        public override void Write(ReadOnlySpan<byte> buffer) =>
            throw new InvalidOperationException("Synchronous operations are disallowed.");

        private void Append(ReadOnlySpan<byte> buffer)
        {
            if (Writes++ == 0)
                RowsReadAtFirstWrite = OnWrite?.Invoke() ?? 0;
            _bytes.Write(buffer);
        }

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Yield();
            Append(buffer.Span);
        }

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new InvalidOperationException("Synchronous operations are disallowed.");
        public override Task FlushAsync(CancellationToken cancellationToken) => Task.CompletedTask;
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }
}
