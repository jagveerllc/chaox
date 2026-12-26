using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Sweeps;
using Xunit;

namespace Chaox.Application.Tests.Agents;

/// <summary>
/// The text content's pieces (C12): fences that their content can't close, and swept values printed with the digits
/// that tell them apart, as <c>chaox mcp</c> prints them (<c>runtime/tests/test_mcp_sweeps.py</c>).
/// </summary>
public sealed class ToolTextTests
{
    [Fact]
    public void Fenced_IsLongerThanAnyRunOfBackticksInTheText()
    {
        Assert.Equal("```python\nx = 1\n```", ToolText.Fenced("x = 1\n\n", "python"));
        Assert.Equal("`````text\na ```` b\n`````", ToolText.Fenced("a ```` b", "text"));
        Assert.Equal("```text\na\nb\n```", ToolText.Fenced("a\r\nb\r\n", "text"));
    }

    [Fact]
    public void SweptValues_PrintWithTheDigitsThatTellThemApart()
    {
        var points = Points("""{"rate": {"from": 0.1, "to": 0.9, "count": 4}, "n": [1, 2]}""");
        var param = ToolText.ParamFormatter(points);

        // The result keeps the exact values; the text rounds them for reading.
        Assert.Equal(0.366666666667, points[2]["rate"]!.GetValue<double>());
        Assert.Equal(["0.1", "0.367", "0.633", "0.9"], points.Where((_, i) => i % 2 == 0).Select(p => param("rate", p["rate"])));
        Assert.Equal("2", param("n", JsonValue.Create(2)));
        Assert.Equal("\"grid\"", param("layout", JsonValue.Create("grid")));
        Assert.Equal("true", param("wrap", JsonValue.Create(true)));

        var close = ToolText.ParamFormatter([new JsonObject { ["speed"] = 1.0 }, new JsonObject { ["speed"] = 1.00001 }, new JsonObject { ["speed"] = 1.00002 }]);
        Assert.Equal(["1", "1.00001", "1.00002"], new[] { 1.0, 1.00001, 1.00002 }.Select(v => close("speed", JsonValue.Create(v))));
        Assert.Equal("1.5e-05", ToolText.ParamFormatter([new JsonObject { ["rate"] = 1.5e-05 }])("rate", JsonValue.Create(1.5e-05)));
        Assert.Equal("1.23e+20", ToolText.FormatNumber(1.234e20 + 0.5e17, 3));
    }

    [Fact]
    public void SweepText_RoundsARangesValues_AndSaysWhenAPointHasNoValuesYet()
    {
        var spec = SweepSpec.Parse(JsonNode.Parse("""{"axes": {"rate": {"from": 0.1, "to": 2, "count": 10}}}""")!.AsObject(), null, null, null);
        var table = SweepTables.Build(spec, [], []);
        var result = new JsonObject
        {
            ["sweep_id"] = "s1", ["status"] = "running", ["done"] = 0, ["total"] = 10, ["failed"] = 0, ["running"] = 2,
            ["points"] = SweepTables.PointAggregates(table)
        };

        var text = ChaoxTools.SweepText(result, table);

        Assert.Contains("\n  rate=0.311 (n=0): no values", text);
        Assert.DoesNotContain("0.311111", text);
    }

    private static List<JsonObject> Points(string axes) =>
        SweepSpec.Parse(JsonNode.Parse($$"""{"axes": {{axes}}}""")!.AsObject(), null, null, null).Points().ToList();
}
