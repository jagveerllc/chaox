using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using FluentValidation;
using Xunit;

namespace Chaox.Application.Tests.Sweeps;

/// <summary>
/// The sweep spec (C15): parsed and checked against the simulation's parameters, expanded to points and seeds the same
/// way every time, and stored in a resolved form that reads back to the same points.
/// </summary>
public sealed class SweepSpecTests
{
    private static readonly IReadOnlyList<SweepParam> Schema = SweepParam.FromSchema(JsonNode.Parse("""
        [{"name": "rate", "kind": "number", "default": 0.2, "min": 0, "max": 1},
         {"name": "n", "kind": "integer", "default": 100, "min": 1, "max": 5000},
         {"name": "wrap", "kind": "boolean", "default": true},
         {"name": "layout", "kind": "choice", "default": "grid", "options": ["grid", "random", 3]},
         {"name": "speed", "kind": "number", "default": 2.0}]
        """));

    private static SweepSpec Parse(string json, int? maxRuns = 10_000) =>
        SweepSpec.Parse(JsonNode.Parse(json)!.AsObject(), Schema, maxRuns, new BatchRunOptions());

    private static IReadOnlyList<string> Problems(string json, int? maxRuns = 10_000) =>
        Assert.Throws<ValidationException>(() => Parse(json, maxRuns)).Errors.Select(e => $"{e.PropertyName}: {e.ErrorMessage}").ToList();

    private static string Values(SweepSpec spec, string axis) =>
        string.Join(" ", spec.Points().Select(p => p[axis]!.ToJsonString()).Distinct());

    [Fact]
    public void AGrid_IsEveryCombination_TheFirstAxisVaryingSlowest()
    {
        var spec = Parse("""{"axes": {"rate": [0.1, 0.2], "layout": ["grid", "random", 3]}, "seeds": 2}""");

        Assert.Equal(SweepMode.Grid, spec.Mode);
        Assert.Equal(6, spec.PointCount);
        Assert.Equal(12, spec.Total);
        Assert.Equal(
            ["{\"rate\":0.1,\"layout\":\"grid\"}", "{\"rate\":0.1,\"layout\":\"random\"}", "{\"rate\":0.1,\"layout\":3}",
             "{\"rate\":0.2,\"layout\":\"grid\"}", "{\"rate\":0.2,\"layout\":\"random\"}", "{\"rate\":0.2,\"layout\":3}"],
            spec.Points().Select(p => p.ToJsonString()));
    }

    [Fact]
    public void Runs_GoThroughEveryPointWithTheFirstSeed_BeforeTheSecond()
    {
        var spec = Parse("""{"axes": {"rate": [0.1, 0.2, 0.3]}, "seeds": [7, 9]}""");

        Assert.Equal(new long[] { 7, 9 }, spec.Seeds);
        Assert.Equal((0, 7L), spec.Child(0));
        Assert.Equal((2, 7L), spec.Child(2));
        Assert.Equal((0, 9L), spec.Child(3));
        Assert.Equal((2, 9L), spec.Child(5));
    }

    [Fact]
    public void Seeds_AreOneToK_ForACount_AndOneByDefault()
    {
        Assert.Equal(new long[] { 1, 2, 3 }, Parse("""{"axes": {"rate": [0.5]}, "seeds": 3}""").Seeds);
        Assert.Equal(new long[] { 1 }, Parse("""{"axes": {"rate": [0.5]}}""").Seeds);
    }

    [Fact]
    public void ARange_IsEvenlySpaced_OrGeometricallyWithLog_AndRoundedToTwelveDigits()
    {
        Assert.Equal("0 0.25 0.5 0.75 1", Values(Parse("""{"axes": {"rate": {"from": 0, "to": 1, "count": 5}}}"""), "rate"));
        Assert.Equal("0.1 0.2 0.3", Values(Parse("""{"axes": {"rate": {"from": 0.1, "to": 0.3, "count": 3}}}"""), "rate"));
        Assert.Equal("0.001 0.01 0.1 1", Values(Parse("""{"axes": {"rate": {"from": 0.001, "to": 1, "count": 4, "log": true}}}"""), "rate"));
        Assert.Equal("1 0.5 0", Values(Parse("""{"axes": {"rate": {"from": 1, "to": 0, "count": 3}}}"""), "rate"));
        Assert.Equal("0.3", Values(Parse("""{"axes": {"rate": {"from": 0.3, "to": 0.9, "count": 1}}}"""), "rate"));
    }

