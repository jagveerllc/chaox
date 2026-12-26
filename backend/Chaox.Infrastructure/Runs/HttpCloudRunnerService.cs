using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Services;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Runs;

/// <summary>
/// The cloudrunner's API (docs/CONTRACTS.md, C10) over HTTP. Requests are signed by the client's message handler
/// (<c>AddServiceRequestSigning</c>); only GETs are retried.
/// </summary>
public sealed class HttpCloudRunnerService : ICloudRunnerService
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    /// <summary>The most a check result may be: it is passed on to the client whole.</summary>
    internal const int MaxCheckResultBytes = 4 * 1024 * 1024;

    private readonly HttpClient _http;
    private readonly ILogger<HttpCloudRunnerService> _logger;
    private readonly TimeSpan _timeout;
    private readonly TimeSpan _checkTimeout;

    public HttpCloudRunnerService(HttpClient http, IOptions<CloudRunnerServiceOptions> options, ILogger<HttpCloudRunnerService> logger)
    {
        _http = http;
        _logger = logger;
        _http.BaseAddress = new Uri(options.Value.BaseUrl.TrimEnd('/') + "/");
        // Each request has its own time (SendAsync): a check waits for its pod to start, the others don't.
        _http.Timeout = Timeout.InfiniteTimeSpan;
        // Control replies are small. Enforce the largest allowed reply even without Content-Length.
        _http.MaxResponseContentBufferSize = MaxCheckResultBytes;
        _timeout = TimeSpan.FromSeconds(Math.Max(1, options.Value.TimeoutSeconds));
        _checkTimeout = TimeSpan.FromSeconds(Math.Max(1, options.Value.CheckTimeoutSeconds));
    }

    public async Task<CheckResult> CheckAsync(CheckRequest request, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject { ["checkId"] = request.CheckId.ToString(), ["personId"] = request.PersonId.ToString(), ["source"] = request.Source };
        if (request.ParamsJson is not null)
            body["params"] = JsonNode.Parse(request.ParamsJson);
        if (request.Seed is { } seed)
            body["seed"] = seed;
        if (request.Static)
            body["static"] = true;
        if (DataJson(request.Data) is { } data)
            body["data"] = data;

        using var response = await SendAsync(HttpMethod.Post, "check", body, "check", cancellationToken, _checkTimeout);
        switch (response.StatusCode)
        {
            case HttpStatusCode.TooManyRequests:
                throw ErrorCode(await ReadErrorAsync(response, cancellationToken)) == CheckTimeUsedCode
                    ? new CheckTimeUsedException(response.Headers.RetryAfter?.Delta ?? TimeSpan.FromMinutes(1))
                    : new CheckBusyException();
            case HttpStatusCode.GatewayTimeout:
                throw new CheckTimedOutException();
            case HttpStatusCode.ServiceUnavailable:
                var error = await ReadErrorAsync(response, cancellationToken);
                if (ErrorCode(error) == CheckNotStartedCode)
                {
                    _logger.LogWarning("The cloudrunner couldn't start check {CheckId} in time: {Error}", request.CheckId, error);
                    throw new CheckNotStartedException();
                }
                throw Unavailable(response, "check", error);
            case HttpStatusCode.OK:
                break;
            default:
                throw await UnavailableAsync(response, "check", cancellationToken);
        }

        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            using var document = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
            return new CheckResult(document.RootElement);
        }
        catch (Exception ex) when (ex is JsonException or ArgumentException)
        {
            throw new CloudRunnerUnavailableException("The cloudrunner answered the check with something other than a JSON object.", ex);
        }
    }

    public async Task<RunSubmissionResult> SubmitRunAsync(RunSubmission request, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject
        {
            ["runId"] = request.RunId.ToString(),
            ["kind"] = request.Kind.ToString().ToLowerInvariant(),
            ["source"] = request.Source,
            ["params"] = JsonNode.Parse(request.ParamsJson),
            ["seed"] = request.Seed,
            ["maxFrames"] = request.MaxFrames,
            ["timeLimitSeconds"] = request.TimeLimitSeconds,
            ["cpuMillicores"] = request.CpuMillicores,
            ["memoryMb"] = request.MemoryMb,
            ["outputPath"] = request.OutputPath,
            ["callbackUrl"] = request.CallbackUrl
        };
        if (request.ChangesJson is not null)
            body["changes"] = JsonNode.Parse(request.ChangesJson);
        if (request.Steps is { } steps)
            body["steps"] = steps;
        if (request.Dt is { } dt)
            body["dt"] = dt;
        if (request.RecordEvery is { } recordEvery)
            body["recordEvery"] = recordEvery;
        if (DataJson(request.Data) is { } data)
            body["data"] = data;

        try
        {
            using var response = await SendAsync(HttpMethod.Post, "run", body, "submit", cancellationToken);
            if (response.StatusCode == HttpStatusCode.Conflict)
            {
                // The id exists: an earlier attempt (one whose response was lost) created it. Same run.
                _logger.LogInformation("Run {RunId} was already submitted", request.RunId);
                return new RunSubmissionResult(true, "Already submitted");
            }
            if (response.IsSuccessStatusCode)
                return new RunSubmissionResult(true);

            var error = await ReadErrorAsync(response, cancellationToken);
            _logger.LogWarning("The cloudrunner refused run {RunId}: {Status} {Error}", request.RunId, (int)response.StatusCode, error);
            return new RunSubmissionResult(false, $"The cloudrunner answered {(int)response.StatusCode}: {error}");
        }
        catch (CloudRunnerUnavailableException ex)
        {
            return new RunSubmissionResult(false, ex.Reason);
        }
    }

    public async Task<RunStatusReport?> GetRunStatusAsync(Guid runId, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Get, $"run/{runId:D}", null, "status", cancellationToken);
        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;
        if (!response.IsSuccessStatusCode)
            throw await UnavailableAsync(response, "status", cancellationToken);

        try
        {
            var status = await response.Content.ReadFromJsonAsync<RunStatusBody>(Json, cancellationToken)
                         ?? throw new JsonException("Empty body");
            return status.ToReport(runId);
        }
        catch (JsonException ex)
        {
            throw new CloudRunnerUnavailableException($"Unreadable status for run {runId}.", ex);
        }
    }

    public async Task<RunStatusReport?> CancelRunAsync(Guid runId, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Delete, $"run/{runId:D}", null, "cancel", cancellationToken);
        // 404: nothing to stop (never created, already gone, or cancelled before).
        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;
        // The run may still be going, so the caller must not record it as cancelled.
        if (!response.IsSuccessStatusCode)
            throw await UnavailableAsync(response, "cancel", cancellationToken);
        // Stopped. 200 says how it ended (C10); 204 (an older cloudrunner, or one that only had the executor's view) doesn't.
        if (response.StatusCode != HttpStatusCode.OK)
            return null;
        try
        {
            var status = await response.Content.ReadFromJsonAsync<RunStatusBody>(Json, cancellationToken);
            return status?.ToReport(runId);
        }
        catch (JsonException ex)
        {
            _logger.LogWarning(ex, "Run {RunId} was stopped, but the cloudrunner's answer couldn't be read", runId);
            return null;
        }
    }

    /// <summary>C10's <c>data</c> (C16): <c>[{name, size, sha256, key}]</c>, left out when there are no files.</summary>
    private static JsonArray? DataJson(IReadOnlyList<RunDataFile>? files) =>
        files is { Count: > 0 }
            ? new JsonArray(files.Select(f => (JsonNode?)new JsonObject
            {
                ["name"] = f.Name,
                ["size"] = f.Size,
                ["sha256"] = f.Sha256,
                ["key"] = f.Key
            }).ToArray())
            : null;

    /// <summary>The <c>code</c> of the cloudrunner's 503 when a check's worker never started (C10).</summary>
    internal const string CheckNotStartedCode = "check-not-started";

    /// <summary>The <c>code</c> of the cloudrunner's 429 when a person's checks used up their time (C10).</summary>
    internal const string CheckTimeUsedCode = "check-time-used";

    /// <summary>Sends a request; <paramref name="timeout"/> (default <c>CloudRunner:TimeoutSeconds</c>) bounds both headers and body.</summary>
    private async Task<HttpResponseMessage> SendAsync(
        HttpMethod method, string path, JsonNode? body, string what, CancellationToken cancellationToken, TimeSpan? timeout = null)
    {
        using var request = new HttpRequestMessage(method, path);
        if (body is not null)
            request.Content = JsonContent.Create(body, options: Json);
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timer.CancelAfter(timeout ?? _timeout);
        try
        {
            return await _http.SendAsync(request, HttpCompletionOption.ResponseContentRead, timer.Token);
        }
        catch (HttpRequestException ex)
        {
            _logger.LogWarning(ex, "The cloudrunner couldn't be reached ({What})", what);
            throw new CloudRunnerUnavailableException($"The cloudrunner couldn't be reached ({what}): {ex.Message}", ex);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning("The cloudrunner didn't answer in time ({What})", what);
            throw new CloudRunnerUnavailableException($"The cloudrunner didn't answer in time ({what}).", ex);
        }
    }

    private async Task<CloudRunnerUnavailableException> UnavailableAsync(HttpResponseMessage response, string what, CancellationToken cancellationToken) =>
        Unavailable(response, what, await ReadErrorAsync(response, cancellationToken));

    private CloudRunnerUnavailableException Unavailable(HttpResponseMessage response, string what, string error)
    {
        _logger.LogWarning("The cloudrunner answered {Status} ({What}): {Error}", (int)response.StatusCode, what, error);
        return new CloudRunnerUnavailableException($"The cloudrunner answered {(int)response.StatusCode} ({what}): {error}");
    }

    /// <summary>The <c>code</c> of an error answer's text (C10 ErrorResponse), or null.</summary>
    private static string? ErrorCode(string text)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            return document.RootElement.ValueKind == JsonValueKind.Object &&
                   document.RootElement.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String
                ? code.GetString()
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static async Task<string> ReadErrorAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        try
        {
            var text = await response.Content.ReadAsStringAsync(cancellationToken);
            return text.Length <= 500 ? text : text[..500];
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return string.Empty;
        }
    }

    /// <summary>C10 RunStatus as the cloudrunner sends it.</summary>
    internal sealed record RunStatusBody(
        Guid? RunId,
        string? Status,
        int? StepsCompleted,
        DateTime? StartedAt,
        DateTime? CompletedAt,
        double? DurationSeconds,
        int? CpuMillicores,
        string? OutputUri,
        JsonElement? Summary,
        JsonElement? Error)
    {
        public RunStatusReport ToReport(Guid runId) =>
            new(
                runId,
                Status ?? string.Empty,
                Math.Max(0, StepsCompleted ?? 0),
                StartedAt?.ToUniversalTime(),
                CompletedAt?.ToUniversalTime(),
                DurationSeconds,
                CpuMillicores,
                OutputUri,
                Summary is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } summary ? summary : null,
                Error is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } error ? error : null);
    }
}

/// <summary>
/// Registered when <c>CloudRunner:BaseUrl</c> is empty. Server runs and checks are refused before they reach it, so
/// reaching this class means a code path forgot to check; it throws <see cref="Application.Common.ServerRunsDisabledException"/>.
/// </summary>
public sealed class DisabledCloudRunnerService : ICloudRunnerService
{
    public Task<CheckResult> CheckAsync(CheckRequest request, CancellationToken cancellationToken = default) =>
        throw new Application.Common.ServerRunsDisabledException();

    public Task<RunSubmissionResult> SubmitRunAsync(RunSubmission request, CancellationToken cancellationToken = default) =>
        throw new Application.Common.ServerRunsDisabledException();

    public Task<RunStatusReport?> GetRunStatusAsync(Guid runId, CancellationToken cancellationToken = default) =>
        throw new Application.Common.ServerRunsDisabledException();

    public Task<RunStatusReport?> CancelRunAsync(Guid runId, CancellationToken cancellationToken = default) =>
        throw new Application.Common.ServerRunsDisabledException();
}
