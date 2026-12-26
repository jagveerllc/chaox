using System.Net;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Services;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Runs;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Services;

/// <summary>
/// The JSON the backend sends to the cloudrunner and how it reads the answers (docs/CONTRACTS.md, C10).
/// </summary>
public class CloudRunnerClientTests
{
    [Fact]
    public async Task Check_SendsTheSourceParamsAndSeed_AndReturnsTheResultWhole()
    {
        var handler = FakeHttpMessageHandler.Json(HttpStatusCode.OK,
            """{"ok":false,"problems":[{"severity":"warning","message":"w"},{"severity":"error","message":"boom","line":3}],"params":[],"extra":1}""");
        var checkId = Guid.NewGuid();
        var personId = Guid.NewGuid();

        var result = await Client(handler).CheckAsync(new CheckRequest(checkId, personId, "def setup(sim): pass", """{"n":3}""", 7));

        handler.Requests.Single().RequestUri!.ToString().Should().Be("http://cloudrunner:8080/check");
        using var body = JsonDocument.Parse(handler.RequestBodies.Single());
        body.RootElement.GetProperty("checkId").GetString().Should().Be(checkId.ToString());
        body.RootElement.GetProperty("personId").GetString().Should().Be(personId.ToString());
        body.RootElement.GetProperty("source").GetString().Should().Be("def setup(sim): pass");
        body.RootElement.GetProperty("params").GetProperty("n").GetInt32().Should().Be(3);
        body.RootElement.GetProperty("seed").GetInt64().Should().Be(7);
        result.Ok.Should().BeFalse();
        result.Json.GetProperty("problems")[1].GetProperty("message").GetString().Should().Be("boom");
        result.Json.GetProperty("extra").GetInt32().Should().Be(1);
        result.Params!.Value.GetArrayLength().Should().Be(0);
    }