    [Fact]
    public void AnIntegerRange_IsRounded_AndRepeatsAreDropped_SoTheRunCountMatches()
    {
        var spec = Parse("""{"axes": {"n": {"from": 1, "to": 3, "count": 10}}, "seeds": 2}""");

        Assert.Equal("1 2 3", Values(spec, "n"));
        Assert.Equal(3, spec.PointCount);
        Assert.Equal(6, spec.Total);
        Assert.Equal("100 215 464 1000", Values(Parse("""{"axes": {"n": {"from": 100, "to": 1000, "count": 4, "log": true}}}"""), "n"));
        // Half away from zero: 2.5 is 3.
        Assert.Equal("1 3 4", Values(Parse("""{"axes": {"n": {"from": 1, "to": 4, "count": 3}}}"""), "n"));
    }

    [Fact]
    public void RandomPoints_AreTheSameForTheSameSampleSeed_AndStayInTheirRanges()
    {
        const string json = """
            {"axes": {"rate": {"from": 0.1, "to": 0.5}, "n": {"from": 10, "to": 20}, "speed": {"from": 0.01, "to": 100, "log": true},
                      "layout": ["grid", "random"]},
             "mode": "random", "samples": 200, "sampleSeed": 42}
            """;
        var first = Parse(json).Points();
        var again = Parse(json).Points();
        var other = Parse(json.Replace("42", "43")).Points();

        Assert.Equal(first.Select(p => p.ToJsonString()), again.Select(p => p.ToJsonString()));
        Assert.NotEqual(first.Select(p => p.ToJsonString()), other.Select(p => p.ToJsonString()));
        Assert.All(first, p =>
        {
            Assert.InRange(p["rate"]!.GetValue<double>(), 0.1, 0.5);
            Assert.InRange(p["speed"]!.GetValue<double>(), 0.01, 100);
            Assert.Contains(p["layout"]!.GetValue<string>(), new[] { "grid", "random" });
        });
        // Every whole number of an integer range is drawn, and nothing else.
        Assert.Equal(Enumerable.Range(10, 11).Select(i => (long)i), first.Select(p => p["n"]!.GetValue<long>()).Distinct().Order());
    }

    [Fact]
    public void RandomPoints_AreTheLocalServers()
    {
        // The same spec and sample seed draw the same points in chaox mcp (runtime/tests/test_mcp_sweeps.py asserts these).
        var spec = Parse("""
            {"axes": {"rate": {"from": 0.1, "to": 0.5}, "n": {"from": 10, "to": 20}, "speed": {"from": 0.01, "to": 100, "log": true},
                      "layout": ["grid", "random"]},
             "mode": "random", "samples": 3, "sampleSeed": 42}
            """);

        Assert.Equal(
            """[{"rate":0.396625951509,"n":11,"speed":0.130138117746,"layout":"grid"},{"rate":0.115212067416,"n":19,"speed":0.0747516485412,"layout":"random"},{"rate":0.235972415567,"n":16,"speed":0.0660096343717,"layout":"grid"}]""",
            new JsonArray(spec.Points().Select(p => (JsonNode?)p).ToArray()).ToJsonString());
    }

    [Fact]
    public void ARandomSweep_ChoosesAndRecordsItsSampleSeed()
    {
        var spec = Parse("""{"axes": {"rate": {"from": 0, "to": 1}}, "mode": "random", "samples": 5}""");

        Assert.NotNull(spec.SampleSeed);
        Assert.Equal(spec.SampleSeed, spec.ToJson()["sampleSeed"]!.GetValue<long>());
    }

    /// <summary>A search's points when each try gives <paramref name="value"/>, a round at a time.</summary>
    private static IReadOnlyList<JsonObject> Searched(SweepSpec spec, Func<int, JsonObject, double?> value)
    {
        var points = spec.Points();
        while (points.Count < spec.PointCount)
            points = spec.Points(points.Select((point, i) => spec.Goal!.Distance(value(i, point))).ToList());
        return points;
    }

