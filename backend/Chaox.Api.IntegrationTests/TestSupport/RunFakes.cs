using System.Collections.Concurrent;
using System.Globalization;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Chaox.Application.Runs;
using Chaox.Infrastructure.Http;
using Chaox.Application.Runs.Services;
using Chaox.Application.Storage;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// A cloudrunner that keeps runs in memory (C10). Submissions are recorded; their status is what a test sets with
/// <see cref="Report"/> (or <see cref="CompleteOnSubmit"/>), and hooks let a test act in the middle of a submission.
/// </summary>
public sealed class FakeCloudRunner : ICloudRunnerService
{
    public ConcurrentDictionary<Guid, RunSubmission> Submitted { get; } = new();

    /// <summary>Runs the fake thinks are going (submitted and not cancelled).</summary>
    public ConcurrentDictionary<Guid, bool> LiveRuns { get; } = new();

    public ConcurrentBag<Guid> CancelledRuns { get; } = [];

    public ConcurrentQueue<CheckRequest> Checks { get; } = new();

    private readonly ConcurrentDictionary<Guid, RunStatusReport> _status = new();

    public int Submissions => Submitted.Count;

    /// <summary>Refuse submissions (as a 400 would).</summary>
    public bool RefuseSubmissions { get; set; }

    /// <summary>Throw from cancels (the run can't be stopped).</summary>
    public bool FailCancels { get; set; }

    /// <summary>Throw from status requests (the cloudrunner is unreachable).</summary>
    public bool FailStatus { get; set; }

    /// <summary>How long a status request takes before it answers (or fails), as a slow or hung cloudrunner's.</summary>
    public TimeSpan StatusLatency { get; set; }

    private int _statusInFlight;
    private int _statusRequests;
    private int _maxStatusInFlight;

    /// <summary>Status requests made.</summary>
    public int StatusRequests => Volatile.Read(ref _statusRequests);

    /// <summary>The most status requests that were in flight at once.</summary>
    public int MaxStatusInFlight => Volatile.Read(ref _maxStatusInFlight);

    /// <summary>Report each submitted run completed at once (its status; no callback).</summary>
    public bool CompleteOnSubmit { get; set; }

    /// <summary>Before the run is created on the cloudrunner (inside the submission request).</summary>
    public Func<Guid, Task>? BeforeRunCreated { get; set; }

    /// <summary>After the run is created, before the submission request answers.</summary>
    public Func<Guid, Task>? AfterRunCreated { get; set; }

    /// <summary>What <c>/check</c> answers; the default is an ok result with one parameter.</summary>
    public Func<CheckRequest, CheckResult> CheckResponse { get; set; } = _ => Ok();

    /// <summary>While a check runs, before it answers.</summary>
    public Func<CheckRequest, Task>? DuringCheck { get; set; }

    public static CheckResult Ok(string paramsJson = """[{"name":"n","kind":"integer","default":5,"min":1,"max":10}]""", string? runtime = "0.3.0")
    {
        var chaox = runtime is null ? "" : $"\"chaox\":\"{runtime}\",";
        var json = "{\"ok\":true,\"problems\":[],\"params\":" + paramsJson + ",\"settings\":{\"steps\":10,\"dt\":0.1},\"seed\":0," +
                   chaox + "\"channels\":{\"order\":[],\"items\":{}}}";
        using var document = JsonDocument.Parse(json);
        return new CheckResult(document.RootElement);
    }

    public static CheckResult Failed(string message, int line)
    {
        using var document = JsonDocument.Parse(
            $$"""{"ok":false,"problems":[{"severity":"error","message":"{{message}}","line":{{line}},"phase":"load"}],"params":[]}""");
        return new CheckResult(document.RootElement);
    }

    public async Task<CheckResult> CheckAsync(CheckRequest request, CancellationToken cancellationToken = default)
    {
        Checks.Enqueue(request);
        if (DuringCheck is { } during)
            await during(request);
        return CheckResponse(request);
    }

