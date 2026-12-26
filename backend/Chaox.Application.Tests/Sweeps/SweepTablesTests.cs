using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Xunit;

namespace Chaox.Application.Tests.Sweeps;

/// <summary>
/// A sweep's results: a row per run, and per point the mean, sample standard deviation, min and max over the seeds of
/// comparable completed runs, per column only their finite values; and the CSV tables.
/// </summary>
public sealed class SweepTablesTests
{
    [Fact]
    public async Task ColumnIdentitiesSurviveFlatteningAndCsv()
    {
        var values = SweepTables.RunValues("""{"peak":42,"x.y":9,"x":{"y":3}}""",
            new Dictionary<string, double?> { ["summary.peak"] = 7, ["metric.summary.peak"] = 11, ["n"] = 6, ["status"] = 1 });
        Assert.Equal(42, values["summary.peak"]!.GetValue<double>());
        Assert.Equal(7, values["metric.summary.peak"]!.GetValue<double>());
        Assert.Equal(11, values["metric.metric.summary.peak"]!.GetValue<double>());
        Assert.Equal(3, values["summary.x.y"]!.GetValue<double>());
        Assert.Equal(9, values["summary.x\\.y"]!.GetValue<double>());
        var table = Table(Spec("""{"axes":{"beta":[0.1],"n":[100]},"seeds":3}"""),
            Run(0, RunStatus.Completed, values.ToJsonString()));
        Assert.StartsWith("point,n,beta,param.n,", (await CsvAsync(table, points: true)));
        var header = (await CsvAsync(table, points: false)).Split('\n')[0].Split(',');
        Assert.Contains("value.status", header);
        Assert.Contains("value.n", header);
        Assert.Equal(header.Length, header.Distinct().Count());
    }

    [Fact]
    public void SmallTermsSurviveCancellationInBothOrders()
    {
        Assert.Equal(1.0 / 3, SweepTables.Stats([1e16, 1, -1e16])["mean"]!.GetValue<double>());
        Assert.Equal(1.0 / 3, SweepTables.Stats([-1e16, 1, 1e16])["mean"]!.GetValue<double>());
    }

    private static readonly Guid SweepId = Guid.NewGuid();

    private static SweepSpec Spec(string json = """{"axes": {"rate": [0.1, 0.2]}, "seeds": 3, "metrics": ["infected"]}""") =>
        SweepSpec.Parse(JsonNode.Parse(json)!.AsObject(), null, null, null);

    private static (SweepChild Child, SweepResult? Result) Run(int index, RunStatus status, string? values = null)
    {
        var id = Guid.NewGuid();
        return (new SweepChild(index, id, status), status.IsTerminal() ? new SweepResult(SweepId, index, id, status, values ?? "{}") : null);
    }

    /// <summary>A completed run's values with its end: all ten steps, as the others of its sweep.</summary>
    private static string Full(string values, int reached = 10, double dt = 0.1) =>
        new SweepHorizon(10, reached, dt).Store(JsonNode.Parse(values)!.AsObject()).ToJsonString();

    private static SweepTable Table(SweepSpec spec, params (SweepChild Child, SweepResult? Result)[] runs) =>
        SweepTables.Build(spec, runs.Select(r => r.Child).ToList(), runs.Select(r => r.Result).OfType<SweepResult>().ToList());

    [Fact]
    public void ThePerPointStats_CountOnlyRunsWithAResult_AndTheirFiniteValues()
    {
        var spec = Spec();
        var table = Table(spec,
            Run(0, RunStatus.Completed, Full("""{"infected": 10, "summary.peak": 4}""")),
            Run(2, RunStatus.Completed, Full("""{"infected": 14, "summary.peak": null}""")),
            Run(4, RunStatus.TimeLimit, """{"infected": 12}"""),
            Run(1, RunStatus.Failed, """{"infected": 1000}"""),
            Run(3, RunStatus.Running));

        var points = SweepTables.PointAggregates(table);
        var first = points[0]!;
        Assert.Equal(2, first["n"]!.GetValue<int>());
        Assert.Equal(1, first["coverage"]!["time_limit"]!.GetValue<int>());
        Assert.Equal("common", first["coverage"]!["horizon"]!.GetValue<string>());
        Assert.Equal("""{"n":2,"mean":12,"std":2.8284271247461903,"min":10,"max":14}""", first["metrics"]!["infected"]!.ToJsonString());
        Assert.Equal("""{"n":1,"mean":4,"std":null,"min":4,"max":4}""", first["metrics"]!["summary.peak"]!.ToJsonString());
        // The second point: a failed run's values don't count, a running one has none.
        Assert.Equal(0, points[1]!["n"]!.GetValue<int>());
        Assert.Equal("""{"n":0,"mean":null,"std":null,"min":null,"max":null}""", points[1]!["metrics"]!["infected"]!.ToJsonString());
        Assert.Equal("""{"rate":0.2}""", points[1]!["params"]!.ToJsonString());
    }

