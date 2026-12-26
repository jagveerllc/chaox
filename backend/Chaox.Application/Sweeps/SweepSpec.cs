using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Domain.Runs;
using FluentValidation;
using FluentValidation.Results;

namespace Chaox.Application.Sweeps;

/// <summary>A declared parameter, as much of it as a sweep or a proposed run checks values against (C1 ParamJSON).</summary>
/// <param name="Live">It can change while a run goes on.</param>
public sealed record SweepParam(string Name, string Kind, double? Min, double? Max, IReadOnlyList<JsonNode?> Options, bool Live = false)
{
    /// <summary>
    /// Checks the <c>params</c> and <c>changes</c> of one run against what its code declares, as the runtime does when the run
    /// starts. Throws a <see cref="ValidationException"/> that names each problem.
    /// </summary>
    public static void RequireRunValues(IReadOnlyList<SweepParam> declared, JsonObject settings)
    {
        var known = declared.ToDictionary(p => p.Name, StringComparer.Ordinal);
        var failures = new List<ValidationFailure>();
        Check("params", settings["params"], change: false);
        foreach (var change in (settings["changes"] as JsonArray ?? []).OfType<JsonObject>())
            Check("changes", change["params"], change: true);
        if (failures.Count > 0)
            throw new ValidationException(failures);

        void Check(string field, JsonNode? values, bool change)
        {
            foreach (var (name, value) in values as JsonObject ?? [])
            {
                var problem = !known.TryGetValue(name, out var param) ? Unknown(known, name)
                    : change && !param.Live ? $"{name} can't change while a run goes on: it isn't declared with live=True."
                    : SweepSpec.CheckValue(param, value);
                if (problem is not null)
                    failures.Add(new ValidationFailure($"{field}.{name}", problem));
            }
        }
    }

    internal static string Unknown(IReadOnlyDictionary<string, SweepParam> known, string name) =>
        $"The simulation has no parameter {name}" +
        (known.Count == 0 ? " (it declares none)." : $" (it has {string.Join(", ", known.Keys.Take(20))}).");

    /// <summary>The parameters of a stored schema (<c>ParamsSchemaJson</c>, or a check's <c>params</c>).</summary>
    public static IReadOnlyList<SweepParam> FromSchema(JsonNode? schema)
    {
        if (schema is not JsonArray items)
            return [];
        var list = new List<SweepParam>();
        foreach (var item in items.OfType<JsonObject>())
        {
            if (item["name"] is not JsonValue name || !name.TryGetValue<string>(out var text) ||
                item["kind"] is not JsonValue kind || !kind.TryGetValue<string>(out var kindText))
                continue;
            list.Add(new SweepParam(text, kindText, Number(item["min"]), Number(item["max"]),
                item["options"] is JsonArray options ? options.Select(o => o?.DeepClone()).ToList() : [],
                item["live"] is JsonValue live && live.GetValueKind() == JsonValueKind.True));
        }
        return list;
    }

