using System.Text.Json;
using Chaox.Application.Simulations;
using Chaox.Domain.Simulations;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

/// <summary>
/// A version's parameter schema: C1 ParamJSON, checked and normalized; how saves and checks change it; and the starter.
/// </summary>
public sealed class ParamsSchemaTests
{
    private static string? Normalize(string json, out string? error) =>
        ParamsSchema.Normalize(JsonDocument.Parse(json).RootElement, out error);

    [Fact]
    public void AValidSchema_IsNormalized_ToKnownKeysInOrder_WithoutNulls()
    {
        var normalized = Normalize("""
            [
              {"unit": "m", "kind": "number", "name": "radius", "default": 8.0, "min": 1, "max": 30.5, "help": null, "live": true, "future": 1},
              {"name": "n", "kind": "integer", "default": 300.0, "min": 10, "max": 5000, "step": 10, "help": "Number of boids"},
              {"name": "wrap", "kind": "boolean", "default": true, "live": false},
              {"name": "layout", "kind": "choice", "default": "grid", "options": ["random", "grid"]},
              {"name": "größe", "kind": "choice", "default": 2, "options": [1, 2, 2.5, true]}
            ]
            """, out var error);

        Assert.Null(error);
        Assert.Equal(
            """[{"name":"radius","kind":"number","default":8,"min":1,"max":30.5,"unit":"m","live":true},""" +
            """{"name":"n","kind":"integer","default":300,"min":10,"max":5000,"step":10,"help":"Number of boids"},""" +
            """{"name":"wrap","kind":"boolean","default":true},""" +
            """{"name":"layout","kind":"choice","default":"grid","options":["random","grid"]},""" +
            "{\"name\":\"gr\\u00F6\\u00DFe\",\"kind\":\"choice\",\"default\":2,\"options\":[1,2,2.5,true]}]",
            normalized);
        // Escaped as JSON escapes it; it reads back as the same name.
        Assert.Equal("größe", JsonDocument.Parse(normalized!).RootElement[4].GetProperty("name").GetString());
    }

    [Theory]
    [InlineData("""{"name":"n"}""", "array")]
    [InlineData("""[1]""", "object")]
    [InlineData("""[{"kind":"number","default":1}]""", "identifier")]
    [InlineData("""[{"name":"_hidden","kind":"number","default":1}]""", "identifier")]
    [InlineData("""[{"name":"2fast","kind":"number","default":1}]""", "identifier")]
    [InlineData("""[{"name":"a-b","kind":"number","default":1}]""", "identifier")]
    [InlineData("""[{"name":"n","kind":"number","default":1},{"name":"n","kind":"integer","default":1}]""", "twice")]
    [InlineData("""[{"name":"n","kind":"text","default":"a"}]""", "kind")]
    [InlineData("""[{"name":"n","kind":"number"}]""", "default is required")]
    [InlineData("""[{"name":"n","kind":"number","default":null}]""", "default is required")]
    [InlineData("""[{"name":"n","kind":"number","default":"1"}]""", "finite number")]
    [InlineData("""[{"name":"n","kind":"integer","default":1.5}]""", "whole number")]
    [InlineData("""[{"name":"n","kind":"integer","default":1,"max":2.5}]""", "whole number")]
    [InlineData("""[{"name":"n","kind":"number","default":1,"min":5,"max":2}]""", "min is greater")]
    [InlineData("""[{"name":"n","kind":"number","default":9,"max":2}]""", "outside")]
    [InlineData("""[{"name":"n","kind":"number","default":1,"step":0}]""", "positive")]
    [InlineData("""[{"name":"n","kind":"number","default":1,"options":[1]}]""", "only a choice")]
    [InlineData("""[{"name":"b","kind":"boolean","default":1}]""", "true or false")]
    [InlineData("""[{"name":"b","kind":"boolean","default":true,"min":0}]""", "no min")]
    [InlineData("""[{"name":"c","kind":"choice","default":"a"}]""", "options")]
    [InlineData("""[{"name":"c","kind":"choice","default":"a","options":[]}]""", "options")]
    [InlineData("""[{"name":"c","kind":"choice","default":"z","options":["a","b"]}]""", "one of the options")]
    [InlineData("""[{"name":"c","kind":"choice","default":"a","options":["a",{"x":1}]}]""", "options must be")]
    [InlineData("""[{"name":"c","kind":"choice","default":"a","options":["a"],"max":3}]""", "no min")]
    [InlineData("""[{"name":"n","kind":"number","default":1,"help":5}]""", "help must be text")]
    [InlineData("""[{"name":"n","kind":"number","default":1,"live":"yes"}]""", "live must be true or false")]
    public void InvalidSchemas_AreRefused_WithAReason(string json, string reason)
    {
        Assert.Null(Normalize(json, out var error));
        Assert.Contains(reason, error);
    }