    public async Task<RunSubmissionResult> SubmitRunAsync(RunSubmission request, CancellationToken cancellationToken = default)
    {
        if (RefuseSubmissions)
            return new RunSubmissionResult(false, "refused");
        if (BeforeRunCreated is { } before)
            await before(request.RunId);

        Submitted.TryAdd(request.RunId, request);
        LiveRuns[request.RunId] = true;
        _status[request.RunId] = CompleteOnSubmit
            ? Completed(request.RunId, durationSeconds: 3)
            : new RunStatusReport(request.RunId, "queued");

        if (AfterRunCreated is { } after)
            await after(request.RunId);
        return new RunSubmissionResult(true);
    }

    public async Task<RunStatusReport?> GetRunStatusAsync(Guid runId, CancellationToken cancellationToken = default)
    {
        Interlocked.Increment(ref _statusRequests);
        var inFlight = Interlocked.Increment(ref _statusInFlight);
        try
        {
            int max;
            while (inFlight > (max = Volatile.Read(ref _maxStatusInFlight)) &&
                   Interlocked.CompareExchange(ref _maxStatusInFlight, inFlight, max) != max)
            {
            }
            if (StatusLatency > TimeSpan.Zero)
                await Task.Delay(StatusLatency, cancellationToken);
            if (FailStatus)
                throw new CloudRunnerUnavailableException("unreachable");
            return _status.TryGetValue(runId, out var status) ? status : null;
        }
        finally
        {
            Interlocked.Decrement(ref _statusInFlight);
        }
    }

    /// <summary>How long a cancel takes before it is done.</summary>
    public TimeSpan CancelLatency { get; set; }

    /// <summary>
    /// Whether a cancel answers the run's final status (200), as the cloudrunner does for a run it holds: canceled, with
    /// its start and run time if it was running, or its end if it had ended. False: 204, as for one only the executor knew.
    /// </summary>
    public bool AnswerCancels { get; set; } = true;

    public async Task<RunStatusReport?> CancelRunAsync(Guid runId, CancellationToken cancellationToken = default)
    {
        if (CancelLatency > TimeSpan.Zero)
            await Task.Delay(CancelLatency, cancellationToken);
        if (FailCancels)
            throw new CloudRunnerUnavailableException("can't stop it");
        CancelledRuns.Add(runId);
        LiveRuns.TryRemove(runId, out _);
        _status.TryRemove(runId, out var known);
        if (!AnswerCancels || known is null)
            return null;
        if (known.Status is "completed" or "time_limit" or "failed" or "error" or "canceled")
            return known;
        var now = DateTime.UtcNow;
        return known.StartedAt is { } started
            ? new RunStatusReport(runId, "canceled", known.StepsCompleted, started, now, Math.Ceiling((now - started).TotalSeconds), 1000)
            : new RunStatusReport(runId, "canceled", known.StepsCompleted, null, now, null, 1000);
    }

    /// <summary>Sets what <c>GET /run/{id}</c> answers (as if the run moved on with its callback lost).</summary>
    public void Report(RunStatusReport report) => _status[report.RunId] = report;

    /// <summary>Forgets a run (as a restarted process executor would).</summary>
    public void Forget(Guid runId) => _status.TryRemove(runId, out _);

    public static RunStatusReport Completed(Guid runId, double durationSeconds = 10, string status = "completed", string bucket = "chaox") =>
        new(runId, status, 100, DateTime.UtcNow.AddSeconds(-durationSeconds), DateTime.UtcNow, durationSeconds, 1000,
            $"s3://{bucket}/runs/{runId}", JsonDocument.Parse("""{"mean":1.5}""").RootElement.Clone(), null);
}

/// <summary>Object storage in memory (S3 URIs), for recordings.</summary>
public sealed class InMemoryObjectStorage : IObjectStorage
{
    public ConcurrentDictionary<string, (byte[] Bytes, string? ContentType)> Objects { get; } = new(StringComparer.Ordinal);

    /// <summary>Make deletes fail (storage unreachable).</summary>
    public bool FailDeletes { get; set; }

    public StorageProvider Provider => StorageProvider.S3;

