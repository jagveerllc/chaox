using Chaox.Application.Tests.TestSupport;
using Chaox.Domain.Runs;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// The <see cref="Run"/> aggregate: statuses only move forward, every transition is a no-op once it no longer applies,
/// and the usage to settle is fixed once.
/// </summary>
public sealed class RunDomainTests
{
    private readonly TestWorkspace _workspace = new();

    [Fact]
    public void ANewServerRun_IsQueued_AndNotSubmitted()
    {
        var run = _workspace.Run();

        Assert.Equal(RunStatus.Queued, run.Status);
        Assert.Null(run.SubmittedAtUtc);
        Assert.True(run.IsServerRun);
        Assert.False(run.NeedsUsageSettlement);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(3601)]
    public void TimeLimits_OutsideOneSecondToAnHour_AreRefused(int seconds)
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => _workspace.Run(timeLimitSeconds: seconds));
    }

    [Theory]
    [InlineData("ABCDEF")]
    [InlineData("")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")]
    public void TheCodeHash_MustBeLowercaseHexSha256(string sha)
    {
        Assert.Throws<ArgumentException>(() => new Run(
            _workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, RunKind.Quick, RunOrigin.Web, sha, "{}", 1,
            null, null, null, 1000, 1024, 60, null));
    }

    [Theory]
    [InlineData(-1L)]
    [InlineData(4_294_967_296L)]
    public void Seeds_OutsideUInt32_AreRefused(long seed)
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new Run(
            _workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, RunKind.Quick, RunOrigin.Web, new string('a', 64),
            "{}", seed, null, null, null, 1000, 1024, 60, null));
    }

    [Fact]
    public void BrowserRuns_CantBeCreatedAsServerRuns()
    {
        Assert.Throws<ArgumentException>(() => new Run(
            _workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, RunKind.Browser, RunOrigin.Web, new string('a', 64),
            "{}", 1, null, null, null, 1000, 1024, 60, null));
    }

    [Fact]
    public void StatusesOnlyMoveForward()
    {
        var run = _workspace.Run();

        Assert.True(run.MarkSubmitted());
        Assert.False(run.MarkSubmitted(), "submitted once");
        Assert.True(run.MarkRunning());
        Assert.False(run.MarkRunning(), "only a queued run starts running");
        Assert.True(run.End(new RunEndReport(RunStatus.Completed, 10, OutputUri: "s3://chaox/runs/x")));

        Assert.False(run.End(new RunEndReport(RunStatus.Failed)));
        Assert.False(run.MarkCanceled());
        Assert.False(run.MarkError("""{"message":"late"}"""));
        Assert.False(run.MarkRunning());
        Assert.Equal(RunStatus.Completed, run.Status);
        Assert.Equal(10, run.StepsCompleted);
    }

    [Fact]
    public void AReportedRunningStatus_ProvesSubmission()
    {
        var run = _workspace.Run();
        var started = DateTime.UtcNow.AddSeconds(-3);

        Assert.True(run.MarkRunning(started));

        Assert.NotNull(run.SubmittedAtUtc);
        Assert.Equal(started, run.StartedAtUtc);
    }

    [Fact]
    public void End_NeedsATerminalStatus()
    {
        var run = _workspace.Run();

        Assert.False(run.End(new RunEndReport(RunStatus.Running)));
        Assert.Equal(RunStatus.Queued, run.Status);
    }

    [Fact]
    public void OnlyEndsWithARecording_KeepTheOutputUri()
    {
        var errored = _workspace.Run();
        errored.End(new RunEndReport(RunStatus.Error, OutputUri: "s3://chaox/runs/x", ErrorJson: """{"message":"killed"}"""));
        var limited = _workspace.Run();
        limited.End(new RunEndReport(RunStatus.TimeLimit, OutputUri: "s3://chaox/runs/y"));

        Assert.Null(errored.OutputUri);
        Assert.Equal("""{"message":"killed"}""", errored.ErrorJson);
        Assert.Equal("s3://chaox/runs/y", limited.OutputUri);
    }

    [Fact]
    public void TheUsageQuantity_IsFixedOnce_AndOnlyAfterTheEnd()
    {
        var run = _workspace.Run();
        run.FixUsage(10, 1000, 10);
        Assert.Null(run.UsageQuantity);

        run.MarkCanceled();
        run.FixUsage(-5, 1000, 3);
        run.FixUsage(99, 1000, 99);

        Assert.Equal(0, run.UsageQuantity);
        Assert.Null(run.UsageCpuMillicores);
        Assert.Null(run.UsageSeconds);
        Assert.True(run.NeedsUsageSettlement);
        Assert.True(run.MarkUsageSettled());
        Assert.False(run.MarkUsageSettled());
    }

    [Fact]
    public void ReservationMarks_OnlyApplyWhileTheRunIsActive()
    {
        var run = _workspace.Run();
        Assert.False(run.MarkReservationExtended(), "nothing is held yet");

        run.HoldUsage("res-1");
        Assert.True(run.MarkReservationExtended());
        Assert.True(run.MarkReservationExtendRefused());
        Assert.False(run.MarkReservationExtendRefused(), "refused once");

        run.MarkCanceled();
        Assert.False(run.MarkReservationExtended());
    }

    [Fact]
    public void TheManifest_FillsOnlyWhatTheRunLeftOut()
    {
        var run = new Run(_workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, RunKind.Batch, RunOrigin.Mcp,
            new string('b', 64), """{"n":3}""", 7, steps: 50, dt: null, recordEvery: null, 1000, 1024, 60, null);

        const string used = """{"n":3,"r":0.5}""";
        Assert.True(run.RecordManifest("0.3.0", used, steps: 600, dt: 0.1, recordEvery: 2));
        Assert.False(run.RecordManifest("0.3.0", used, steps: 600, dt: 0.1, recordEvery: 2));

        Assert.Equal(used, run.ParamsJson);
        Assert.Equal(50, run.Steps);
        Assert.Equal(0.1, run.Dt);
        Assert.Equal(2, run.RecordEvery);
        Assert.Equal("0.3.0", run.RuntimeVersion);
        Assert.Equal(RunOrigin.Mcp, run.Origin);
    }

    [Fact]
    public void AnUploadedRun_HasEnded_AndHasNothingToSettle()
    {
        var id = Guid.NewGuid();
        var started = DateTime.UtcNow.AddMinutes(-1);
        var run = Run.Uploaded(_workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, new string('c', 64), """{"n":3}""", 9,
            new RunUploadReport(RunStatus.TimeLimit, 40, 100, 0.5, 1, started, 12.5, """{"x":1}""", null, "0.3.0"),
            $"s3://chaox/runs/{id}", DateTime.UtcNow.AddDays(30), id);

        Assert.Equal(id, run.Id);
        Assert.Equal(RunKind.Browser, run.Kind);
        Assert.False(run.IsServerRun);
        Assert.Equal(RunStatus.TimeLimit, run.Status);
        Assert.Equal(40, run.StepsCompleted);
        Assert.Equal(started, run.StartedAtUtc);
        Assert.Equal(12.5, run.DurationSeconds);
        Assert.Equal("0.3.0", run.RuntimeVersion);
        Assert.False(run.NeedsUsageSettlement);
        Assert.Equal(0, run.UsageQuantity);
        Assert.Null(run.UsageReservationId);
    }

    [Theory]
    [InlineData(RunStatus.Canceled)]
    [InlineData(RunStatus.Error)]
    public void AnUploadedRun_MustHaveARecording(RunStatus status)
    {
        Assert.Throws<ArgumentException>(() => Run.Uploaded(
            _workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), null, new string('c', 64), "{}", 1,
            new RunUploadReport(status, 0, null, null, null, null, null, null, null, null), "s3://chaox/runs/x", null));
    }

    [Theory]
    [InlineData(RunStatus.Queued, "queued", false, false)]
    [InlineData(RunStatus.Running, "running", false, false)]
    [InlineData(RunStatus.Completed, "completed", true, true)]
    [InlineData(RunStatus.TimeLimit, "time_limit", true, true)]
    [InlineData(RunStatus.Failed, "failed", true, true)]
    [InlineData(RunStatus.Canceled, "canceled", true, false)]
    [InlineData(RunStatus.Error, "error", true, false)]
    public void StatusWireNames_AndWhatEachEndMeans(RunStatus status, string wire, bool terminal, bool recording)
    {
        Assert.Equal(wire, status.ToWire());
        Assert.True(RunStatusExtensions.TryParseWire(wire.ToUpperInvariant(), out var parsed));
        Assert.Equal(status, parsed);
        Assert.Equal(terminal, status.IsTerminal());
        Assert.Equal(recording, status.HasRecording());
    }

    public static TheoryData<string, Func<Run, bool>, bool> Ends => new()
    {
        { "completed", r => r.End(new RunEndReport(RunStatus.Completed)), true },
        { "time_limit", r => r.End(new RunEndReport(RunStatus.TimeLimit)), true },
        { "failed", r => r.End(new RunEndReport(RunStatus.Failed, ErrorJson: """{"phase":"step","message":"boom"}""")), true },
        { "error: out of memory", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"out of memory","phase":"limit"}""")), true },
        // BILL F2: the code ended its own process (exited, killed itself, crashed, the runtime failing under it).
        { "error: the code exited", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"exited with code 5","phase":"code"}""")), true },
        { "error: the code killed itself", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"killed by signal 15","phase":"code"}""")), true },
        { "error: the platform's", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"evicted: the node was low on resource"}""")), false },
        { "error: another phase", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"x","phase":"step"}""")), false },
        { "error: a phase that isn't text", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: """{"message":"x","phase":1}""")), false },
        { "error: not submitted", r => r.MarkError("""{"message":"The run could not be started on the server."}"""), false },
        { "error: unreadable error", r => r.End(new RunEndReport(RunStatus.Error, ErrorJson: "not json")), false },
        { "canceled while queued", r => r.MarkCanceled(), false },
        { "canceled after it started", r => r.MarkRunning() && r.MarkCanceled(), true }
    };

    [Theory]
    [MemberData(nameof(Ends))]
    public void TheEndsThatAreCharged_AreTheOnesTheCodeUsedTheCpuFor(string what, Func<Run, bool> end, bool charged)
    {
        var run = _workspace.Run();
        Assert.True(end(run), what);
        Assert.Equal(charged, run.IsChargedEnd);
    }

    [Fact]
    public void RunsOfUnsavedCode_AreMarkedSo()
    {
        Run Of(Guid? versionId) => new(_workspace.Workspace.Id, _workspace.User.Id, Guid.NewGuid(), versionId, RunKind.Quick,
            RunOrigin.Ai, new string('a', 64), "{}", 1, null, null, null, 1000, 1024, 60, null);

        Assert.True(Of(Guid.NewGuid()).RanSavedCode);
        Assert.False(Of(null).RanSavedCode);
    }

    [Theory]
    [InlineData("succeeded", false)]
    [InlineData("Completed ", true)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void WireStatuses_ParseCaseAndSpaceInsensitively_AndNothingElse(string? wire, bool parses)
    {
        Assert.Equal(parses, RunStatusExtensions.TryParseWire(wire, out _));
    }
}