    [Fact]
    public void Schemas_AreCapped()
    {
        var many = "[" + string.Join(",", Enumerable.Range(0, ParamsSchema.MaxParams + 1)
            .Select(i => $$"""{"name":"p{{i}}","kind":"number","default":1}""")) + "]";
        Assert.Null(Normalize(many, out var count));
        Assert.Contains("200", count);

        var big = $$"""[{"name":"n","kind":"number","default":1,"help":"{{new string('h', ParamsSchema.MaxLength)}}"}]""";
        Assert.Null(Normalize(big, out var size));
        Assert.Contains("65536", size);

        var longHelp = $$"""[{"name":"n","kind":"number","default":1,"help":"{{new string('h', ParamsSchema.MaxHelpLength + 1)}}"}]""";
        Assert.Null(Normalize(longHelp, out _));
        var options = "[" + string.Join(",", Enumerable.Range(0, ParamsSchema.MaxOptions + 1)) + "]";
        Assert.Null(Normalize($$"""[{"name":"c","kind":"choice","default":0,"options":{{options}}}]""", out _));
    }

    [Fact]
    public void TheStarter_HasAValidSchema_ForItsOwnParameters()
    {
        Assert.Contains("\"name\":\"n\"", StarterSimulation.ParamsSchemaJson);
        Assert.Contains("\"name\":\"gravity\"", StarterSimulation.ParamsSchemaJson);
        Assert.Contains("\"name\":\"bounce\"", StarterSimulation.ParamsSchemaJson);
        foreach (var name in new[] { "n=", "gravity=", "bounce=", "def setup(sim)", "def step(sim, dt)", "cx.points(", "cx.metric(" })
            Assert.Contains(name, StarterSimulation.Source);
    }

    [Fact]
    public void SavingNewSource_WithoutASchema_ClearsTheOldOne()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "S", null, "a = 1", paramsSchemaJson: "[]", runtimeVersion: "0.3.0");
        var version = simulation.GetCurrentVersion();

        simulation.UpdateCurrentVersionSource("a = 1");
        Assert.Equal("[]", version.ParamsSchemaJson);
        Assert.Equal("0.3.0", version.RuntimeVersion);

        simulation.UpdateCurrentVersionSource("a = 2");
        Assert.Null(version.ParamsSchemaJson);
        Assert.Null(version.RuntimeVersion);

        simulation.UpdateCurrentVersionSource("a = 3", """[{"name":"n","kind":"number","default":1}]""", "0.3.1");
        Assert.Contains("\"n\"", version.ParamsSchemaJson);
        Assert.Equal("0.3.1", version.RuntimeVersion);
    }

    [Fact]
    public void Publishing_CarriesTheSchemaIntoTheNextVersion_AndChecksStillDescribeLockedOnes()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "S", null, "a = 1", paramsSchemaJson: "[]", runtimeVersion: "0.3.0");
        var first = simulation.GetCurrentVersion();

        var next = simulation.CreateNewVersionFromCurrent();

        Assert.True(first.IsLocked);
        Assert.Equal("[]", next.ParamsSchemaJson);
        Assert.Equal("0.3.0", next.RuntimeVersion);
        first.RecordRuntimeResult(null, "0.3.2");
        Assert.Equal("0.3.2", first.RuntimeVersion);
        Assert.Equal("[]", first.ParamsSchemaJson);
    }
}