    private static double? Number(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number ? v.GetValue<double>() : null;
}

/// <summary>One axis of a sweep: a list of values, or a range (grid sweeps store their ranges as the lists they made).</summary>
/// <param name="Values">The values, already checked; null for a range (random sweeps and searches only, once resolved).</param>
public sealed record SweepAxis(string Name, IReadOnlyList<JsonNode>? Values, SweepRange? Range);

/// <param name="Integer">The parameter is an integer: values are rounded (half away from zero) and repeats dropped.</param>
public sealed record SweepRange(double From, double To, int? Count, bool Log, bool Integer);

/// <summary>Which points a sweep runs: every combination, a random sample, or a search that learns from its own results.</summary>
public enum SweepMode
{
    Grid,
    Random,
    Search
}

/// <summary>
/// A sweep's spec (docs/CONTRACTS.md C15), parsed and checked against the simulation's parameters, and the points and
/// seeds it expands to. The same JSON is the API's body (camelCase) and, with <c>sample_seed</c> for
/// <c>sampleSeed</c>, the <c>sweep</c> tool's arguments:
/// <code>
/// {"axes": {"beta": [0.1, 0.2, 0.3], "n": {"from": 100, "to": 1000, "count": 4, "log": true}},
///  "mode": "grid|random|search", "samples": 50, "seeds": 3, "params": {}, "steps": 500, "dt": 0.1,
///  "kind": "quick|batch", "metrics": ["infected"], "sampleSeed": 7,
///  "goal": {"metric": "infected error", "aim": "lowest|highest|42"}}
/// </code>
/// </summary>
/// <remarks>
/// <list type="bullet">
/// <item>Grid points are every combination, the first axis varying slowest. A range's <c>count</c> values are evenly
/// spaced (geometrically with <c>log</c>), rounded to 12 significant digits; an integer parameter's are rounded half
/// away from zero and repeats are dropped, so <c>{from: 1, to: 3, count: 10}</c> gives 1, 2, 3.</item>
/// <item>Random points are <c>samples</c> draws, each axis independently: a list's values with equal chance, a range
/// uniformly (log-uniformly with <c>log</c>; an integer range's whole numbers with equal chance), from SplitMix64 seeded
/// with <c>sampleSeed</c> (chosen when not given, and recorded), so the same spec draws the same points.</item>
/// <item>A search's points are <c>samples</c> tries (<see cref="SweepSearch"/>), those of a round chosen once every run of
/// the rounds before it has ended.</item>
/// <item>Run <c>i</c> of the sweep is point <c>i % points</c> with seed <c>seeds[i / points]</c>: every point's first seed
/// runs before any second seed, so results cover the whole space early. In a search it is point <c>i / seeds</c>, because
/// a try is judged by all its seeds.</item>
/// </list>
/// The resolved form (<see cref="ToJson"/>) is what the sweep stores: seeds as a list, grid ranges as the values they
/// made, a random sweep's or a search's ranges with <c>integer</c> marked and its <c>sampleSeed</c>, a search's
/// <c>round</c> (tries per round), and <c>points</c>.
/// </remarks>
public sealed class SweepSpec
{
    public const int MaxAxes = 16;
    public const int MaxAxisValues = 1000;
    public const int MaxSeeds = 1000;
    public const int MaxSamples = 100_000;
    public const int MaxMetrics = 64;
    public const int MaxMetricNameLength = 200;

    private static readonly HashSet<string> Keys = new(StringComparer.Ordinal)
    {
        "axes", "mode", "samples", "seeds", "params", "steps", "dt", "kind", "metrics", "sampleSeed", "goal",
        "timeLimitSeconds", "cpuMillicores", "memoryMb", "points", "round"
    };

    private static readonly HashSet<string> RangeKeys = new(StringComparer.Ordinal) { "from", "to", "count", "log", "integer" };

    private static readonly HashSet<string> GoalKeys = new(StringComparer.Ordinal) { "metric", "aim" };

    public required IReadOnlyList<SweepAxis> Axes { get; init; }

    public SweepMode Mode { get; init; }

    /// <summary>How many points a random sweep or a search runs; null for a grid.</summary>
    public int? Samples { get; init; }

    /// <summary>What a search looks for; null otherwise.</summary>
    public SweepGoal? Goal { get; init; }

    /// <summary>A search's tries per round.</summary>
    public int Round { get; init; }

    /// <summary>A search's runs per round.</summary>
    public int RoundRuns => Round * Seeds.Count;

    public long? SampleSeed { get; init; }

    public required IReadOnlyList<long> Seeds { get; init; }

    /// <summary>Values of the parameters that aren't swept.</summary>
    public required JsonObject Params { get; init; }

    public int? Steps { get; init; }

    public double? Dt { get; init; }

    public RunKind Kind { get; init; } = RunKind.Quick;

    /// <summary>The metrics whose last values the results hold; null: every metric a run records.</summary>
    public IReadOnlyList<string>? Metrics { get; init; }

    /// <summary><see cref="Metrics"/>, and the one a search looks for.</summary>
    public IReadOnlyList<string>? RecordedMetrics => Goal is null || Metrics is null ? Metrics : [.. Metrics, Goal.Metric];

    public int? TimeLimitSeconds { get; init; }

    public int? CpuMillicores { get; init; }

    public int? MemoryMb { get; init; }

