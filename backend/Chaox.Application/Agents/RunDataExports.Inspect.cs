using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using Chaox.Domain.Runs;

namespace Chaox.Application.Agents;

public sealed partial class RunDataExports
{
    /// <summary>
    /// Inspect a complete metric stream, independent of preview sampling and the raw export row cap.
    /// Empty readings count toward coverage, never toward extrema. Reject corrupt or incomplete files
    /// instead of citing a prefix. Each observation's URL goes through the app's regular permission checks.
    /// </summary>
    public async Task<JsonObject> InspectAsync(
        Run run, string? url, string metric, int from, int to, double? threshold, string? relation,
        int maxPoints, CancellationToken cancellationToken)
    {
        RequireRecording(run);
        var manifest = await files.ManifestAsync(run, cancellationToken);
        if (manifest is null)
            throw ToolErrorException.NotFound("The recording is unavailable.");
        var channel = ((manifest["channels"] as JsonObject)?["items"] as JsonObject)?[metric] as JsonObject;
        var unit = channel?["unit"] is JsonValue label && label.TryGetValue<string>(out var u) && u.Length <= 128 ? u : null;
        var open = await files.OpenAsync(run, RunFiles.Metrics, cancellationToken, 512L * 1024 * 1024)
                   ?? throw ToolErrorException.NotFound("The run has no recorded metrics.");
        using var reader = await open(cancellationToken);

        JsonObject? Point(Observation? row) => row is null ? null : new JsonObject
        {
            ["step"] = row.Step,
            ["t"] = row.Time,
            ["value"] = row.Value,
            ["url"] = url is null ? null : $"{url}&step={row.Step}&metric={Uri.EscapeDataString(metric)}"
        };

        var points = new JsonArray();
        Observation? min = null, max = null, first = null;
        var rows = 0;
        var missing = 0;
        var observed = false;
        await foreach (var reading in RecordingRows.VerifiedMetricsAsync(
            reader, manifest["metrics"] as JsonObject, run.StepsCompleted, cancellationToken))
        {
            if (reading.Name != metric)
                continue;
            observed = true;
            if (reading.Step < from || reading.Step > to)
                continue;
            var value = reading.Value;
            var row = new Observation(reading.Step, reading.T, value);
            rows++;
            if (points.Count < maxPoints)
                points.Add(Point(row));
            if (value is null)
            {
                missing++;
                continue;
            }
            if (min is null || value < min.Value)
                min = row;
            if (max is null || value > max.Value)
                max = row;
            if (first is null && threshold.HasValue && (relation == "at_most" ? value <= threshold : value >= threshold))
                first = row;
        }
        if (!observed && (string?)channel?["kind"] != "metric")
            throw ToolErrorException.NotFound("The run did not record this metric.");

        return new JsonObject
        {
            ["run_id"] = run.Id.ToString("D"),
            ["status"] = run.Status.ToWire(),
            ["steps_completed"] = run.StepsCompleted,
            ["metric"] = metric,
            ["unit"] = unit,
            ["from_step"] = from,
            ["to_step"] = to,
            ["rows"] = rows,
            ["missing"] = missing,
            ["truncated"] = rows > points.Count,
            ["points"] = points,
            ["min"] = Point(min),
            ["max"] = Point(max),
            ["threshold"] = threshold,
            ["relation"] = relation,
            ["first_match"] = Point(first)
        };
    }

    private sealed record Observation(int Step, double Time, double? Value);
}
