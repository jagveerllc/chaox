using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using FluentValidation;
using FluentValidation.Results;
using Jagveer.Platform.Contracts.Problems;
using Xunit;

namespace Chaox.Application.Tests.Agents;

/// <summary>
/// The recording parsers the tools read runs with (CSV with quoting, JSON lines, tolerant of rows they don't know), the
/// mapping from problems to C12 tool errors, and the access-token entity.
/// </summary>
public sealed class RecordingRowsAndErrorsTests
{
    private static async Task<List<T>> All<T>(IAsyncEnumerable<T> rows)
    {
        var list = new List<T>();
        await foreach (var row in rows)
            list.Add(row);
        return list;
    }

    [Fact]
    public async Task MetricsCsv_KeepsQuotedNamesAndNulls_AndSkipsWhatItCantRead()
    {
        var csv = "step,t,name,value\n0,0.0,x,0.1\n1,1.0,\"a, \"\"b\"\"\n2\",\n2,2.0,x,nan\nbad,row\n3,3.0,x,inf\r\n4,4,x,5";

        var rows = await All(RecordingRows.MetricsAsync(new StringReader(csv)));

        Assert.Equal([0L, 1, 2, 3, 4], rows.Select(r => r.Step).ToArray());
        Assert.Equal("a, \"b\"\n2", rows[1].Name);
        Assert.Null(rows[1].Value);
        Assert.Null(rows[2].Value);
        Assert.Null(rows[3].Value);
        Assert.Equal(5.0, rows[4].Value);
        Assert.Equal(0.0, rows[0].T);
    }

    [Fact]
    public async Task LogsJsonl_AreEntries_WithUnknownLevelsAsInfo()
    {
        var jsonl = "{\"step\":1,\"t\":0.5,\"level\":\"warn\",\"message\":\"hot\"}\n\nnot json\n{\"level\":\"loud\",\"message\":\"x\"}\n[1]\n";

        var entries = await All(RecordingRows.LogsAsync(new StringReader(jsonl)));

        Assert.Equal(2, entries.Count);
        Assert.Equal(new LogRow(1, 0.5, "warn", "hot"), entries[0]);
        Assert.Equal(new LogRow(null, null, "info", "x"), entries[1]);
    }

    /// <summary>A file without line breaks, commas or an end of its names takes no more memory than any other.</summary>
    [Fact]
    public async Task WhatNoRunWrites_IsReadPast_AndTheRestIsKept()
    {
        var longest = new string('n', 200);
        var smileys = string.Concat(Enumerable.Repeat("😀", 200));
        var endless = new string('x', RecordingRows.MaxTextChars + 1);
        var csv = $"step,t,name,value\n0,0,{endless},1\n1,1,\"{endless}\n\",1\n2,2,{longest}n,1\n3,3,{longest},1\n4,4,{smileys},1\n5,5,x,1,{endless}\n" +
            $"6,6,x,1{string.Concat(Enumerable.Repeat(",y", 100_000))}\n7,7,x,1\n8,8,{endless}";

        var records = await All(RecordingRows.CsvRecordsAsync(new StringReader(csv)));
        Assert.All(records, record => Assert.InRange(record.Count, 4, 5));
        var rows = await All(RecordingRows.MetricsAsync(new StringReader(csv)));
        Assert.Equal([(3L, longest), (4, smileys), (6, "x"), (7, "x")], rows.Select(r => (r.Step, r.Name)));
        await Assert.ThrowsAsync<ToolErrorException>(() =>
            All(RecordingRows.CsvRecordsAsync(new StringReader($"0,0,{endless},1\n"), strict: true)));

        static string Entry(int step, string message) => $"{{\"step\":{step},\"message\":\"{message}\"}}";
        var log = string.Join('\n', Entry(1, endless), Entry(2, new string('m', 2001)), Entry(3, string.Concat(Enumerable.Repeat("😀", 2001))),
            Entry(4, "short") + "\r", endless + endless, Entry(5, "last"));
        var entries = await All(RecordingRows.LogsAsync(new StringReader(log)));
        Assert.Equal([2L, 3, 4, 5], entries.Select(e => e.Step!.Value));
        Assert.Equal((2000, 4000), (entries[0].Message.Length, entries[1].Message.Length));
        Assert.Equal("last", entries[3].Message);
    }

