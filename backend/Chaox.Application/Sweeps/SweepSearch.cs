using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;

namespace Chaox.Application.Sweeps;

/// <summary>What a search looks for: a result number of the runs, and whether it should be low, high or near a target.</summary>
/// <param name="Metric">A number of <c>summary()</c>, else a metric's last value: by its name (<c>infected error</c>), or as
/// the results' columns have it (<c>summary.peak.day</c>).</param>
/// <param name="Target">The number to come near; null for the lowest or the highest.</param>
public sealed record SweepGoal(string Metric, bool Highest, double? Target)
{
    /// <summary>The columns that may hold the goal's number, the likeliest first.</summary>
    public IReadOnlyList<string> Columns { get; } =
        [SweepTables.SummaryPrefix + Metric, SweepTables.SummaryPrefix + SweepTables.Segment(Metric), Metric];

    /// <summary>The goal's number among a run's values, or null when the run has none.</summary>
    public double? Of(JsonObject values)
    {
        var node = Columns.Select(c => values[c]).FirstOrDefault(v => v is not null);
        return node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && double.IsFinite(v.GetValue<double>()) ? v.GetValue<double>() : null;
    }

    /// <summary>How far a try with this number is from the goal: lower is better, and no number is the worst.</summary>
    public double Distance(double? value) =>
        value is not { } v ? double.PositiveInfinity
        : Target is { } target ? Math.Abs(v - target)
        : Highest ? -v : v;

    public JsonObject ToJson() => new()
    {
        ["metric"] = Metric,
        ["aim"] = Target is { } target ? SweepSpec.NumberNode(target, integer: false) : Highest ? "highest" : "lowest"
    };
}

/// <summary>
/// A search (C15): differential evolution, in rounds. The first round spreads its tries evenly over the axes. In each
/// round after it, every try starts from one of the best so far and moves towards the best of all, and by the difference
/// of two others, and replaces the one it started from when it did at least as well. So the tries crowd together where
/// the goal is met, at a pace the axes' own shape sets.
/// </summary>
/// <remarks>
/// A try is a place in the unit cube, one coordinate per axis, which <see cref="SweepSpec"/> turns into values as it does
/// a random sweep's draws. The tries of a round follow from the spec and how the rounds before it did, and nothing else:
/// they are worked out again wherever they are needed and stored nowhere. So this must never change what an existing
/// spec tries. <c>runtime/src/chaox/_sweep_search.py</c> does the same sums, and the tests of both expect the same tries.
/// </remarks>
public static class SweepSearch
{
    /// <summary>Tries per round: few enough to learn often, enough to tell the axes apart.</summary>
    public static int RoundFor(int axes) => Math.Clamp(2 * axes + 4, 8, 32);

    /// <summary>
    /// The tries of every round whose earlier rounds are in <paramref name="distances"/> (one per try, whole rounds):
    /// for each, its place in the unit cube.
    /// </summary>
    public static List<double[]> Tries(int axes, int samples, int round, long seed, IReadOnlyList<double> distances)
    {
        var rng = new SplitMix64(unchecked((ulong)seed));
        var first = Math.Min(round, samples);
        var tries = new List<double[]>(samples);
        for (var i = 0; i < first; i++)
            tries.Add(new double[axes]);
        for (var a = 0; a < axes; a++)
        {
            // The axis in as many equal parts as tries, each part used once.
            var parts = Enumerable.Range(0, first).ToArray();
            for (var i = first - 1; i > 0; i--)
            {
                var j = Below(i + 1);
                (parts[i], parts[j]) = (parts[j], parts[i]);
            }
            for (var i = 0; i < first; i++)
                tries[i][a] = (parts[i] + rng.NextDouble()) / first;
        }

        var best = Enumerable.Range(0, first).ToArray();
        for (var start = round; start < samples && start <= distances.Count; start += round)
        {
            for (var i = 0; start > round && i < round; i++)
                if (distances[start - round + i] <= distances[best[i]])
                    best[i] = start - round + i;
            var top = tries[best.MinBy(t => distances[t])];
            for (var i = 0; i < Math.Min(round, samples - start); i++)
            {
                // Two others, different from each other and from this one.
                var one = Below(round - 1);
                one += one >= i ? 1 : 0;
                var two = Below(round - 2);
                foreach (var taken in new[] { Math.Min(i, one), Math.Max(i, one) })
                    two += two >= taken ? 1 : 0;

                var from = tries[best[i]];
                var pace = 0.4 + 0.5 * rng.NextDouble();
                var always = Below(axes);
                var next = new double[axes];
                for (var a = 0; a < axes; a++)
                {
                    next[a] = from[a];
                    if (rng.NextDouble() >= 0.9 && a != always)
                        continue;
                    next[a] += pace * (top[a] - from[a]) + pace * (tries[best[one]][a] - tries[best[two]][a]);
                    if (next[a] < 0)
                        next[a] = from[a] * rng.NextDouble();
                    else if (next[a] >= 1)
                        next[a] = 1 - (1 - from[a]) * (1 - rng.NextDouble());
                }
                tries.Add(next);
            }
        }
        return tries;

        int Below(int count) => (int)(rng.NextDouble() * count);
    }

    /// <summary>
    /// The goal's number for a try: the average over its seeds. Null (the worst) when a run of it failed, was stopped, hit
    /// its time limit or has no such number, and while one hasn't ended.
    /// </summary>
    public static double? Reached(SweepSpec spec, IEnumerable<(RunStatus Status, JsonObject Values)> runs)
    {
        double sum = 0;
        var count = 0;
        foreach (var (status, values) in runs)
        {
            if (status != RunStatus.Completed || spec.Goal!.Of(values) is not { } value)
                return null;
            sum += value;
            count++;
        }
        var mean = sum / count;
        return count == spec.Seeds.Count && double.IsFinite(mean) ? mean : null;
    }

    /// <summary>
    /// How the tries of the rounds before run <paramref name="index"/>'s did. No run of a round starts before every run
    /// of the rounds before it has ended (<see cref="SweepScheduler"/>), so a run without a result here never gets one.
    /// </summary>
    public static double[] Distances(SweepSpec spec, IReadOnlyList<SweepResult> results, int index)
    {
        var tries = index / spec.RoundRuns * spec.Round;
        var byTry = results.Where(r => r.Index / spec.Seeds.Count < tries).ToLookup(r => r.Index / spec.Seeds.Count);
        return Enumerable.Range(0, tries)
            .Select(t => spec.Goal!.Distance(Reached(spec, byTry[t].Select(r => (r.Status, SweepTables.Values(r.ValuesJson))))))
            .ToArray();
    }
}