    [Fact]
    public void ASearchsTries_AreTheLocalServers()
    {
        // runtime/tests/test_mcp_sweeps.py test_a_searchs_tries_are_the_hosted_servers asserts the same.
        var spec = Parse("""
            {"axes": {"rate": {"from": 0.1, "to": 0.5}, "n": {"from": 10, "to": 20}, "speed": {"from": 0.01, "to": 100, "log": true},
                      "layout": ["grid", "random"]},
             "mode": "search", "samples": 40, "sampleSeed": 42, "goal": {"metric": "error"}}
            """);

        var points = Searched(spec, (i, p) => i == 5 ? null
            : Math.Abs(p["rate"]!.GetValue<double>() - 0.3) + Math.Abs(p["n"]!.GetValue<long>() - 14) / 10.0 +
              Math.Abs(p["speed"]!.GetValue<double>() - 2) / 50 + (p["layout"]!.GetValue<string>() == "random" ? 0.5 : 0));

        Assert.Equal(12, spec.Round);
        Assert.Equal(12, spec.Points().Count);
        Assert.Equal(
            [
                """{"rate":0.41643297286,"n":19,"speed":0.153222190151,"layout":"random"}""",
                """{"rate":0.350446537211,"n":18,"speed":0.421741700397,"layout":"grid"}""",
                """{"rate":0.434189444163,"n":10,"speed":16.0892592032,"layout":"grid"}""",
                """{"rate":0.418298956501,"n":14,"speed":0.0147765181686,"layout":"random"}""",
                """{"rate":0.324887033223,"n":13,"speed":6.39797827966,"layout":"grid"}""",
                """{"rate":0.327173364805,"n":12,"speed":0.118725187161,"layout":"grid"}""",
                """{"rate":0.293040872765,"n":12,"speed":5.68177904672,"layout":"grid"}""",
                """{"rate":0.187979345246,"n":15,"speed":3.16496636563,"layout":"grid"}"""
            ],
            new[] { 0, 1, 12, 23, 24, 35, 36, 39 }.Select(i => points[i].ToJsonString()));
    }

    [Fact]
    public void ASearch_RunsEverySeedOfATry_BeforeTheNext()
    {
        var spec = Parse("""{"axes": {"rate": [0.1, 0.9]}, "mode": "search", "samples": 20, "seeds": 2, "goal": {"metric": "x", "aim": "highest"}}""");

        Assert.Equal([(0, 1L), (0, 2L), (1, 1L), (1, 2L)], Enumerable.Range(0, 4).Select(spec.Child));
        Assert.Equal(16, spec.RoundRuns);
        Assert.Equal("""{"metric":"x","aim":"highest"}""", spec.ToJson()["goal"]!.ToJsonString());
    }

    [Fact]
    public void ATry_CountsOnlyWhenEverySeedGaveTheNumber()
    {
        var spec = Parse("""{"axes": {"rate": [0.1]}, "mode": "search", "samples": 8, "seeds": 2, "goal": {"metric": "peak.day"}}""");
        double? Reached(params (RunStatus, string)[] runs) =>
            SweepSearch.Reached(spec, runs.Select(r => (r.Item1, JsonNode.Parse(r.Item2)!.AsObject())));
        var one = (RunStatus.Completed, """{"summary.peak.day": 1}""");

        Assert.Equal(1.5, Reached(one, (RunStatus.Completed, """{"summary.peak.day": 2}""")));
        Assert.Null(Reached(one));
        Assert.Null(Reached(one, (RunStatus.Completed, "{}")));
        Assert.Null(Reached(one, (RunStatus.TimeLimit, """{"summary.peak.day": 2}""")));
        // Its own name in the summary, and a metric's last value when the summary has no such number.
        Assert.Equal(3, Reached((RunStatus.Completed, """{"summary.peak\\.day": 3}"""), (RunStatus.Completed, """{"peak.day": 3}""")));
    }

