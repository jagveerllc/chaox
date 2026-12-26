using Chaox.Application.Ai;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Usage;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Moq;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// What a server run costs (<c>cloud_cpu_seconds</c>: cores × seconds, rounded up) and how its usage is settled.
/// </summary>
public sealed class RunUsageTests
{
    private readonly TestWorkspace _workspace = new();

    [Theory]
    [InlineData(1000, 60, 60)]
    [InlineData(500, 60, 30)]
    [InlineData(250, 3, 1)]
    [InlineData(4000, 3600, 14400)]
    [InlineData(1500, 1, 2)]
    public void TheReservation_IsTheCpuForTheWholeTimeLimit(int millicores, int seconds, long expected)
    {
        Assert.Equal(expected, RunUsage.Estimate(millicores, seconds));
    }

    [Theory]
    [InlineData(74.2, 600, 75)]
    [InlineData(0.0, 600, 1)]
    [InlineData(0.3, 600, 1)]
    [InlineData(99_999.0, 600, 600)]
    [InlineData(double.NaN, 600, 1)]
    public void ACompletedRun_IsBilledWholeSeconds_FromOneToItsTimeLimit(double duration, int limit, int expected)
    {
        Assert.Equal(expected, RunUsage.BilledSeconds(duration, limit));
        Assert.Equal(expected, RunUsage.Actual(1000, duration, limit));
    }

    [Fact]
    public void TheBilledCpu_IsWhatWasReported_NeverMoreThanWasAskedFor()
    {
        var run = _workspace.Run(cpuMillicores: 2000);

        Assert.Equal(2000, RunTransitions.BilledMillicores(run, null));
        Assert.Equal(1000, RunTransitions.BilledMillicores(run, 1000));
        Assert.Equal(2000, RunTransitions.BilledMillicores(run, 8000));
        Assert.Equal(2000, RunTransitions.BilledMillicores(run, 0));
    }

    [Fact]
    public void TheRunTime_IsTheReportedOne_ElseWhatTheApiSaw()
    {
        var run = _workspace.Run();
        Assert.Null(RunTransitions.ActualDuration(run, null));

        run.MarkRunning(DateTime.UtcNow.AddSeconds(-30));
        run.MarkCanceled();

        Assert.Equal(12.5, RunTransitions.ActualDuration(run, 12.5));
        Assert.InRange(RunTransitions.ActualDuration(run, null)!.Value, 29, 31);
    }

    [Fact]
    public async Task Reserve_HoldsTheCpuForTheTimeLimit_UnderTheRunsOwnName()
    {
        var run = _workspace.Run(cpuMillicores: 2000, timeLimitSeconds: 300);

        await _workspace.Settlement().ReserveAsync(run, _workspace.Workspace, _workspace.User, CancellationToken.None);

        var held = Assert.Single(_workspace.Meter.Reserved);
        Assert.Equal(new Held(run.UsageReservationId!, _workspace.Workspace.ExternalId, _workspace.User.Sub, "cloud_cpu_seconds", 600,
            $"cloud-run:{run.Id}"), held);
    }

    [Fact]
    public async Task AChargedRun_IsCommitted()
    {
        var run = await EndedAsync(r => r.End(new RunEndReport(RunStatus.TimeLimit, 5, DurationSeconds: 30)), quantity: 30);

        Assert.True(await _workspace.Settlement().SettleAsync(run, CancellationToken.None));

        var (hold, quantity) = Assert.Single(_workspace.Meter.Committed);
        Assert.Equal((run.UsageReservationId, 30m), (hold.Id, quantity));
        Assert.Empty(_workspace.Meter.Released);
    }

    [Fact]
    public async Task AnyOtherEnd_ReleasesTheReservation()
    {
        var run = await EndedAsync(r => r.MarkCanceled(), quantity: 0);

        Assert.True(await _workspace.Settlement().SettleAsync(run, CancellationToken.None));

        Assert.Equal(run.UsageReservationId, Assert.Single(_workspace.Meter.Released).Id);
        Assert.Empty(_workspace.Meter.Committed);
    }

    [Fact]
    public async Task ABlockWhoseSaveFails_GoesBackAtOnce()
    {
        var run = _workspace.Run();
        var blocks = new Mock<IRunLlmUsageRepository>();
        blocks.Setup(b => b.GetAsync(run.Id, It.IsAny<CancellationToken>())).ReturnsAsync(new RunLlmUsage(run.Id, run.WorkspaceId));
        blocks.Setup(b => b.SaveChangesAsync(It.IsAny<CancellationToken>())).ThrowsAsync(new InvalidOperationException("database down"));
        var llm = new RunLlmMetering(blocks.Object, Mock.Of<IRunRepository>(), _workspace.Meter, _workspace.Users.Object,
            Options.Create(new LlmOptions()), NullLogger<RunLlmMetering>.Instance);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            llm.AdmitAsync(run, _workspace.Workspace, 1, 100, new CancellationToken(canceled: false)));