    public int PointCount => Samples is { } samples ? samples : Axes.Aggregate(1, (n, a) => n * a.Values!.Count);

    public int Total => PointCount * Seeds.Count;

    /// <summary>The run at <paramref name="index"/>: its point and seed.</summary>
    public (int Point, long Seed) Child(int index) => Mode == SweepMode.Search
        ? (index / Seeds.Count, Seeds[index % Seeds.Count])
        : (index % PointCount, Seeds[index / PointCount]);

    /// <summary>
    /// Every point's swept values, in order. For a search those known so far: the first round's, and those of the rounds
    /// after the ones in <paramref name="distances"/> (<see cref="SweepSearch.Distances"/>).
    /// </summary>
    public IReadOnlyList<JsonObject> Points(IReadOnlyList<double>? distances = null)
    {
        var points = new List<JsonObject>(PointCount);
        if (Mode == SweepMode.Search)
            return SweepSearch.Tries(Axes.Count, Samples!.Value, Round, SampleSeed!.Value, distances ?? []).Select(At).ToList();
        if (Mode == SweepMode.Random)
        {
            var rng = new SplitMix64(unchecked((ulong)SampleSeed!.Value));
            for (var p = 0; p < Samples!.Value; p++)
                points.Add(At(Axes.Select(_ => rng.NextDouble()).ToArray()));
            return points;
        }

        for (var p = 0; p < PointCount; p++)
        {
            var point = new JsonObject();
            var rest = p;
            var picks = new int[Axes.Count];
            for (var a = Axes.Count - 1; a >= 0; a--)
            {
                var count = Axes[a].Values!.Count;
                picks[a] = rest % count;
                rest /= count;
            }
            for (var a = 0; a < Axes.Count; a++)
                point[Axes[a].Name] = Axes[a].Values![picks[a]].DeepClone();
            points.Add(point);
        }
        return points;
    }

    /// <summary>The values at a place in the unit cube, one coordinate per axis.</summary>
    private JsonObject At(double[] place) =>
        new(Axes.Select((axis, a) => KeyValuePair.Create(axis.Name, (JsonNode?)At(axis, place[a]))));

    /// <summary>A run's parameter values: the fixed ones and the point's.</summary>
    public JsonObject RunParams(JsonObject point)
    {
        var values = (JsonObject)Params.DeepClone();
        foreach (var (name, value) in point)
            values[name] = value?.DeepClone();
        return values;
    }

    /// <summary>The resolved spec, as the sweep stores and returns it.</summary>
    public JsonObject ToJson()
    {
        var axes = new JsonObject();
        foreach (var axis in Axes)
        {
            axes[axis.Name] = axis.Values is { } values
                ? new JsonArray(values.Select(v => v.DeepClone()).ToArray())
                : RangeJson(axis.Range!);
        }
        var json = new JsonObject { ["axes"] = axes, ["mode"] = Mode.ToString().ToLowerInvariant() };
        if (Samples is not null)
        {
            json["samples"] = Samples;
            json["sampleSeed"] = SampleSeed;
        }
        if (Goal is not null)
        {
            json["goal"] = Goal.ToJson();
            json["round"] = Round;
        }
        json["seeds"] = new JsonArray(Seeds.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray());
        json["params"] = Params.DeepClone();
        if (Steps is { } steps)
            json["steps"] = steps;
        if (Dt is { } dt)
            json["dt"] = dt;
        json["kind"] = Kind.ToWire();
        if (Metrics is { } metrics)
            json["metrics"] = new JsonArray(metrics.Select(m => (JsonNode?)JsonValue.Create(m)).ToArray());
        if (TimeLimitSeconds is { } time)
            json["timeLimitSeconds"] = time;
        if (CpuMillicores is { } cpu)
            json["cpuMillicores"] = cpu;
        if (MemoryMb is { } memory)
            json["memoryMb"] = memory;
        json["points"] = PointCount;
        return json;
    }

    /// <summary>Reads a spec the sweep stored (already checked when the sweep was created).</summary>
    public static SweepSpec FromStored(string json) =>
        Parse(JsonNode.Parse(json) as JsonObject ?? throw new InvalidOperationException("A stored sweep spec isn't an object."),
            schema: null, maxRuns: null, batch: null);

