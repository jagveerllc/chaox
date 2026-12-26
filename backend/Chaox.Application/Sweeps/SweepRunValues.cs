using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Domain.Runs;

namespace Chaox.Application.Sweeps;

/// <summary>
/// What a sweep keeps of one of its ended runs: its summary's numbers (from the run's record) and the last value of
/// each metric (from its recording's <c>metrics.csv</c>, read as a stream): the spec's <c>metrics</c>, or every metric
/// the recording lists (at most 64, as a run has at most 64 channels).
/// </summary>
public sealed class SweepRunValues(RecordingFiles files)
{
    public async Task<JsonObject> ReadAsync(Run run, IReadOnlyList<string>? metrics, CancellationToken cancellationToken)
    {
        var last = new Dictionary<string, double?>(StringComparer.Ordinal);
        var manifest = files.Available(run) ? await files.ManifestAsync(run, cancellationToken) : null;
        if (manifest is not null)
        {
            var section = manifest["metrics"] as JsonObject;
            var listed = section?["names"] is JsonArray names
                ? names.Select(n => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null).OfType<string>().ToList()
                : null;
            var wanted = metrics?.ToHashSet(StringComparer.Ordinal)
                         ?? listed?.Take(RunResults.MaxMetrics).ToHashSet(StringComparer.Ordinal);
            if (await files.OpenMetricsAsync(run, section, cancellationToken) is { } open)
            {
                using var reader = await open(cancellationToken);
                await foreach (var row in RecordingRows.VerifiedMetricsAsync(reader, section, run.StepsCompleted, cancellationToken))
                {
                    if (wanted is not null ? wanted.Contains(row.Name) : last.ContainsKey(row.Name) || last.Count < RunResults.MaxMetrics)
                        last[row.Name] = row.Value;
                }
            }
        }
        return WithHorizon(SweepTables.RunValues(run.SummaryJson, last), run, manifest);
    }

    public static JsonObject WithHorizon(JsonObject values, Run run, JsonObject? manifest = null)
    {
        var steps = SweepHorizon.Number<int>(manifest?["steps"]) ?? run.Steps;
        var dt = SweepHorizon.Number<double>(manifest?["dt"]) ?? run.Dt;
        var completed = SweepHorizon.Number<int>(manifest?["steps_completed"]);
        // Contradictory recording and callback metadata must never qualify a run for comparisons.
        if (completed is not null && completed != run.StepsCompleted || dt is { } d && !double.IsFinite(d))
            dt = null;
        return new SweepHorizon(steps, run.StepsCompleted, dt).Store(values);
    }
}
