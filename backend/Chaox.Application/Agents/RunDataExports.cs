using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Application.Runs;
using Chaox.Domain.Runs;

namespace Chaox.Application.Agents;

/// <summary>What <c>get_run_data</c> asked for.</summary>
/// <param name="Logs">Log entries; else metric rows.</param>
/// <param name="Names">Only these metrics (null: all).</param>
/// <param name="Every">Only steps that are a multiple of this (log entries without a step only when it is 1).</param>
/// <param name="Json">JSON rows; else CSV text with a header.</param>
public sealed record RunDataRequest(bool Logs, IReadOnlySet<string>? Names, int Every, bool Json, int MaxRows)
{
    public const int MaxRowsLimit = 100_000;
    public const int MaxNames = 64;

    /// <summary>
    /// The request as a canonical query string (<c>what=…&amp;names=…&amp;every=…&amp;format=…&amp;max_rows=…</c>, names
    /// sorted and escaped), which a signed data link carries and signs.
    /// </summary>
    public string ToQuery()
    {
        var query = new StringBuilder("what=").Append(Logs ? "logs" : "metrics");
        if (Names is { Count: > 0 })
            query.Append("&names=").Append(string.Join(',', Names.Order(StringComparer.Ordinal).Select(Uri.EscapeDataString)));
        query.Append("&every=").Append(Every.ToString(CultureInfo.InvariantCulture))
            .Append("&format=").Append(Json ? "json" : "csv")
            .Append("&max_rows=").Append(MaxRows.ToString(CultureInfo.InvariantCulture));
        return query.ToString();
    }

    /// <summary>
    /// Reads the request back from a data link's query string as received: <c>names</c> is escaped once, and decoding the whole
    /// query first would turn an escaped <c>,</c> into a separator. Null when it isn't one.
    /// </summary>
    public static RunDataRequest? ParseRaw(string? rawQuery)
    {
        var values = (rawQuery ?? string.Empty).TrimStart('?').Split('&').Select(pair => pair.Split('=', 2))
            .Where(pair => pair.Length == 2).ToLookup(pair => pair[0], pair => pair[1]);
        return Parse(values["what"].FirstOrDefault(), values["names"].FirstOrDefault(), values["every"].FirstOrDefault(),
            values["format"].FirstOrDefault(), values["max_rows"].FirstOrDefault());
    }

    /// <summary>
    /// Reads a request from a data link's values; <paramref name="names"/> is the escaped, comma-separated list as the
    /// link carries it. Null when they aren't one.
    /// </summary>
    public static RunDataRequest? Parse(string? what, string? names, string? every, string? format, string? maxRows)
    {
        if (what is not ("metrics" or "logs") || format is not ("csv" or "json") ||
            !int.TryParse(every, NumberStyles.None, CultureInfo.InvariantCulture, out var step) || step < 1 ||
            !int.TryParse(maxRows, NumberStyles.None, CultureInfo.InvariantCulture, out var max) || max is < 1 or > MaxRowsLimit)
            return null;
        HashSet<string>? set = null;
        if (!string.IsNullOrEmpty(names))
        {
            try
            {
                set = names.Split(',').Select(Uri.UnescapeDataString).ToHashSet(StringComparer.Ordinal);
            }
            catch (UriFormatException)
            {
                return null;
            }
            if (set.Count > MaxNames)
                return null;
        }
        return new RunDataRequest(what == "logs", set, step, format == "json", max);
    }
}

/// <summary>
/// <c>get_run_data</c> (C12): a run's metric rows or log entries, filtered, as CSV or JSON, read from the recording as
/// they are needed. Up to 256 KB comes back inline; for larger data the answer counts the rows and returns a signed
/// link (<see cref="ISignedLinks"/>, 15 minutes) whose use streams the same rows: nothing is written.
/// </summary>
public sealed partial class RunDataExports(RecordingFiles files, ISignedLinks links)
{
    /// <summary>The most data sent inline, in bytes of UTF-8.</summary>
    public const int MaxInlineBytes = 256 * 1024;

    public async Task<JsonObject> GetAsync(Run run, RunDataRequest request, CancellationToken cancellationToken)
    {
        var text = new StringBuilder();
        var bytes = 0L;
        var inline = true;
        void Append(string piece)
        {
            if (!inline)
                return;
            bytes += Encoding.UTF8.GetByteCount(piece);
            if (bytes > MaxInlineBytes)
            {
                inline = false;
                text.Clear();
                return;
            }
            text.Append(piece);
        }

        Append(request.Json ? "[" : Header(request));
        var open = await OpenAsync(run, request, cancellationToken);
        var (rows, truncated) = await ForEachRowAsync(open, request, (row, index) =>
        {
            Append(request.Json && index > 0 ? "," + row : row);
            return ValueTask.CompletedTask;
        }, cancellationToken);
        if (request.Json)
            Append("]");

        var result = new JsonObject { ["format"] = request.Json ? "json" : "csv", ["rows"] = rows, ["truncated"] = truncated };
        if (inline)
            result["data"] = request.Json ? JsonNode.Parse(text.ToString()) : text.ToString();
        else
            result["download_url"] = links.Create($"/api/runs/{run.Id:D}/data?{request.ToQuery()}");
        return result;
    }