    /// <summary>The objects whose content arrived as an in-memory copy (a <see cref="MemoryStream"/>), not streamed.</summary>
    public ConcurrentDictionary<string, bool> UploadedFromMemory { get; } = new(StringComparer.Ordinal);

    /// <summary>Called before an upload is stored, with its URI (something happening while it is under way).</summary>
    public Func<string, Task>? BeforeUpload { get; set; }

    /// <summary>Called when streaming begins, after any metadata lookup.</summary>
    public Func<string, Stream, Task>? BeforeDownload { get; set; }

    /// <summary>Called after a prefix was deleted, with the prefix (an upload landing just after).</summary>
    public Action<string>? AfterDeletePrefix { get; set; }

    public async Task UploadAsync(string uri, Stream content, string? contentType = null, CancellationToken cancellationToken = default)
    {
        if (BeforeUpload is { } before)
            await before(uri);
        UploadedFromMemory[uri] = content is MemoryStream;
        using var buffer = new MemoryStream();
        await content.CopyToAsync(buffer, cancellationToken);
        Objects[uri] = (buffer.ToArray(), contentType);
    }

    public ConcurrentBag<string> Downloaded { get; } = [];

    public Task<byte[]?> DownloadAsync(string uri, CancellationToken cancellationToken = default)
    {
        Downloaded.Add(uri);
        return Task.FromResult(Objects.TryGetValue(uri, out var o) ? o.Bytes : null);
    }

    public async Task<string?> DownloadStringAsync(string uri, CancellationToken cancellationToken = default) =>
        await DownloadAsync(uri, cancellationToken) is { } bytes ? Encoding.UTF8.GetString(bytes) : null;

    /// <summary>How long reading an object's size takes (a slow store).</summary>
    public TimeSpan InfoLatency { get; set; }

    /// <summary>Make reading an object's size fail (storage unreachable).</summary>
    public bool FailReads { get; set; }

    public async Task<StoredObjectInfo?> GetInfoAsync(string uri, CancellationToken cancellationToken = default)
    {
        if (FailReads)
            throw new IOException("storage unreachable: s3://chaox (secret endpoint detail)");
        if (InfoLatency > TimeSpan.Zero)
            await Task.Delay(InfoLatency, cancellationToken);
        return Objects.TryGetValue(uri, out var o) ? new StoredObjectInfo(o.Bytes.Length) : null;
    }

    public async Task<bool> DownloadToAsync(string uri, Stream destination, CancellationToken cancellationToken = default)
    {
        if (BeforeDownload is { } before)
            await before(uri, destination);
        if (!Objects.TryGetValue(uri, out var o))
            return false;
        await destination.WriteAsync(o.Bytes, cancellationToken);
        return true;
    }

    public Task<byte[]?> DownloadHeadAsync(string uri, int maxBytes, CancellationToken cancellationToken = default)
    {
        if (FailReads)
            throw new IOException("storage unreachable: s3://chaox (secret endpoint detail)");
        return Task.FromResult(Objects.TryGetValue(uri, out var o) ? o.Bytes[..Math.Min(maxBytes, o.Bytes.Length)] : null);
    }

    public Task DeleteAsync(string uri, CancellationToken cancellationToken = default)
    {
        if (FailDeletes)
            throw new IOException("storage unreachable");
        Objects.TryRemove(uri, out _);
        return Task.CompletedTask;
    }

    /// <summary>Make copies fail (storage unreachable).</summary>
    public bool FailCopies { get; set; }

    public Task<bool> CopyAsync(string sourceUri, string destinationUri, CancellationToken cancellationToken = default)
    {
        if (FailCopies)
            throw new IOException("storage unreachable");
        if (!Objects.TryGetValue(sourceUri, out var o))
            return Task.FromResult(false);
        Objects[destinationUri] = o;
        return Task.FromResult(true);
    }