    [Fact]
    public async Task TimeLimitsEarlyStopsAndUnverifiedRows_DoNotSkewComparableRuns()
    {
        var table = Table(Spec(),
            Run(0, RunStatus.Completed, Full("""{"__chaox_horizon": 3}""")),
            Run(2, RunStatus.TimeLimit, Full("""{"__chaox_horizon": 5}""")),
            Run(4, RunStatus.Completed, Full("""{"__chaox_horizon": 90}""", reached: 9)),
            Run(1, RunStatus.Completed, """{"__chaox_horizon":1}"""));
        Assert.Equal(["__chaox_horizon"], table.Columns);
        var points = SweepTables.PointAggregates(table);
        Assert.Equal("""{"n":1,"mean":3,"std":null,"min":3,"max":3}""", points[0]!["metrics"]!["__chaox_horizon"]!.ToJsonString());
        Assert.Equal(2, points[0]!["coverage"]!["excluded"]!.GetValue<int>());
        Assert.Equal(0, points[1]!["n"]!.GetValue<int>());
        Assert.Equal(["common", "unknown", "incomplete", "short"], table.Rows.Select(row => row.Eligibility));
        Assert.Contains(",time_limit,", (await CsvAsync(table, points: false)));
        Assert.Contains(",90\n", (await CsvAsync(table, points: false)));
    }

    [Fact]
    public void MixedFullHorizons_AreNotPooled_EvenBeyondAnAgentPage()
    {
        var table = Table(Spec(),
            Run(0, RunStatus.Completed, Full("""{"x": 10}""")),
            Run(1, RunStatus.Completed, Full("""{"x": 12}""", dt: 0.2)));
        var point = SweepTables.PointAggregates(table, 1)[0]!;
        Assert.Equal("mixed", point["coverage"]!["horizon"]!.GetValue<string>());
        Assert.Equal(0, point["n"]!.GetValue<int>());
        Assert.Null(point["metrics"]!["x"]!["mean"]);
    }

    [Fact]
    public void FiniteStats_AvoidFloatingPointOverflow()
    {
        Assert.Equal(1e308, SweepTables.Stats([1e308, 1e308])["mean"]!.GetValue<double>());
        Assert.Equal(Math.Sqrt(2) * 1e200, SweepTables.Stats([1e200, -1e200])["std"]!.GetValue<double>());
    }

    [Fact]
    public void UnrecordedCompletedChildren_DoNotCount()
    {
        var child = Run(0, RunStatus.Completed).Child;
        var point = SweepTables.PointAggregates(SweepTables.Build(Spec(), [child], []))[0]!;
        Assert.Equal(0, point["n"]!.GetValue<int>());
        Assert.Equal(1, point["coverage"]!["excluded"]!.GetValue<int>());
    }

    [Fact]
    public async Task Rows_AreEveryRunStarted_InIndexOrder_WithTheirRunIds()
    {
        var spec = Spec();
        var running = Run(3, RunStatus.Running);
        var table = Table(spec, running, Run(0, RunStatus.Completed, """{"infected": 10}"""));

        var rows = JsonNode.Parse(await WrittenAsync(s => SweepTables.WriteJsonAsync(table, points: false, s, CancellationToken.None)))!["rows"]!.AsArray();
        Assert.Equal(2, rows.Count);
        Assert.Equal("""{"point":1,"seed":2,"status":"running","runId":"{{id}}","params":{"rate":0.2},"values":{}}""".Replace("{{id}}", running.Child.RunId.ToString()),
            rows[1]!.ToJsonString());
        Assert.Equal("completed", rows[0]!["status"]!.GetValue<string>());
        Assert.Equal(1, rows[0]!["seed"]!.GetValue<long>());
    }

    [Fact]
    public void Columns_PutTheSpecsMetricsFirst_ThenTheSummary_ThenOtherMetrics()
    {
        var table = Table(Spec(), Run(0, RunStatus.Completed, """{"zeta": 1, "summary.b": 2, "summary.a": 3, "infected": 4, "alpha": 5}"""));

        Assert.Equal(["infected", "summary.a", "summary.b", "alpha", "zeta"], table.Columns);
    }

    [Fact]
    public void ARunsValues_AreItsSummaryNumbersFlattened_AndItsMetricsLastValues()
    {
        var values = SweepTables.RunValues(
            """{"peak": 4.5, "ok": true, "label": "x", "list": [1, 2], "nested": {"a": 1, "deeper": {"b": 2}}}""",
            new Dictionary<string, double?> { ["infected"] = 30, ["gone"] = null, ["bad"] = double.NaN });

        Assert.Equal("""{"summary.peak":4.5,"summary.nested.a":1,"summary.nested.deeper.b":2,"infected":30,"gone":null,"bad":null}""",
            values.ToJsonString());
    }

    [Fact]
    public void ASummary_GivesAtMostAHundredValues()
    {
        var summary = new JsonObject();
        for (var i = 0; i < 500; i++)
            summary[$"k{i}"] = i;

        Assert.Equal(SweepTables.MaxSummaryValues, SweepTables.RunValues(summary.ToJsonString(), new Dictionary<string, double?>()).Count);
    }