    [Fact]
    public void Problems_BecomeToolErrors_WithLinksWhereAPersonCanAct()
    {
        const string upgrade = "https://account.example.com/billing?product=chaox";
        const string usagePage = "https://account.example.com/usage?product=chaox";
        ToolErrorException From(Exception exception) => ToolErrors.From(exception, TestAccounts.Links);

        var limit = From(new LimitReachedException(EntitlementKeys.Limits.ConcurrentCloudRuns, 2));
        Assert.Equal("limit-reached", limit.Code);
        Assert.Equal(upgrade, limit.Links["upgrade"]);
        Assert.Equal(2, (int)limit.ToJson()["detail"]!["max"]!);

        var sweep = Guid.NewGuid();
        var held = From(WorkspacePlan.NoFreeRun(1, new RunningSweep(sweep, "Boids", 1)));
        Assert.Equal("The sweep of “Boids” is using this workspace's only server run. Wait for it to finish, cancel it, or upgrade.", held.Message);
        Assert.Equal(sweep.ToString("D"), (string?)held.ToJson()["detail"]!["sweep_id"]);

        var usage = From(new UsageLimitException(links: new Dictionary<string, string> { ["usage"] = "https://account.example.com/w/team/usage" }));
        Assert.Equal("usage-limit", usage.Code);
        Assert.Equal("https://account.example.com/w/team/usage", usage.Links["usage"]);
        Assert.Equal(usagePage, From(new UsageLimitException()).Links["usage"]);

        var feature = From(new FeatureNotIncludedException("cloud"));
        Assert.Equal("feature-not-included", feature.Code);
        Assert.Equal(upgrade, feature.Links["upgrade"]);
        Assert.Equal("forbidden", From(new RuleException(403, "Viewers can't.")).Code);
        Assert.Equal("forbidden", From(new ProductNotIncludedException()).Code);
        Assert.Equal("forbidden", From(new UsageForbiddenException()).Code);
        Assert.Equal("not-found", From(new RuleException(404, "Run not found.")).Code);
        Assert.Equal("unavailable", From(new ServerRunsDisabledException()).Code);
        Assert.Equal("unavailable", From(new CheckBusyException()).Code);
        Assert.Equal("unavailable", From(new CheckTimeUsedException(TimeSpan.FromMinutes(2))).Code);
        Assert.Equal("unavailable", From(new UsageUnavailableException()).Code);
        Assert.Equal("unavailable", From(new InvalidOperationException("internal detail")).Code);
        Assert.DoesNotContain("internal detail", From(new InvalidOperationException("internal detail")).Message);
        Assert.Equal("invalid-input", From(new RuleException(400, "no")).Code);
        Assert.Equal("too-large", From(new RecordingTooLargeException("big", 1)).Code);

        var validation = From(new ValidationException([new ValidationFailure("Steps", "'Steps' must be between 1 and 1000000.")]));
        Assert.Equal("invalid-input", validation.Code);
        Assert.Equal("steps: 'Steps' must be between 1 and 1000000.", (string)validation.ToJson()["detail"]![0]!);
        var source = From(new ValidationException([new ValidationFailure("Source", "too big") { ErrorCode = "SimulationSourceTooLarge" }]));
        Assert.Equal("too-large", source.Code);
    }

    [Fact]
    public void ToolErrorJson_IsTheContractsShape()
    {
        var json = ToolResult.Error(new ToolErrorException("not-found", "No run with id r9.")).StructuredContent;

        Assert.True(JsonNode.DeepEquals(JsonNode.Parse("""{"error": {"code": "not-found", "message": "No run with id r9."}}"""), json));
    }

    [Fact]
    public void DataRequests_HaveOneCanonicalQuery_ThatParsesBack()
    {
        var request = new RunDataRequest(false, new HashSet<string> { "b,c", "a" }, 10, true, 500);

        var query = request.ToQuery();
        var parsed = RunDataRequest.Parse("metrics", "a,b%2Cc", "10", "json", "500");

        Assert.Equal("what=metrics&names=a,b%2Cc&every=10&format=json&max_rows=500", query);
        Assert.NotNull(parsed);
        Assert.Equal(query, parsed!.ToQuery());
        Assert.Equal(["a", "b,c"], parsed.Names!.Order().ToArray());
        Assert.Equal("what=logs&every=1&format=csv&max_rows=10000", new RunDataRequest(true, null, 1, false, 10_000).ToQuery());
        Assert.Null(RunDataRequest.Parse("frames", null, "1", "csv", "10"));
        Assert.Null(RunDataRequest.Parse("metrics", null, "0", "csv", "10"));
        Assert.Null(RunDataRequest.Parse("metrics", null, "1", "csv", "100001"));
        Assert.Null(RunDataRequest.Parse("metrics", null, "1", "xml", "10"));
        Assert.Null(RunDataRequest.Parse("metrics", string.Join(',', Enumerable.Range(0, 65)), "1", "csv", "10"));
    }
}