    [Fact]
    public void TheStoredSpec_ReadsBackToTheSamePoints()
    {
        foreach (var json in new[]
                 {
                     """{"axes": {"n": {"from": 1, "to": 9, "count": 5}, "wrap": [true, false]}, "seeds": 3, "params": {"rate": 0.4}, "steps": 50, "metrics": ["x"]}""",
                     """{"axes": {"n": {"from": 1, "to": 9}, "rate": {"from": 0.01, "to": 1, "log": true}}, "mode": "random", "samples": 30, "sampleSeed": 5, "kind": "batch", "timeLimitSeconds": 120}""",
                     """{"axes": {"n": {"from": 1, "to": 9}, "rate": {"from": 0.01, "to": 1, "log": true}}, "mode": "search", "samples": 30, "seeds": 2, "goal": {"metric": "x", "aim": 2.5}}"""
                 })
        {
            var spec = Parse(json);
            var stored = SweepSpec.FromStored(spec.ToJson().ToJsonString());

            Assert.Equal(spec.Points().Select(p => p.ToJsonString()), stored.Points().Select(p => p.ToJsonString()));
            Assert.Equal(spec.Seeds, stored.Seeds);
            Assert.Equal(spec.Total, stored.Total);
            Assert.Equal(spec.Kind, stored.Kind);
            Assert.Equal(spec.TimeLimitSeconds, stored.TimeLimitSeconds);
            Assert.Equal(spec.Metrics, stored.Metrics);
            Assert.Equal(spec.PointCount, spec.ToJson()["points"]!.GetValue<int>());
            Assert.Equal(spec.ToJson().ToJsonString(), stored.ToJson().ToJsonString());
        }
    }

    [Fact]
    public void TheResolvedSpec_HasGridRangesAsTheirValues()
    {
        var json = Parse("""{"axes": {"n": {"from": 1, "to": 3, "count": 10}}, "seeds": 2}""").ToJson();

        Assert.Equal("""{"axes":{"n":[1,2,3]},"mode":"grid","seeds":[1,2],"params":{},"kind":"quick","points":3}""", json.ToJsonString());
    }

    [Fact]
    public void RunParams_AreTheFixedOnes_WithThePointsOnTop()
    {
        var spec = Parse("""{"axes": {"rate": [0.1]}, "params": {"n": 50, "wrap": false}}""");

        Assert.Equal("""{"n":50,"wrap":false,"rate":0.1}""", spec.RunParams(spec.Points()[0]).ToJsonString());
    }