    /// <summary>
    /// Parses and checks a spec against the simulation's parameters (<paramref name="schema"/>; null when reading a stored
    /// spec), and the run limits: at most <paramref name="maxRuns"/> runs (the server's cap). Throws a
    /// <see cref="ValidationException"/> listing every problem, each with its field (<c>axes.beta</c>, <c>seeds</c>).
    /// </summary>
    public static SweepSpec Parse(JsonObject input, IReadOnlyList<SweepParam>? schema, int? maxRuns, BatchRunOptions? batch)
    {
        var problems = new List<ValidationFailure>();
        void Fail(string field, string message) => problems.Add(new ValidationFailure(field, message));

        foreach (var key in input.Select(p => p.Key).Where(k => !Keys.Contains(k)))
            Fail(key, $"{key} isn't part of a sweep spec (axes, mode, samples, goal, seeds, params, steps, dt, kind, metrics, sampleSeed).");

        var mode = SweepMode.Grid;
        switch (Text(input["mode"]))
        {
            case null when input["mode"] is null:
            case "grid":
                break;
            case "random":
                mode = SweepMode.Random;
                break;
            case "search":
                mode = SweepMode.Search;
                break;
            default:
                Fail("mode", "mode must be grid, random or search.");
                break;
        }
        var sampled = mode != SweepMode.Grid;

        var kind = RunKind.Quick;
        switch (Text(input["kind"]))
        {
            case null when input["kind"] is null:
            case "quick":
                break;
            case "batch":
                kind = RunKind.Batch;
                break;
            default:
                Fail("kind", "kind must be quick or batch.");
                break;
        }

        int? samples = null;
        if (input["samples"] is { } samplesNode)
        {
            if (!sampled)
                Fail("samples", "samples is for mode random or search; a grid runs every combination of the axes.");
            else if (Whole(samplesNode) is not { } s || s is < 1 or > MaxSamples)
                Fail("samples", $"samples must be a whole number from 1 to {MaxSamples}.");
            else
                samples = (int)s;
        }
        else if (sampled)
        {
            Fail("samples", mode == SweepMode.Search
                ? "A search needs samples: how many settings it may try."
                : "A random sweep needs samples: how many points to draw.");
        }

        long? sampleSeed = null;
        if (input["sampleSeed"] is { } seedNode)
        {
            if (!sampled)
                Fail("sampleSeed", "sampleSeed is for mode random or search.");
            else if (Whole(seedNode) is not { } s || s is < 0 or > uint.MaxValue)
                Fail("sampleSeed", "sampleSeed must be a whole number from 0 to 4294967295.");
            else
                sampleSeed = s;
        }
        else if (sampled)
        {
            sampleSeed = BitConverter.ToUInt32(RandomNumberGenerator.GetBytes(4));
        }

        SweepGoal? goal = null;
        if (mode == SweepMode.Search)
            goal = ParseGoal(input["goal"], Fail);
        else if (input["goal"] is not null)
            Fail("goal", "goal is for mode search.");

        var seeds = ParseSeeds(input["seeds"], Fail);

        var byName = schema?.ToDictionary(p => p.Name, StringComparer.Ordinal);
        var axes = new List<SweepAxis>();
        if (input["axes"] is not JsonObject axesNode || axesNode.Count == 0)
        {
            Fail("axes", "axes must map at least one parameter to its values, e.g. {\"rate\": [0.1, 0.2]}.");
        }
        else if (axesNode.Count > MaxAxes)
        {
            Fail("axes", $"A sweep has at most {MaxAxes} axes.");
        }
        else
        {
            foreach (var (name, node) in axesNode)
            {
                var field = $"axes.{name}";
                SweepParam? param = null;
                if (byName is not null && !byName.TryGetValue(name, out param))
                {
                    Fail(field, SweepParam.Unknown(byName, name));
                    continue;
                }
                if (ParseAxis(name, node, param, sampled, field, Fail) is { } axis)
                    axes.Add(axis);
            }
        }

        var fixedParams = new JsonObject();
        if (input["params"] is { } paramsNode)
        {
            if (paramsNode is not JsonObject given)
            {
                Fail("params", "params must be an object of parameter values.");
            }
            else
            {
                var normalized = RunJson.NormalizeParams(JsonSerializer.SerializeToElement(given), out var error);
                if (normalized is null)
                    Fail("params", error!);
                foreach (var (name, value) in given)
                {
                    var field = $"params.{name}";
                    if (input["axes"] is JsonObject swept && swept.ContainsKey(name))
                        Fail(field, $"{name} is swept (in axes); leave it out of params.");
                    else if (byName is not null && !byName.TryGetValue(name, out _))
                        Fail(field, $"The simulation has no parameter {name}.");
                    else if (byName is not null && CheckValue(byName[name], value) is { } problem)
                        Fail(field, problem);
                    fixedParams[name] = value?.DeepClone();
                }
            }
        }

        int? steps = null;
        if (input["steps"] is { } stepsNode)
        {
            if (Whole(stepsNode) is not { } s || s is < 1 or > CreateRunCommandValidator.MaxSteps)
                Fail("steps", $"steps must be a whole number from 1 to {CreateRunCommandValidator.MaxSteps}.");
            else
                steps = (int)s;
        }

        double? dt = null;
        if (input["dt"] is { } dtNode)
        {
            if (Number(dtNode) is not { } d || !(d is > 0 and < 1e12))
                Fail("dt", "dt must be a positive number.");
            else
                dt = d;
        }

        List<string>? metrics = null;
        if (input["metrics"] is { } metricsNode && metricsNode.GetValueKind() != JsonValueKind.Null)
        {
            if (metricsNode is not JsonArray list || list.Count is 0 or > MaxMetrics ||
                list.Any(m => Text(m) is not { Length: >= 1 and <= MaxMetricNameLength }))
                Fail("metrics", $"metrics must be a list of 1 to {MaxMetrics} metric names (each 1 to {MaxMetricNameLength} characters).");
            else
                metrics = list.Select(m => Text(m)!).Distinct(StringComparer.Ordinal).ToList();
        }

        var (timeLimit, cpu, memory) = (Resource(input, "timeLimitSeconds"), Resource(input, "cpuMillicores"), Resource(input, "memoryMb"));
        if (kind == RunKind.Quick && (input.ContainsKey("timeLimitSeconds") || input.ContainsKey("cpuMillicores") || input.ContainsKey("memoryMb")))
            Fail("kind", "Quick runs have fixed resources; use kind batch to choose timeLimitSeconds, cpuMillicores or memoryMb.");
        var longest = batch?.MaxTimeLimitSeconds ?? Run.MaxTimeLimitSeconds;
        if (input.ContainsKey("timeLimitSeconds") && !(timeLimit >= Run.MinTimeLimitSeconds && timeLimit <= longest))
            Fail("timeLimitSeconds", $"timeLimitSeconds must be {Run.MinTimeLimitSeconds} to {longest}.");
        if (batch is not null && input.ContainsKey("cpuMillicores") &&
            !(cpu is { } c && c >= RunsOptionsValidator.MinCpuMillicores && c <= batch.MaxCpuMillicores))
            Fail("cpuMillicores", $"cpuMillicores must be {RunsOptionsValidator.MinCpuMillicores} to {batch.MaxCpuMillicores}.");
        if (batch is not null && input.ContainsKey("memoryMb") &&
            !(memory is { } m && m >= RunsOptionsValidator.MinMemoryMb && m <= batch.MaxMemoryMb))
            Fail("memoryMb", $"memoryMb must be {RunsOptionsValidator.MinMemoryMb} to {batch.MaxMemoryMb}.");

        if (problems.Count > 0)
            throw new ValidationException(problems);

        var spec = new SweepSpec
        {
            Axes = axes,
            Mode = mode,
            Samples = samples,
            Goal = goal,
            // A stored search keeps the round it was made with: its tries follow from it.
            Round = goal is null ? 0 : schema is null && Whole(input["round"]) is { } round ? (int)round : SweepSearch.RoundFor(axes.Count),
            SampleSeed = sampleSeed,
            Seeds = seeds!,
            Params = fixedParams,
            Steps = steps,
            Dt = dt,
            Kind = kind,
            Metrics = metrics,
            TimeLimitSeconds = timeLimit,
            CpuMillicores = cpu,
            MemoryMb = memory
        };

        // Points × seeds, without overflowing on the way.
        long points = samples ?? 1;
        if (!sampled)
            foreach (var axis in axes)
                points = Math.Min(points * axis.Values!.Count, long.MaxValue / MaxAxisValues);
        var total = points * seeds!.Count;
        if (maxRuns is { } max && total > max)
            throw new ValidationException([new ValidationFailure("axes",
                $"This sweep would start {total:N0} runs ({points:N0} points × {seeds.Count} seeds); this server runs at most {max:N0} per sweep.")]);
        if (total > int.MaxValue / 2)
            throw new ValidationException([new ValidationFailure("axes", "This sweep is far too large.")]);
        return spec;
    }