        Assert.Single(_workspace.Meter.Reserved);
        Assert.Equal(_workspace.Meter.Reserved, _workspace.Meter.Released);
        blocks.Verify(b => b.SaveChangesAsync(CancellationToken.None), "a reserved block's save isn't cancelled with the request");
    }

    [Fact]
    public async Task ModelCallsThatCantBeCounted_AreForAPersonToCorrect()
    {
        var run = _workspace.Run();
        var blocks = new Mock<IRunLlmUsageRepository>();
        blocks.Setup(b => b.GetAsync(run.Id, It.IsAny<CancellationToken>())).ThrowsAsync(new InvalidOperationException("database down"));
        var logger = new Mock<ILogger<RunLlmMetering>>();
        var llm = new RunLlmMetering(blocks.Object, Mock.Of<IRunRepository>(), _workspace.Meter, _workspace.Users.Object,
            Options.Create(new LlmOptions()), logger.Object);

        await llm.CompleteAsync(run.Id, 500, inputTokens: 300, outputTokens: 40, chargedTokens: 420);

        var log = Assert.Single(logger.Invocations, i => i.Method.Name == nameof(ILogger.Log));
        Assert.Equal<(object?, object?)>((LogLevel.Error, LogEvents.CorrectByHand), (log.Arguments[0], log.Arguments[1]));
        Assert.Equal($"Run {run.Id}'s model calls aren't charged: 300 input and 40 output tokens, 420 ai_tokens", $"{log.Arguments[2]}");
    }

    [Fact]
    public async Task AChargeThatWasLost_LeavesTheRunUnsettled()
    {
        var runs = new Mock<IRunRepository>();
        runs.Setup(r => r.IsSaved(It.IsAny<Run>())).Returns(true);
        _workspace.Meter.LosesCharge = _ => true;
        var run = _workspace.Run();
        run.HoldUsage("res-1");
        run.MarkRunning();

        var saved = await _workspace.Transitions(runs.Object).ApplyAsync(
            run, r => r.End(new RunEndReport(RunStatus.Completed, DurationSeconds: 60)), CancellationToken.None);

        Assert.Equal(RunChangeResult.Saved, saved);
        Assert.Equal(60, run.UsageQuantity);
        Assert.True(run.NeedsUsageSettlement, "the poller retries it");

        _workspace.Meter.LosesCharge = _ => false;
        await _workspace.Transitions(runs.Object).RetrySettlementAsync(run, CancellationToken.None);
        Assert.False(run.NeedsUsageSettlement);
        Assert.Equal([60], _workspace.Meter.Committed.Select(charge => charge.Quantity));
    }

    [Fact]
    public async Task AChangeThatLostARace_IsDecidedAgainOnTheReloadedRun()
    {
        // The first save finds the run changed (a callback ended it meanwhile): the cancel no longer applies.
        var runs = new Mock<IRunRepository>();
        runs.Setup(r => r.IsSaved(It.IsAny<Run>())).Returns(true);
        var run = _workspace.Run();
        var saves = 0;
        runs.Setup(r => r.SaveChangesAsync(It.IsAny<CancellationToken>())).Returns(() =>
        {
            if (saves++ == 0)
            {
                // What a reload would bring: the run completed.
                typeof(Run).GetProperty(nameof(Run.Status))!.SetValue(run, RunStatus.Completed);
                throw new ConcurrencyConflictException();
            }
            return Task.CompletedTask;
        });

        var result = await _workspace.Transitions(runs.Object).ApplyAsync(run, r => r.MarkCanceled(), CancellationToken.None);

        Assert.Equal(RunChangeResult.NotApplicable, result);
        Assert.Equal(RunStatus.Completed, run.Status);
    }

    [Fact]
    public async Task AChangeToADeletedRun_SaysSo()
    {
        var runs = new Mock<IRunRepository>();
        runs.Setup(r => r.IsSaved(It.IsAny<Run>())).Returns(false);
        runs.Setup(r => r.SaveChangesAsync(It.IsAny<CancellationToken>())).ThrowsAsync(new ConcurrencyConflictException());

        var result = await _workspace.Transitions(runs.Object).ApplyAsync(_workspace.Run(), r => r.MarkCanceled(), CancellationToken.None);

        Assert.Equal(RunChangeResult.RunDeleted, result);
    }

    private async Task<Run> EndedAsync(Func<Run, bool> end, long quantity)
    {
        var run = _workspace.Run();
        await _workspace.Settlement().ReserveAsync(run, _workspace.Workspace, _workspace.User, CancellationToken.None);
        run.MarkRunning();
        Assert.True(end(run));
        run.FixUsage(quantity, 1000, (int)quantity);
        return run;
    }
}