    [Fact]
    public async Task TheRunsCsv_HasRunIds_ParameterColumns_AndEmptyCellsForMissingValues()
    {
        var spec = Spec("""{"axes": {"rate": [0.1, 0.2], "layout": ["a,b", "=cmd()"]}, "seeds": 1}""");
        var done = Run(0, RunStatus.Completed, """{"x": 1.5}""");
        var going = Run(3, RunStatus.Queued);
        var table = Table(spec, done, going);

        var csv = (await CsvAsync(table, points: false)).Split('\n');
        Assert.Equal("point,seed,status,run_id,rate,layout,x", csv[0]);
        Assert.Equal($"0,1,completed,{done.Child.RunId},0.1,\"a,b\",1.5", csv[1]);
        // Text that would start a spreadsheet formula is defused.
        Assert.Equal($"3,1,queued,{going.Child.RunId},0.2,'=cmd(),", csv[2]);
    }

    [Fact]
    public async Task ThePointsCsv_HasFourStatsPerColumn()
    {
        var table = Table(Spec(), Run(0, RunStatus.Completed, Full("""{"infected": 10}""")), Run(2, RunStatus.Completed, Full("""{"infected": 12}""")));

        var csv = (await CsvAsync(table, points: true)).Split('\n');
        Assert.Equal("point,n,rate,infected.mean,infected.std,infected.min,infected.max", csv[0]);
        Assert.StartsWith("0,2,0.1,11,1.4142135623730951,10,12", csv[1]);
        Assert.Equal("1,0,0.2,,,,", csv[2]);
    }

    [Theory]
    [InlineData("plain", "plain")]
    [InlineData("a,b", "\"a,b\"")]
    [InlineData("a\"b", "\"a\"\"b\"")]
    [InlineData("+1", "'+1")]
    [InlineData("-x", "'-x")]
    [InlineData("@a", "'@a")]
    [InlineData("line\nbreak", "\"line\nbreak\"")]
    public void TextCells_AreQuoted_AndFormulasDefused(string text, string cell)
    {
        Assert.Equal(cell, Csv.Text(text));
    }

    [Fact]
    public void PointAggregates_CanBeCut()
    {
        var spec = Spec("""{"axes": {"rate": {"from": 0, "to": 1, "count": 300}}}""");
        var table = Table(spec);

        Assert.Equal(200, SweepTables.PointAggregates(table, 200).Count);
        Assert.Equal(300, SweepTables.PointAggregates(table).Count);
    }

    [Fact]
    public async Task ManyResults_AreWrittenWhole()
    {
        var spec = Spec("""{"axes": {"rate": {"from": 0, "to": 1, "count": 1000}, "layout": ["a,b", "é"]}, "seeds": 2, "metrics": ["infected"]}""");
        var runs = Enumerable.Range(0, spec.Total)
            .Select(i => Run(i, i % 7 == 0 ? RunStatus.Failed : RunStatus.Completed, $$"""{"infected": {{i}}, "summary.peak": {{i % 13}}.5, "note": "ü"}"""))
            .ToArray();
        var table = Table(spec, runs);
        var columns = new JsonArray(table.Columns.Select(c => (JsonNode?)JsonValue.Create(c)).ToArray());

        var rows = JsonNode.Parse(await WrittenAsync(s => SweepTables.WriteJsonAsync(table, points: false, s, CancellationToken.None)))!;
        Assert.Equal(columns.ToJsonString(), rows["columns"]!.ToJsonString());
        Assert.Equal(runs.Select(r => r.Child.RunId.ToString()), rows["rows"]!.AsArray().Select(r => (string)r!["runId"]!));
        Assert.Equal(new JsonObject { ["columns"] = columns.DeepClone(), ["points"] = SweepTables.PointAggregates(table) }.ToJsonString(),
            await WrittenAsync(s => SweepTables.WriteJsonAsync(table, points: true, s, CancellationToken.None)));
        Assert.Equal(1 + spec.Total, (await CsvAsync(table, points: false)).Count(c => c == '\n'));
        Assert.Equal(1 + spec.Total / 2, (await CsvAsync(table, points: true)).Count(c => c == '\n'));
    }

    [Fact]
    public async Task AStreamedTable_StopsWhenItsReaderGoes()
    {
        var spec = Spec("""{"axes": {"rate": {"from": 0, "to": 1, "count": 1000}}, "seeds": 5}""");
        var table = Table(spec, Enumerable.Range(0, spec.Total).Select(i => Run(i, RunStatus.Completed, """{"x": 1}""")).ToArray());
        using var gone = new CancellationTokenSource();
        await gone.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => SweepTables.WriteCsvAsync(table, points: false, Stream.Null, gone.Token));
    }

    private static Task<string> CsvAsync(SweepTable table, bool points) =>
        WrittenAsync(s => SweepTables.WriteCsvAsync(table, points, s, CancellationToken.None));

    private static async Task<string> WrittenAsync(Func<Stream, Task> write)
    {
        using var stream = new MemoryStream();
        await write(stream);
        var bytes = stream.ToArray();
        // UTF-8 without a byte order mark.
        Assert.False(bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF);
        return System.Text.Encoding.UTF8.GetString(bytes);
    }
}