    private static List<long>? ParseSeeds(JsonNode? node, Action<string, string> fail)
    {
        if (node is null)
            return [1];
        if (node is JsonArray list)
        {
            if (list.Count is 0 or > MaxSeeds)
            {
                fail("seeds", $"seeds must be a count (1 to {MaxSeeds}) or a list of 1 to {MaxSeeds} seeds.");
                return null;
            }
            var seeds = new List<long>();
            foreach (var item in list)
            {
                if (Whole(item) is not { } s || s is < 0 or > uint.MaxValue)
                {
                    fail("seeds", "Each seed must be a whole number from 0 to 4294967295.");
                    return null;
                }
                seeds.Add(s);
            }
            if (seeds.Distinct().Count() != seeds.Count)
            {
                fail("seeds", "The seeds must differ from each other.");
                return null;
            }
            return seeds;
        }
        if (Whole(node) is { } count && count is >= 1 and <= MaxSeeds)
            return Enumerable.Range(1, (int)count).Select(s => (long)s).ToList();
        fail("seeds", $"seeds must be a count (1 to {MaxSeeds}: seeds 1 to k) or a list of seeds.");
        return null;
    }

    private static SweepGoal? ParseGoal(JsonNode? node, Action<string, string> fail)
    {
        if (node is not JsonObject goal || Text(goal["metric"]) is not { Length: >= 1 and <= MaxMetricNameLength } metric ||
            goal.Any(p => !GoalKeys.Contains(p.Key)))
        {
            fail("goal", "A search needs a goal, such as {\"metric\": \"infected error\", \"aim\": \"lowest\"}: a number of the run's " +
                         "result or a metric, and lowest, highest or the number to come near.");
            return null;
        }
        if (goal["aim"] is null || Text(goal["aim"]) is "lowest" or "highest")
            return new SweepGoal(metric, Text(goal["aim"]) == "highest", null);
        if (Number(goal["aim"]) is { } target)
            return new SweepGoal(metric, false, target);
        fail("goal.aim", "aim must be lowest, highest or a number.");
        return null;
    }