    public Task<long> SizeOfPrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        if (FailReads)
            throw new IOException("storage unreachable: s3://chaox (secret endpoint detail)");
        return Task.FromResult(Objects.Where(o => o.Key.StartsWith(prefixUri, StringComparison.Ordinal)).Sum(o => (long)o.Value.Bytes.Length));
    }

    public Task<int> DeletePrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        if (FailDeletes)
            throw new IOException("storage unreachable");
        var keys = Objects.Keys.Where(k => k.StartsWith(prefixUri, StringComparison.Ordinal)).ToList();
        foreach (var key in keys)
            Objects.TryRemove(key, out _);
        AfterDeletePrefix?.Invoke(prefixUri);
        return Task.FromResult(keys.Count);
    }

    /// <summary>Puts a small, valid C4 recording under <c>runs/{id}/</c>.</summary>
    public void PutRecording(Guid runId, string bucket = "chaox", string runtime = "0.3.0")
    {
        var prefix = $"s3://{bucket}/runs/{runId}/";
        Objects[prefix + "run.json"] = (Encoding.UTF8.GetBytes(
            $$"""{"format":"chaox-run/1","chaox":"{{runtime}}","params":{"n":30,"wrap":true},"steps":10,"dt":0.5,"record_every":2,"status":"completed"}"""), "application/json");
        Objects[prefix + "sim.py"] = (Encoding.UTF8.GetBytes("def setup(sim): pass\n"), "text/plain");
        Objects[prefix + "metrics.csv"] = (Encoding.UTF8.GetBytes("step,t,name,value\n1,0.5,x,1\n"), "text/csv");
        Objects[prefix + "frames/000000.cxf.gz"] = ([0x1f, 0x8b, 8, 0, 0, 0, 0, 0], "application/gzip");
    }
}

/// <summary>
/// Signed cloudrunner callbacks: <c>X-Chaox-Timestamp</c> and <c>X-Chaox-Signature</c> over the method, path, timestamp
/// and body, as the cloudrunner signs them.
/// </summary>
public static class Callbacks
{
    public static Task<HttpResponseMessage> PostAsync(HttpClient client, Guid runId, object body, string? secret = ChaoxApiFactory.CallbackSecret) =>
        PostJsonAsync(client, $"/api/runs/{runId}/callback", JsonSerializer.Serialize(body, new JsonSerializerOptions(JsonSerializerDefaults.Web)), secret);

    public static Task<HttpResponseMessage> PostJsonAsync(HttpClient client, string path, string json, string? secret = ChaoxApiFactory.CallbackSecret)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        if (secret is not null)
            AddSignature(request, secret, path, json);
        return client.SendAsync(request);
    }

    /// <summary>A callback with this <paramref name="signature"/> and a current timestamp (or none at all with null).</summary>
    public static Task<HttpResponseMessage> PostRawAsync(HttpClient client, string path, string json, string? signature)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        if (signature is not null)
        {
            request.Headers.Add(ServiceRequestSigner.TimestampHeader, DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture));
            request.Headers.Add(ServiceRequestSigner.SignatureHeader, signature);
        }
        return client.SendAsync(request);
    }

    /// <summary>Signs <paramref name="request"/> as the cloudrunner does, at <paramref name="at"/> (now by default).</summary>
    public static void AddSignature(HttpRequestMessage request, string secret, string path, string json, DateTimeOffset? at = null)
    {
        var timestamp = (at ?? DateTimeOffset.UtcNow).ToUnixTimeSeconds();
        request.Headers.Add(ServiceRequestSigner.TimestampHeader, timestamp.ToString(CultureInfo.InvariantCulture));
        request.Headers.Add(ServiceRequestSigner.SignatureHeader,
            ServiceRequestSigner.Sign(secret, "POST", path, timestamp, Encoding.UTF8.GetBytes(json)));
    }
}

/// <summary>Helpers for reading run responses.</summary>
public static class RunApi
{
    public static async Task<Guid> CreateSimulationIdAsync(this HttpClient client, string? source = null, bool isPublic = false)
    {
        var created = await client.CreateSimulationAsync(new { name = "Sim", sourceCode = source, isPublic });
        created.EnsureSuccessStatusCode();
        return (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }
}