    /// <summary>Resolve the source once. A signed download counts it before any rows are read or sent.</summary>
    public async Task<Func<CancellationToken, Task<TextReader>>?> OpenAsync(
        Run run, RunDataRequest request, CancellationToken cancellationToken, Func<long, Task>? count = null)
    {
        RequireRecording(run);
        var manifest = await files.ManifestAsync(run, cancellationToken);
        var path = request.Logs
            ? (string?)(manifest?["logs"] as JsonObject)?["file"] ?? RunFiles.Logs
            : (string?)(manifest?["metrics"] as JsonObject)?["file"] ?? RunFiles.Metrics;
        return await files.OpenAsync(run, path, cancellationToken, count: count);
    }

    /// <summary>Streams the rows a signed data link stands for.</summary>
    public static async Task WriteAsync(Func<CancellationToken, Task<TextReader>>? open, RunDataRequest request, TextWriter writer, CancellationToken cancellationToken)
    {
        await writer.WriteAsync(request.Json ? "[" : Header(request));
        await ForEachRowAsync(open, request, async (row, index) =>
        {
            if (request.Json && index > 0)
                await writer.WriteAsync(',');
            await writer.WriteAsync(row);
        }, cancellationToken);
        if (request.Json)
            await writer.WriteAsync(']');
        await writer.FlushAsync(cancellationToken);
    }

    public static string ContentType(RunDataRequest request) => request.Json ? "application/json" : "text/csv; charset=utf-8";

    public static string FileName(RunDataRequest request) => (request.Logs ? "logs" : "metrics") + (request.Json ? ".json" : ".csv");

    private static string Header(RunDataRequest request) => request.Logs ? "step,t,level,message\n" : "step,t,name,value\n";

    private void RequireRecording(Run run)
    {
        if (!files.Available(run))
            throw ToolErrorException.NotFound(run.Status.IsTerminal()
                ? $"Run {run.Id:D} has no recorded data (it ended {run.Status.ToWire()} without a recording)."
                : $"Run {run.Id:D} is still {run.Status.ToWire()}; its data is there once it ends. Call get_run to wait for it.");
    }

    /// <summary>
    /// Calls <paramref name="onRow"/> with each matching row, formatted (a CSV line, or a JSON object), up to
    /// <see cref="RunDataRequest.MaxRows"/>; returns how many and whether more were left.
    /// </summary>
    private static async Task<(int Rows, bool Truncated)> ForEachRowAsync(
        Func<CancellationToken, Task<TextReader>>? open, RunDataRequest request, Func<string, int, ValueTask> onRow, CancellationToken cancellationToken)
    {
        if (open is null)
            return (0, false);

        var rows = 0;
        using var reader = await open(cancellationToken);
        if (request.Logs)
        {
            await foreach (var entry in RecordingRows.LogsAsync(reader, cancellationToken))
            {
                if (request.Every > 1 && (entry.Step is not { } step || step % request.Every != 0))
                    continue;
                if (rows == request.MaxRows)
                    return (rows, true);
                await onRow(request.Json
                    ? RunResults.LogJson(entry).ToJsonString()
                    : $"{entry.Step},{Number(entry.T)},{entry.Level},{RecordingRows.CsvField(entry.Message)}\n", rows);
                rows++;
            }
        }
        else
        {
            await foreach (var row in RecordingRows.MetricsAsync(reader, cancellationToken))
            {
                if ((request.Names is not null && !request.Names.Contains(row.Name)) || row.Step % request.Every != 0)
                    continue;
                if (rows == request.MaxRows)
                    return (rows, true);
                await onRow(request.Json
                    ? new JsonObject { ["step"] = row.Step, ["t"] = row.T, ["name"] = row.Name, ["value"] = row.Value }.ToJsonString()
                    : $"{row.StepText},{row.TText},{RecordingRows.CsvField(row.Name)},{(row.Value is null ? string.Empty : row.ValueText)}\n", rows);
                rows++;
            }
        }
        return (rows, false);
    }

    private static string Number(double? value) =>
        value is { } v ? v.ToString("R", CultureInfo.InvariantCulture) : string.Empty;
}