    private static SweepAxis? ParseAxis(string name, JsonNode? node, SweepParam? param, bool sampled, string field, Action<string, string> fail)
    {
        if (name.Length is 0 or > 64)
        {
            fail(field, "A parameter name is 1 to 64 characters.");
            return null;
        }

        if (node is JsonArray list)
        {
            if (list.Count is 0 or > MaxAxisValues)
            {
                fail(field, $"An axis has 1 to {MaxAxisValues} values.");
                return null;
            }
            var values = new List<JsonNode>();
            foreach (var item in list)
            {
                if (item is not JsonValue value || value.GetValueKind() is not (JsonValueKind.Number or JsonValueKind.String or JsonValueKind.True or JsonValueKind.False))
                {
                    fail(field, "Axis values are numbers, booleans or text.");
                    return null;
                }
                if (param is not null && CheckValue(param, value) is { } problem)
                {
                    fail(field, problem);
                    return null;
                }
                values.Add(Canonical(value, param));
            }
            return new SweepAxis(name, values, null);
        }

        if (node is not JsonObject range)
        {
            fail(field, "An axis is a list of values, or a range {from, to, count, log}.");
            return null;
        }
        foreach (var key in range.Select(p => p.Key).Where(k => !RangeKeys.Contains(k) || (k == "integer" && param is not null)))
        {
            fail(field, $"A range has from, to, count and log; not {key}.");
            return null;
        }
        if (param is not null && param.Kind is not ("number" or "integer"))
        {
            fail(field, $"{name} is a {param.Kind} parameter: list its values instead of a range.");
            return null;
        }
        if (Number(range["from"]) is not { } from || Number(range["to"]) is not { } to)
        {
            fail(field, "A range needs from and to (numbers).");
            return null;
        }
        var log = false;
        if (range["log"] is { } logNode)
        {
            if (logNode.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            {
                fail(field, "log is true or false.");
                return null;
            }
            log = logNode.GetValue<bool>();
        }
        if (log && (from <= 0 || to <= 0))
        {
            fail(field, "A log range needs from and to above 0.");
            return null;
        }
        var integer = param?.Kind == "integer" || (param is null && range["integer"] is JsonValue flag && flag.GetValueKind() == JsonValueKind.True);
        if (integer && Math.Ceiling(Math.Min(from, to)) > Math.Floor(Math.Max(from, to)))
        {
            fail(field, $"{name} is an integer parameter, and no whole number lies from {Format(from)} to {Format(to)}.");
            return null;
        }
        if (param is not null)
        {
            foreach (var end in new[] { from, to })
            {
                if (param.Min is { } min && end < min || param.Max is { } max && end > max)
                {
                    fail(field, $"{name} must be within {Bounds(param)}; the range goes from {Format(from)} to {Format(to)}.");
                    return null;
                }
            }
        }

        int? count = null;
        if (range["count"] is { } countNode)
        {
            if (Whole(countNode) is not { } c || c is < 1 or > MaxAxisValues)
            {
                fail(field, $"count must be a whole number from 1 to {MaxAxisValues}.");
                return null;
            }
            count = (int)c;
        }
        var spec = new SweepRange(from, to, count, log, integer);
        if (sampled)
            return new SweepAxis(name, null, spec);
        if (count is null)
        {
            fail(field, "A range in a grid needs count: how many values from from to to.");
            return null;
        }
        return new SweepAxis(name, Expand(spec), null);
    }

    /// <summary>A grid range's values: evenly or geometrically spaced, rounded, integer repeats dropped.</summary>
    public static IReadOnlyList<JsonNode> Expand(SweepRange range)
    {
        var count = range.Count ?? 1;
        var values = new List<JsonNode>(count);
        var seen = new HashSet<double>();
        for (var i = 0; i < count; i++)
        {
            double value;
            if (count == 1 || i == 0)
                value = range.From;
            else if (i == count - 1)
                value = range.To;
            else
            {
                var f = (double)i / (count - 1);
                value = range.Log
                    ? range.From * Math.Pow(range.To / range.From, f)
                    : range.From + (range.To - range.From) * f;
            }
            value = range.Integer ? RoundHalfAway(value) : Significant(value);
            if (seen.Add(value))
                values.Add(NumberNode(value, range.Integer));
        }
        return values;
    }

    /// <summary>An axis' value at <paramref name="u"/>, from 0 to 1 along it.</summary>
    private static JsonNode At(SweepAxis axis, double u)
    {
        if (axis.Values is { } values)
            return values[Math.Min(values.Count - 1, (int)(u * values.Count))].DeepClone();

        var range = axis.Range!;
        var lo = Math.Min(range.From, range.To);
        var hi = Math.Max(range.From, range.To);
        if (range.Integer && !range.Log)
        {
            var first = Math.Ceiling(lo);
            var span = Math.Floor(hi) - first + 1;
            return NumberNode(first + Math.Min(span - 1, Math.Floor(u * span)), integer: true);
        }
        var value = range.Log ? Math.Exp(Math.Log(lo) + u * (Math.Log(hi) - Math.Log(lo))) : lo + u * (hi - lo);
        if (range.Integer)
            return NumberNode(Math.Clamp(RoundHalfAway(value), Math.Ceiling(lo), Math.Floor(hi)), integer: true);
        return NumberNode(Math.Clamp(Significant(value), lo, hi), integer: false);
    }

    /// <summary>Why <paramref name="value"/> isn't a value of <paramref name="param"/>, or null when it is.</summary>
    public static string? CheckValue(SweepParam param, JsonNode? value)
    {
        var kind = value?.GetValueKind();
        switch (param.Kind)
        {
            case "boolean":
                return kind is JsonValueKind.True or JsonValueKind.False ? null : $"{param.Name} is a boolean parameter: true or false.";
            case "choice":
                return param.Options.Any(o => JsonNode.DeepEquals(o, value))
                    ? null
                    : $"{param.Name} must be one of {string.Join(", ", param.Options.Select(o => o?.ToJsonString()))}.";
            case "number":
            case "integer":
                if (kind != JsonValueKind.Number || Number(value) is not { } number)
                    return $"{param.Name} is {(param.Kind == "integer" ? "an integer" : "a number")} parameter: give numbers.";
                if (param.Kind == "integer" && Math.Floor(number) != number)
                    return $"{param.Name} is an integer parameter: {Format(number)} isn't a whole number.";
                if (param.Min is { } min && number < min || param.Max is { } max && number > max)
                    return $"{param.Name} must be within {Bounds(param)}; {Format(number)} isn't.";
                return null;
            default:
                return null;
        }
    }

    private static JsonNode Canonical(JsonValue value, SweepParam? param) =>
        param?.Kind == "integer" && Number(value) is { } whole ? JsonValue.Create((long)whole) : value.DeepClone();

    private static JsonObject RangeJson(SweepRange range)
    {
        var json = new JsonObject { ["from"] = range.From, ["to"] = range.To };
        if (range.Count is { } count)
            json["count"] = count;
        json["log"] = range.Log;
        if (range.Integer)
            json["integer"] = true;
        return json;
    }

    private static string Bounds(SweepParam param) =>
        param.Min is { } min && param.Max is { } max ? $"{Format(min)} to {Format(max)}"
        : param.Min is { } lower ? $"{Format(lower)} or more"
        : $"{Format(param.Max!.Value)} or less";

    /// <summary>Half away from zero, as the local server's Python rounds too (not Python's own half-to-even).</summary>
    public static double RoundHalfAway(double value) => Math.Round(value, MidpointRounding.AwayFromZero);

    /// <summary>12 significant digits, so 0.1 + 0.2 shows as 0.3.</summary>
    public static double Significant(double value) =>
        double.Parse(value.ToString("G12", CultureInfo.InvariantCulture), CultureInfo.InvariantCulture);

    internal static JsonNode NumberNode(double value, bool integer) =>
        integer || (Math.Floor(value) == value && Math.Abs(value) < 1e15) ? JsonValue.Create((long)value) : JsonValue.Create(value);

    private static int? Resource(JsonObject input, string key) =>
        input[key] is { } node && Whole(node) is { } value && value is >= int.MinValue and <= int.MaxValue ? (int)value : null;

    private static string? Text(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static double? Number(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;

    private static long? Whole(JsonNode? node) =>
        Number(node) is { } d && Math.Floor(d) == d && Math.Abs(d) < 9e15 ? (long)d : null;

    private static string Format(double value) => value.ToString("G12", CultureInfo.InvariantCulture);
}

/// <summary>
/// SplitMix64 (Steele, Lea and Flood), the generator of random samples and searches: tiny, and the same in the local server's Python
/// (<c>chaox._sweep_spec</c>), so a random spec with the same <c>sampleSeed</c> draws the same points there.
/// </summary>
public sealed class SplitMix64(ulong seed)
{
    private ulong _state = seed;

    public ulong Next()
    {
        unchecked
        {
            _state += 0x9E3779B97F4A7C15UL;
            var z = _state;
            z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9UL;
            z = (z ^ (z >> 27)) * 0x94D049BB133111EBUL;
            return z ^ (z >> 31);
        }
    }

    /// <summary>Uniform in [0, 1): the top 53 bits.</summary>
    public double NextDouble() => (Next() >> 11) * (1.0 / (1UL << 53));
}
