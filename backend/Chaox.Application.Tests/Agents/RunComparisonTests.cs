using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Xunit;

namespace Chaox.Application.Tests.Agents;

/// <summary>
/// <c>compare_runs</c>' rules as <c>chaox mcp</c> applies them (<c>runtime/tests/test_mcp.py</c>,
/// <c>test_compare_picks_points_and_compares_params_as_json</c>): the points picked and JSON equality of parameters.
/// </summary>
public sealed class RunComparisonTests
{
    [Fact]
    public void PickPoints_KeepsFirstAndLast_EvenlySpaced_HalfToEven()
    {
        var points = new JsonArray(Enumerable.Range(0, 100).Select(i => (JsonNode?)new JsonArray(i, (double)i)).ToArray());

        Assert.Equal(100, RunComparison.PickPoints(points, 100).Count);
        Assert.Empty(RunComparison.PickPoints(points, 0));
        Assert.Equal("[[99,99]]", RunComparison.PickPoints(points, 1).ToJsonString());
        // round(i * 99 / 3): 0, 33, 66, 99.
        Assert.Equal("[[0,0],[33,33],[66,66],[99,99]]", RunComparison.PickPoints(points, 4).ToJsonString());
        Assert.Empty(RunComparison.PickPoints(null, 20));
    }

    [Fact]
    public void Compare_SplitsParams_AsJson_AndKeepsMetricsInRunOrder()
    {
        var runs = new[]
        {
            JsonNode.Parse("""{"run_id": "a", "params": {"n": 1, "flag": true, "mode": "x"}, "metrics": {}}""")!.AsObject(),
            JsonNode.Parse("""{"run_id": "b", "params": {"n": 1.0, "flag": 1, "extra": 2}, "changes": [{"step": 9, "params": {"n": 2}}], "metrics": {"m": {"last": 1}}}""")!.AsObject()
        };

        var (result, text) = RunComparison.Compare(runs, null, 20);

        Assert.Equal("""{"n":1}""", result["same_params"]!.ToJsonString());
        Assert.Equal("""{"extra":[null,2],"flag":[true,1],"mode":["x",null]}""", result["params"]!.ToJsonString());
        Assert.False(result["runs"]![0]!.AsObject().ContainsKey("changes"));
        Assert.Equal("""[{"step":9,"params":{"n":2}}]""", result["runs"]![1]!["changes"]!.ToJsonString());
        Assert.Equal("[null,1]", result["metrics"]!["m"]!["last"]!.ToJsonString());
        Assert.Equal("[null,[]]", result["metrics"]!["m"]!["points"]!.ToJsonString());
        Assert.Contains("Parameters that differ: extra, flag, mode.", text);
        Assert.Equal("b", RunComparison.Duplicate(["a", "b", "c", "b"]));
        Assert.Null(RunComparison.Duplicate(["a", "b"]));
    }
}