    [Fact]
    public async Task Check_LeavesOutParamsAndSeedWhenThereAreNone()
    {
        var handler = FakeHttpMessageHandler.Json(HttpStatusCode.OK, """{"ok":true,"problems":[]}""");

        await Client(handler).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x"));

        using var body = JsonDocument.Parse(handler.RequestBodies.Single());
        body.RootElement.EnumerateObject().Select(p => p.Name).Should().Equal("checkId", "personId", "source");
    }

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests, typeof(CheckBusyException))]
    [InlineData(HttpStatusCode.GatewayTimeout, typeof(CheckTimedOutException))]
    [InlineData(HttpStatusCode.InternalServerError, typeof(CloudRunnerUnavailableException))]
    [InlineData(HttpStatusCode.BadRequest, typeof(CloudRunnerUnavailableException))]
    [InlineData(HttpStatusCode.Unauthorized, typeof(CloudRunnerUnavailableException))]
    public async Task Check_MapsTheCloudrunnersRefusals(HttpStatusCode status, Type exception)
    {
        var handler = FakeHttpMessageHandler.Json(status, """{"error":"no"}""");

        var thrown = await FluentActions.Awaiting(() => Client(handler).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<Exception>();

        thrown.Which.Should().BeOfType(exception);
    }

    [Fact]
    public async Task Check_ThatNeverStarted_IsNotStarted_AndOther503sAreUnavailable()
    {
        var notStarted = FakeHttpMessageHandler.Json(HttpStatusCode.ServiceUnavailable,
            """{"error":"The check could not start in time","code":"check-not-started"}""");
        await FluentActions.Awaiting(() => Client(notStarted).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<CheckNotStartedException>();

        var draining = FakeHttpMessageHandler.Json(HttpStatusCode.ServiceUnavailable, """{"error":"The cloudrunner is shutting down"}""");
        var thrown = await FluentActions.Awaiting(() => Client(draining).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
        thrown.Which.Reason.Should().Contain("shutting down");
    }

    [Fact]
    public async Task Check_OfSomeoneWhoseTimeIsUsedUp_SaysWhenThereIsTimeAgain()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.TooManyRequests)
        {
            Content = new StringContent("""{"error":"This person's checks used up their time","code":"check-time-used"}""", Encoding.UTF8, "application/json"),
            Headers = { RetryAfter = new(TimeSpan.FromSeconds(95)) }
        });

        var thrown = await FluentActions.Awaiting(() => Client(handler).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<CheckTimeUsedException>();
        thrown.Which.RetryAfter.Should().Be(TimeSpan.FromSeconds(95));
        thrown.Which.Status.Should().Be(429);
    }

    [Fact]
    public async Task Check_WaitsLongerThanOtherRequests()
    {
        // A check waits for its pod to start (CheckTimeoutSeconds); other requests give up after TimeoutSeconds.
        var options = new CloudRunnerServiceOptions { BaseUrl = "http://cloudrunner:8080", TimeoutSeconds = 1, CheckTimeoutSeconds = 10 };
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"ok":true,"problems":[]}""", Encoding.UTF8, "application/json")
        }) { Delay = TimeSpan.FromSeconds(2) };
        var client = new HttpCloudRunnerService(new HttpClient(handler), Options.Create(options), NullLogger<HttpCloudRunnerService>.Instance);

        (await client.CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x"))).Ok.Should().BeTrue();
        var thrown = await FluentActions.Awaiting(() => client.GetRunStatusAsync(Guid.NewGuid()))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
        thrown.Which.Reason.Should().Contain("didn't answer in time");
    }

    [Theory]
    [InlineData("status")]
    [InlineData("check")]
    [InlineData("error")]
    public async Task Deadline_IncludesAStalledResponseBody(string operation)
    {
        var options = new CloudRunnerServiceOptions { BaseUrl = "http://cloudrunner:8080", TimeoutSeconds = 1, CheckTimeoutSeconds = 1 };
        var status = operation == "error" ? HttpStatusCode.BadGateway : HttpStatusCode.OK;
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(status) { Content = new StalledContent() });
        var client = new HttpCloudRunnerService(new HttpClient(handler), Options.Create(options), NullLogger<HttpCloudRunnerService>.Instance);

        Task Call() => operation == "check"
            ? client.CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x"))
            : client.GetRunStatusAsync(Guid.NewGuid());

        var thrown = await FluentActions.Awaiting(() => Call().WaitAsync(TimeSpan.FromSeconds(5)))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
        thrown.Which.Reason.Should().Contain("didn't answer in time");
    }

    [Fact]
    public async Task CancellationDuringResponseBody_RemainsCallerCancellation()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StalledContent() });
        using var ct = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        await FluentActions.Awaiting(() => Client(handler).CancelRunAsync(Guid.NewGuid(), ct.Token).WaitAsync(TimeSpan.FromSeconds(5)))
            .Should().ThrowAsync<OperationCanceledException>();
    }

    [Fact]
    public async Task Check_RejectsAnOversizedResponse()
    {
        var handler = FakeHttpMessageHandler.Json(HttpStatusCode.OK,
            "{\"ok\":true}" + new string(' ', HttpCloudRunnerService.MaxCheckResultBytes));
        await FluentActions.Awaiting(() => Client(handler).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
    }

    private sealed class StalledContent : HttpContent
    {
        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            SerializeToStreamAsync(stream, context, CancellationToken.None);

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken cancellationToken) =>
            Task.Delay(TimeSpan.FromSeconds(10), cancellationToken);
    }

    [Fact]
    public async Task Check_ThatIsntAJsonObject_IsUnavailable()
    {
        var handler = FakeHttpMessageHandler.Json(HttpStatusCode.OK, "[1,2]");

        await FluentActions.Awaiting(() => Client(handler).CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "x")))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
    }

    [Fact]
    public async Task SubmitRun_SendsARunRequest_LeavingOutWhatTheSimulationsSettingsDecide()
    {
        var handler = FakeHttpMessageHandler.Json(HttpStatusCode.Accepted, """{"runId":"r","status":"queued"}""");
        var runId = Guid.NewGuid();

        var result = await Client(handler).SubmitRunAsync(new RunSubmission(
            runId, RunKind.Batch, "src", """{"g":9.8}""", 42, Steps: 500, Dt: null, RecordEvery: null, 2000, 1200, 2000, 4096,
            $"runs/{runId}", $"/runs/{runId}/callback", ChangesJson: """[{"step":3,"params":{"g":1.6}}]"""));

        result.Accepted.Should().BeTrue();
        handler.Requests.Single().RequestUri!.ToString().Should().Be("http://cloudrunner:8080/run");
        using var body = JsonDocument.Parse(handler.RequestBodies.Single());
        var root = body.RootElement;
        root.EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo(
            "runId", "kind", "source", "params", "changes", "seed", "steps", "maxFrames", "timeLimitSeconds", "cpuMillicores", "memoryMb",
            "outputPath", "callbackUrl");
        root.GetProperty("runId").GetString().Should().Be(runId.ToString());
        root.GetProperty("kind").GetString().Should().Be("batch");
        root.GetProperty("params").GetProperty("g").GetDouble().Should().Be(9.8);
        root.GetProperty("changes").GetRawText().Should().Be("""[{"step":3,"params":{"g":1.6}}]""");
        root.GetProperty("seed").GetInt64().Should().Be(42);
        root.GetProperty("steps").GetInt32().Should().Be(500);
        root.GetProperty("timeLimitSeconds").GetInt32().Should().Be(1200);
        root.GetProperty("outputPath").GetString().Should().Be($"runs/{runId}");
        root.GetProperty("callbackUrl").GetString().Should().Be($"/runs/{runId}/callback");
    }

    [Theory]
    [InlineData(HttpStatusCode.Conflict, true)]
    [InlineData(HttpStatusCode.BadRequest, false)]
    [InlineData(HttpStatusCode.ServiceUnavailable, false)]
    public async Task SubmitRun_TreatsAConflictAsAlreadySubmitted(HttpStatusCode status, bool accepted)
    {
        var handler = FakeHttpMessageHandler.Json(status, """{"error":"x"}""");

        var result = await Client(handler).SubmitRunAsync(RunSubmitter.Submission(Run(), "src"));

        result.Accepted.Should().Be(accepted);
    }

    [Fact]
    public async Task SubmitRun_ThatCantConnect_IsNotAccepted()
    {
        var handler = new FakeHttpMessageHandler(_ => throw new HttpRequestException("refused"));

        var result = await Client(handler).SubmitRunAsync(RunSubmitter.Submission(Run(), "src"));

        result.Accepted.Should().BeFalse();
        result.Message.Should().Contain("refused");
    }

    [Fact]
    public async Task RunStatus_IsRead_AndUnknownRunsAreNull()
    {
        var runId = Guid.NewGuid();
        var handler = new FakeHttpMessageHandler(request => request.RequestUri!.AbsolutePath.EndsWith(runId.ToString())
            ? new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent($$"""
                    {"runId":"{{runId}}","status":"failed","stepsCompleted":12,"startedAt":"2026-11-02T10:00:00Z",
                     "completedAt":"2026-11-02T10:00:41Z","durationSeconds":41,"cpuMillicores":500,"outputUri":"s3://chaox/runs/{{runId}}",
                     "error":{"phase":"step","message":"boom","line":3} }
                    """, Encoding.UTF8, "application/json")
            }
            : new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = Client(handler);

        var status = await client.GetRunStatusAsync(runId);
        var unknown = await client.GetRunStatusAsync(Guid.NewGuid());

        status!.Status.Should().Be("failed");
        status.StepsCompleted.Should().Be(12);
        status.DurationSeconds.Should().Be(41);
        status.ReportedDurationSeconds.Should().Be(41);
        status.CpuMillicores.Should().Be(500);
        status.StartedAt.Should().Be(new DateTime(2026, 11, 2, 10, 0, 0, DateTimeKind.Utc));
        status.Error!.Value.GetProperty("line").GetInt32().Should().Be(3);
        status.Summary.Should().BeNull();
        unknown.Should().BeNull();
    }

    [Fact]
    public void AReportWithoutADuration_IsTimedByItsTimes()
    {
        var start = new DateTime(2026, 11, 1, 0, 0, 0, DateTimeKind.Utc);
        new RunStatusReport(Guid.NewGuid(), "completed", StartedAt: start, CompletedAt: start.AddSeconds(89.1))
            .ReportedDurationSeconds.Should().BeApproximately(89.1, 0.001);
        new RunStatusReport(Guid.NewGuid(), "completed", StartedAt: start, CompletedAt: start.AddSeconds(90), DurationSeconds: 40)
            .ReportedDurationSeconds.Should().Be(40);
        new RunStatusReport(Guid.NewGuid(), "completed", StartedAt: start).ReportedDurationSeconds.Should().BeNull();
    }

    [Theory]
    [InlineData(HttpStatusCode.InternalServerError)]
    [InlineData(HttpStatusCode.Unauthorized)]
    public async Task RunStatus_Failures_AreUnavailable(HttpStatusCode status)
    {
        var handler = FakeHttpMessageHandler.Json(status, "{}");

        await FluentActions.Awaiting(() => Client(handler).GetRunStatusAsync(Guid.NewGuid()))
            .Should().ThrowAsync<CloudRunnerUnavailableException>();
    }

    [Theory]
    [InlineData(HttpStatusCode.NoContent, false)]
    [InlineData(HttpStatusCode.NotFound, false)]
    [InlineData(HttpStatusCode.InternalServerError, true)]
    public async Task Cancel_IsDoneWhenStoppedOrUnknown_AndFailsOtherwise(HttpStatusCode status, bool throws)
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(status));
        var runId = Guid.NewGuid();

        var cancel = () => Client(handler).CancelRunAsync(runId);

        if (throws)
            await cancel.Should().ThrowAsync<CloudRunnerUnavailableException>();
        else
            await cancel.Should().NotThrowAsync();
        handler.Requests.Single().Method.Should().Be(HttpMethod.Delete);
        handler.Requests.Single().RequestUri!.AbsolutePath.Should().Be($"/run/{runId}");
    }

    [Fact]
    public async Task Cancel_ReturnsTheFinalStatusTheCloudrunnerAnswers()
    {
        var runId = Guid.NewGuid();
        var started = DateTime.UtcNow.AddSeconds(-40);
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                $$"""{"runId":"{{runId}}","status":"canceled","stepsCompleted":7,"startedAt":"{{started:O}}","completedAt":"{{DateTime.UtcNow:O}}","durationSeconds":40,"cpuMillicores":2000}""",
                System.Text.Encoding.UTF8, "application/json")
        });

        var report = await Client(handler).CancelRunAsync(runId);

        report.Should().NotBeNull();
        report!.Status.Should().Be("canceled");
        report.StartedAt.Should().BeCloseTo(started, TimeSpan.FromSeconds(1));
        report.ReportedDurationSeconds.Should().Be(40);
        report.CpuMillicores.Should().Be(2000);
        // An answer that can't be read is still a stop, without a status.
        var garbled = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("not json") });
        (await Client(garbled).CancelRunAsync(runId)).Should().BeNull();
    }

    private static HttpCloudRunnerService Client(HttpMessageHandler handler) =>
        new(new HttpClient(handler), Options.Create(new CloudRunnerServiceOptions { BaseUrl = "http://cloudrunner:8080" }),
            NullLogger<HttpCloudRunnerService>.Instance);

    private static Run Run() =>
        new(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), null, RunKind.Quick, RunOrigin.Web, new string('a', 64), "{}", 1,
            null, null, null, 1000, 1024, 60, null);
}