    [Theory]
    [InlineData("""{"axes": {"beta": [1]}}""", "axes.beta: The simulation has no parameter beta")]
    [InlineData("""{"axes": {"rate": [0.5, 1.5]}}""", "axes.rate: rate must be within 0 to 1; 1.5 isn't.")]
    [InlineData("""{"axes": {"rate": {"from": -1, "to": 1, "count": 3}}}""", "axes.rate: rate must be within 0 to 1")]
    [InlineData("""{"axes": {"n": [1, 2.5]}}""", "axes.n: n is an integer parameter: 2.5 isn't a whole number.")]
    [InlineData("""{"axes": {"n": ["ten"]}}""", "axes.n: n is an integer parameter: give numbers.")]
    [InlineData("""{"axes": {"wrap": {"from": 0, "to": 1, "count": 2}}}""", "axes.wrap: wrap is a boolean parameter: list its values")]
    [InlineData("""{"axes": {"wrap": [1]}}""", "axes.wrap: wrap is a boolean parameter")]
    [InlineData("""{"axes": {"layout": ["hex"]}}""", "axes.layout: layout must be one of \"grid\", \"random\", 3.")]
    [InlineData("""{"axes": {"speed": {"from": 0, "to": 1, "count": 3, "log": true}}}""", "axes.speed: A log range needs from and to above 0.")]
    [InlineData("""{"axes": {"speed": {"from": 0, "to": 1}}}""", "axes.speed: A range in a grid needs count")]
    [InlineData("""{"axes": {"speed": {"from": 0, "to": 1, "count": 2, "step": 1}}}""", "axes.speed: A range has from, to, count and log; not step.")]
    [InlineData("""{"axes": {"speed": {"from": 0, "to": 1, "count": 2, "integer": true}}}""", "axes.speed: A range has from, to, count and log; not integer.")]
    [InlineData("""{"axes": {"n": {"from": 1.2, "to": 1.8, "count": 2}}}""", "axes.n: n is an integer parameter, and no whole number lies from 1.2 to 1.8.")]
    [InlineData("""{"axes": {"speed": []}}""", "axes.speed: An axis has 1 to 1000 values.")]
    [InlineData("""{"axes": {}}""", "axes: axes must map at least one parameter")]
    [InlineData("""{}""", "axes: axes must map at least one parameter")]
    [InlineData("""{"axes": {"rate": [0.1]}, "samples": 5}""", "samples: samples is for mode random")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "random"}""", "samples: A random sweep needs samples")]
    [InlineData("""{"axes": {"rate": [0.1]}, "sampleSeed": 5}""", "sampleSeed: sampleSeed is for mode random or search.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "latin"}""", "mode: mode must be grid, random or search.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "search", "goal": {"metric": "x"}}""", "samples: A search needs samples")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "search", "samples": 9}""", "goal: A search needs a goal")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "search", "samples": 9, "goal": {"metric": "x", "to": 1}}""", "goal: A search needs a goal")]
    [InlineData("""{"axes": {"rate": [0.1]}, "mode": "search", "samples": 9, "goal": {"metric": "x", "aim": "low"}}""", "goal.aim: aim must be lowest, highest or a number.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "goal": {"metric": "x"}}""", "goal: goal is for mode search.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "seeds": 0}""", "seeds: seeds must be a count")]
    [InlineData("""{"axes": {"rate": [0.1]}, "seeds": [1, 1]}""", "seeds: The seeds must differ from each other.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "seeds": [-1]}""", "seeds: Each seed must be a whole number from 0 to 4294967295.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "params": {"rate": 0.3}}""", "params.rate: rate is swept (in axes); leave it out of params.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "params": {"n": 0}}""", "params.n: n must be within 1 to 5000; 0 isn't.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "params": {"gamma": 1}}""", "params.gamma: The simulation has no parameter gamma.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "seed": 3}""", "seed: seed isn't part of a sweep spec")]
    [InlineData("""{"axes": {"rate": [0.1]}, "steps": 0}""", "steps: steps must be a whole number from 1 to 1000000.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "dt": 0}""", "dt: dt must be a positive number.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "kind": "huge"}""", "kind: kind must be quick or batch.")]
    [InlineData("""{"axes": {"rate": [0.1]}, "metrics": []}""", "metrics: metrics must be a list of 1 to 64 metric names")]
    [InlineData("""{"axes": {"rate": [0.1]}, "timeLimitSeconds": 60}""", "kind: Quick runs have fixed resources")]
    [InlineData("""{"axes": {"rate": [0.1]}, "kind": "batch", "cpuMillicores": 99999}""", "cpuMillicores: cpuMillicores must be 100 to 4000.")]
    public void ASpecThatDoesntFit_IsRefused_NamingTheField(string json, string problem)
    {
        Assert.Contains(Problems(json), p => p.StartsWith(problem, StringComparison.Ordinal));
    }

    [Fact]
    public void EveryProblem_IsListed()
    {
        Assert.Equal(3, Problems("""{"axes": {"beta": [1], "rate": [2]}, "seeds": 0}""").Count);
    }

    [Fact]
    public void TheServersCap_CountsPointsTimesSeeds()
    {
        Assert.Equal(1000, Parse("""{"axes": {"rate": {"from": 0, "to": 1, "count": 100}}, "seeds": 10}""", maxRuns: 1000).Total);
        var problem = Assert.Single(Problems("""{"axes": {"rate": {"from": 0, "to": 1, "count": 100}}, "seeds": 11}""", maxRuns: 1000));
        Assert.Equal("axes: This sweep would start 1,100 runs (100 points × 11 seeds); this server runs at most 1,000 per sweep.", problem);
        // A grid whose product overflows is refused too.
        var axes = string.Join(", ", Enumerable.Range(0, 5).Select(i => $"\"p{i}\": {{\"from\": 0, \"to\": 1, \"count\": 1000}}"));
        Assert.Throws<ValidationException>(() =>
            SweepSpec.Parse(JsonNode.Parse($"{{\"axes\": {{{axes}}}}}")!.AsObject(), null, 10_000, null));
    }

    [Fact]
    public void Kind_AndBatchResources_AreKept()
    {
        var spec = Parse("""{"axes": {"rate": [0.1]}, "kind": "batch", "timeLimitSeconds": 300, "cpuMillicores": 2000, "memoryMb": 1024}""");

        Assert.Equal(RunKind.Batch, spec.Kind);
        Assert.Equal((300, 2000, 1024), (spec.TimeLimitSeconds, spec.CpuMillicores, spec.MemoryMb));
    }

    [Fact]
    public void SplitMix64_GivesTheReferenceSequence()
    {
        // The reference outputs for seed 0 (also asserted by the local server's tests, so both draw the same points).
        var rng = new SplitMix64(0);
        Assert.Equal(0xE220A8397B1DCDAFUL, rng.Next());
        Assert.Equal(0x6E789E6AA1B965F4UL, rng.Next());
        Assert.Equal(0x06C45D188009454FUL, rng.Next());
    }
}
