using System.Diagnostics;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Api.IntegrationTests.Workspaces;
using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Storage;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Application.Workspaces;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Runs;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Usage;
using Chaox.Infrastructure.Users;
using Chaox.Infrastructure.Workspaces;
using FluentAssertions;
using Jagveer.Platform.Contracts;
using MediatR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// Every interleaving of a server run's submission with a cancel, the status poller, early or repeated callbacks and the
/// deletion of its simulation, against real PostgreSQL, with usage metered by a fake. Each race is set up with hooks
/// (inside the fake cloudrunner's submission, and before a writer's save) rather than timing, so the order is the same
/// every run. In every case the end state is consistent: Canceled, Error or deleted means nothing left running on the
/// cloudrunner and the hold released; only a charged end (completed, time_limit, failed) is charged, exactly once, even
/// when settling it fails at first and the status poller retries. Also: the retention sweeper. Needs
/// <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class RunTransitionTests
{
    [PostgresFact]
    public async Task SubmittingTwice_SubmitsTheRunOnce()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();

        // A retried submission (its first response was lost): the cloudrunner has the run (409), the run is submitted.
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        h.Runner.Submissions.Should().Be(1);
        var submitted = await h.LoadAsync(run);
        submitted.Status.Should().Be(RunStatus.Queued);
        submitted.SubmittedAtUtc.Should().NotBeNull();
        h.ShouldBeUncharged(run);
    }

    [PostgresFact]
    public async Task CancelBeforeSubmission_TheRunIsStoppedOnceTheCloudrunnerHasIt()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();

        await h.CancelAsync(run);
        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.EndedDuringSubmission);
        await h.ShouldBeCanceledWithNothingRunningAsync(run);
        h.Meter.Released.Select(r => r.Id).Should().Equal($"res-{run}");
    }

    [PostgresFact]
    public async Task CancelBetweenTheCloudrunnerTakingTheRunAndItBeingMarkedSubmitted_TheRunIsStopped()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        h.Runner.AfterRunCreated = _ => h.CancelAsync(run);

        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.EndedDuringSubmission);
        await h.ShouldBeCanceledWithNothingRunningAsync(run);
        (await h.LoadAsync(run)).SubmittedAtUtc.Should().BeNull();
    }

    [PostgresFact]
    public async Task CancelThatReadTheRunUnsubmitted_SavingAfterItWasSubmitted_StopsTheRun()
    {
        // The cancel reads Queued (not submitted), the submitter marks it submitted, then the cancel saves. Its save
        // must not land as if nothing happened: it decides again, stops the run, and then cancels it.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        var cancelAboutToSave = Signal();
        var letCancelSave = Signal();
        Task? cancel = null;
        h.Runner.AfterRunCreated = async _ =>
        {
            cancel = Task.Run(() => h.CancelAsync(run, beforeSave: async () =>
            {
                cancelAboutToSave.SetResult();
                await letCancelSave.Task;
            }));
            await cancelAboutToSave.Task;
        };

        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        (await h.LoadAsync(run)).SubmittedAtUtc.Should().NotBeNull();

        letCancelSave.SetResult();
        await cancel!;

        await h.ShouldBeCanceledWithNothingRunningAsync(run);
        h.Runner.CancelledRuns.Should().Contain(run);
    }

    [PostgresFact]
    public async Task CancelThatReadTheRunUnsubmitted_WhenTheRunCannotBeStopped_LeavesItGoing()
    {
        // As above, but the cloudrunner can't stop it: recording Canceled anyway would ignore a run that goes on.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        var cancelAboutToSave = Signal();
        var letCancelSave = Signal();
        Task? cancel = null;
        h.Runner.AfterRunCreated = async _ =>
        {
            cancel = Task.Run(() => h.CancelAsync(run, beforeSave: async () =>
            {
                cancelAboutToSave.SetResult();
                await letCancelSave.Task;
            }));
            await cancelAboutToSave.Task;
        };

        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.FailCancels = true;
        letCancelSave.SetResult();
        await FluentActions.Awaiting(() => cancel!).Should().ThrowAsync<RunNotStoppedException>();

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Queued);
        h.Runner.LiveRuns.Should().ContainKey(run);
        h.ShouldBeUncharged(run);
    }

    [PostgresFact]
    public async Task CancelOfARunningRun_StopsIt_AndChargesTheTimeItRan()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.ReportAsync(run, "running");
        await h.AgeAsync(run, startedAgo: TimeSpan.FromSeconds(40));

        await h.CancelAsync(run);

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Canceled);
        h.Runner.LiveRuns.Should().NotContainKey(run);
        h.ShouldBeChargedOnce(run).Should().BeInRange(40, 45, "from its start to the cancel");
        h.Meter.Committed.Should().ContainSingle();
    }

    [PostgresFact]
    public async Task CancelOfARunTheCloudrunnerStarted_IsCharged_EvenWhenTheApiStillThoughtItQueued()
    {
        // The "running" callback was lost: the cancel asks the cloudrunner first and learns when the run started.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Report(new RunStatusReport(run, "running", StartedAt: DateTime.UtcNow.AddSeconds(-30)));

        await h.CancelAsync(run);

        var cancelled = await h.LoadAsync(run);
        cancelled.Status.Should().Be(RunStatus.Canceled);
        cancelled.StartedAtUtc.Should().NotBeNull();
        h.Runner.LiveRuns.Should().NotContainKey(run);
        h.ShouldBeChargedOnce(run).Should().BeInRange(30, 35);
    }

    [PostgresTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancelOfARunTheCloudrunnerStarted_IsCharged_EvenWhenAskingItFirstFailed(bool stopAnswers)
    {
        // BILL F4: the "running" callback was lost and so is the cancel's status question (a timeout, a 5xx), but the
        // stop answers the run's final status (C10), with its start and run time: still charged. An older cloudrunner
        // (204, no status) leaves what the API knows: a run it still thought queued, released.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Report(new RunStatusReport(run, "running", StartedAt: DateTime.UtcNow.AddSeconds(-30)));
        h.Runner.FailStatus = true;
        h.Runner.AnswerCancels = stopAnswers;

        await h.CancelAsync(run);

        var cancelled = await h.LoadAsync(run);
        cancelled.Status.Should().Be(RunStatus.Canceled);
        h.Runner.CancelledRuns.Should().Contain(run);
        if (stopAnswers)
        {
            cancelled.StartedAtUtc.Should().NotBeNull();
            h.ShouldBeChargedOnce(run).Should().BeInRange(30, 35, "by the cloudrunner's clock");
            h.Meter.Committed.Should().ContainSingle();
        }
        else
        {
            cancelled.StartedAtUtc.Should().BeNull();
            h.Meter.Released.Select(r => r.Id).Should().Contain($"res-{run}");
        }
    }

    [PostgresFact]
    public async Task CancelThatFindsTheRunEndedOnlyWhenStoppingIt_KeepsItsEnd()
    {
        // The status question failed; the stop answers that the run had completed: it keeps that end.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 8));
        h.Runner.FailStatus = true;

        await h.CancelAsync(run);

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
        h.ShouldBeChargedOnce(run).Should().Be(8);
    }

    [PostgresFact]
    public async Task CancelOfARunThatEndedMeanwhile_KeepsItsEnd()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 8));

        await h.CancelAsync(run);

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
        h.Runner.CancelledRuns.Should().NotContain(run, "there was nothing left to stop");
        h.ShouldBeChargedOnce(run).Should().Be(8);
    }

    [PostgresFact]
    public async Task CancelOfASubmittedRunThatHadNotStarted_ChargesNothing()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.CancelAsync(run);

        await h.ShouldBeCanceledWithNothingRunningAsync(run);
        h.Meter.Released.Select(r => r.Id).Should().Contain($"res-{run}");
    }

    [PostgresTheory]
    [InlineData("""{"message":"The simulation ran out of memory (its limit is 2048 MB) and was stopped.","phase":"limit"}""")]
    [InlineData("""{"message":"The run did not complete: the simulation process exited with code 5.","phase":"code"}""")]
    [InlineData("""{"message":"The simulation was killed by signal 15.","phase":"code"}""")]
    public async Task AnErrorTheCodeCaused_IsCharged_ForItsReportedRunTime(string errorJson)
    {
        // Out of memory, or a step that wouldn't stop at the time limit (phase "limit"); its process exited, killed
        // itself or crashed (phase "code", BILL F2): the code used the CPU.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.ReportAsync(run, "error", durationSeconds: 20, errorJson: errorJson);

        var errored = await h.LoadAsync(run);
        errored.Status.Should().Be(RunStatus.Error);
        h.ShouldBeChargedOnce(run).Should().Be(20);
    }

    [PostgresFact]
    public async Task TheChargeIsForTheBilledCpuAndSeconds_NotTheRequestedCpu()
    {
        // Asked for 4 cores, given 2 for 100 seconds: 200 CPU-seconds.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync(cpuMillicores: 4000);
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.ReportAsync(run, "completed", durationSeconds: 99.2, cpuMillicores: 2000);

        h.ShouldBeChargedOnce(run).Should().Be(200);
        var ended = await h.LoadAsync(run);
        ended.UsageCpuMillicores.Should().Be(2000);
        ended.UsageSeconds.Should().Be(100);
        h.Meter.Committed.Should().ContainSingle();
    }

    [PostgresFact]
    public async Task PollerEndingAnUnsubmittedRun_WhileItsSubmitterCreatesIt_TheRunIsStopped()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        h.Runner.AfterRunCreated = async _ =>
        {
            // The submitter saved the run long ago and is only now submitting it.
            await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(10));
            await h.PollAsync(run);
        };

        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.EndedDuringSubmission);
        var ended = await h.LoadAsync(run);
        ended.Status.Should().Be(RunStatus.Error);
        ended.ErrorJson.Should().Contain("could not be started");
        h.Runner.LiveRuns.Should().NotContainKey(run);
        h.ShouldBeUncharged(run);
    }

    [PostgresFact]
    public async Task PollerThatReadAnUnsubmittedRun_SavingAfterItWasSubmitted_LeavesItAlone()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        var pollerAboutToSave = Signal();
        var letPollerSave = Signal();
        Task? poll = null;
        h.Runner.AfterRunCreated = async _ =>
        {
            await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(10));
            poll = Task.Run(() => h.PollAsync(run, beforeSave: async () =>
            {
                pollerAboutToSave.SetResult();
                await letPollerSave.Task;
            }));
            await pollerAboutToSave.Task;
        };

        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        letPollerSave.SetResult();
        await poll!;

        var queued = await h.LoadAsync(run);
        queued.Status.Should().Be(RunStatus.Queued);
        queued.SubmittedAtUtc.Should().NotBeNull();
        h.Runner.LiveRuns.Should().ContainKey(run);
    }

    [PostgresFact]
    public async Task CompletionCallbackRacingACancel_RecordsTheUsageOnce()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        var cancelAboutToSave = Signal();
        var letCancelSave = Signal();

        // The cancel stopped the run (which had just finished) and is about to save; the completion callback lands first.
        var cancel = Task.Run(() => h.CancelAsync(run, beforeSave: async () =>
        {
            cancelAboutToSave.SetResult();
            await letCancelSave.Task;
        }));
        await cancelAboutToSave.Task;
        await h.CompleteAsync(run);
        letCancelSave.SetResult();
        await cancel;

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
        h.ShouldBeChargedOnce(run).Should().Be(60);
    }

    [PostgresFact]
    public async Task CompletionCallbackBeforeTheRunIsMarkedSubmitted_CompletesIt_AndNothingIsStopped()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        h.Runner.AfterRunCreated = _ => h.ReportAsync(run, "completed");

        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
        h.Runner.CancelledRuns.Should().NotContain(run, "a completed run has nothing left to stop");
        h.ShouldBeChargedOnce(run).Should().Be(60, "the duration the callback reported");
    }

    [PostgresFact]
    public async Task CompletionWithoutAnyRunTime_ChargesNothing_AndReleases()
    {
        // The run never reported running and the callback reported no duration: nothing measurable to charge.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.ReportAsync(run, "completed", durationSeconds: null);

        var completed = await h.LoadAsync(run);
        completed.UsageQuantity.Should().Be(0);
        completed.UsageSettledAtUtc.Should().NotBeNull();
        h.Meter.Released.Select(r => r.Id).Should().Equal($"res-{run}");
        h.Meter.Committed.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ARunWhoseSimulationRaised_IsChargedForWhatItRan()
    {
        // "failed" is the simulation's own error: it used its CPU and left a recording.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.ReportAsync(run, "failed", durationSeconds: 12);

        var failed = await h.LoadAsync(run);
        failed.Status.Should().Be(RunStatus.Failed);
        failed.ErrorJson.Should().Contain("ZeroDivisionError");
        failed.OutputUri.Should().Be($"s3://chaox/runs/{run}");
        h.ShouldBeChargedOnce(run).Should().Be(12);
    }

    [PostgresFact]
    public async Task AnInfrastructureErrorBeforeTheRunIsMarkedSubmitted_EndsIt_AndChargesNothing()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        h.Runner.AfterRunCreated = _ => h.ReportAsync(run, "error");

        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.EndedDuringSubmission);
        var ended = await h.LoadAsync(run);
        ended.Status.Should().Be(RunStatus.Error);
        ended.OutputUri.Should().BeNull("an error leaves no recording");
        h.Runner.LiveRuns.Should().NotContainKey(run);
        h.ShouldBeUncharged(run);
        h.Meter.Released.Select(r => r.Id).Should().Equal($"res-{run}");
    }

    [PostgresFact]
    public async Task RunningCallbackBeforeTheRunIsMarkedSubmitted_LeavesItRunning()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        h.Runner.AfterRunCreated = _ => h.ReportAsync(run, "running");

        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        var running = await h.LoadAsync(run);
        running.Status.Should().Be(RunStatus.Running);
        running.SubmittedAtUtc.Should().NotBeNull();
        running.StartedAtUtc.Should().NotBeNull();
        h.Runner.LiveRuns.Should().ContainKey(run);
    }

    [PostgresFact]
    public async Task OutOfOrderAndRepeatedCallbacks_NeverMoveARunBack()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.CompleteAsync(run);
        (await h.ReportAsync(run, "running")).Should().Be(RunReportOutcome.Ignored);
        (await h.ReportAsync(run, "queued")).Should().Be(RunReportOutcome.Ignored);
        (await h.ReportAsync(run, "error")).Should().Be(RunReportOutcome.Ignored);
        (await h.ReportAsync(run, "completed")).Should().Be(RunReportOutcome.Ignored);

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
        h.Meter.Committed.Should().ContainSingle();
        h.ShouldBeChargedOnce(run);
    }

    [PostgresFact]
    public async Task SimulationDeletedBeforeTheCloudrunnerTakesTheRun_TheRunIsStopped()
    {
        // The delete's cancel finds the run unsubmitted (its stop finds nothing), then the rows go; then the cloudrunner
        // creates the run and the submitter finds no row to mark.
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var run = await h.AddRunAsync(simulation);
        h.Runner.BeforeRunCreated = _ => h.EraseSimulationAsync(simulation);

        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.RunDeleted);
        h.Runner.LiveRuns.Should().NotContainKey(run, "nothing would ever stop or report a deleted run");
        (await h.RunExistsAsync(run)).Should().BeFalse();
        h.ShouldBeUncharged(run);
    }

    [PostgresFact]
    public async Task SimulationDeletedAfterTheCloudrunnerTookTheRun_TheRunIsStopped()
    {
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var run = await h.AddRunAsync(simulation);
        h.Runner.AfterRunCreated = _ => h.EraseSimulationAsync(simulation);

        var outcome = await h.SubmitAsync(run);

        outcome.Should().Be(RunSubmitOutcome.RunDeleted);
        h.Runner.LiveRuns.Should().NotContainKey(run);
        (await h.RunExistsAsync(run)).Should().BeFalse();
    }

    [PostgresFact]
    public async Task CancelRacingTheSimulationsDeletion_FindsTheRunGone_AndSucceeds()
    {
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var run = await h.AddRunAsync(simulation);
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.CancelAsync(run, beforeSave: () => h.EraseSimulationAsync(simulation));

        (await h.RunExistsAsync(run)).Should().BeFalse();
        (await h.SimulationExistsAsync(simulation)).Should().BeFalse();
        h.Runner.LiveRuns.Should().NotContainKey(run);
    }

    [PostgresFact]
    public async Task ErasingASimulationWhoseRunCannotBeStopped_KeepsIt_AndSucceedsOnceItCan()
    {
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var unsubmitted = await h.AddRunAsync(simulation);
        var running = await h.AddRunAsync(simulation);
        (await h.SubmitAsync(running)).Should().Be(RunSubmitOutcome.Submitted);
        await h.ReportAsync(running, "running");
        await h.PutRecordingAsync(running);
        h.Runner.FailCancels = true;

        await FluentActions.Awaiting(() => h.EraseSimulationAsync(simulation)).Should().ThrowAsync<RunNotStoppedException>();

        // Nothing is deleted while a run may still go; what could be cancelled stays cancelled.
        (await h.SimulationExistsAsync(simulation)).Should().BeTrue();
        (await h.LoadAsync(running)).Status.Should().Be(RunStatus.Running);
        h.Runner.LiveRuns.Should().ContainKey(running);
        (await h.LoadAsync(unsubmitted)).Status.Should().Be(RunStatus.Canceled);

        h.Runner.FailCancels = false;
        await h.EraseSimulationAsync(simulation);

        (await h.SimulationExistsAsync(simulation)).Should().BeFalse();
        (await h.RunExistsAsync(running)).Should().BeFalse();
        (await h.RunExistsAsync(unsubmitted)).Should().BeFalse();
        h.Runner.LiveRuns.Should().BeEmpty();
        h.Storage.Objects.Keys.Should().NotContain(k => k.Contains(running.ToString()), "the recording goes with the run");
    }

    [PostgresFact]
    public async Task CompletionWhoseCommitFails_StaysCompletedAndUnsettled_AndThePollerCommitsItOnce()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Meter.LosesCharge = _ => true;

        // The completion is saved, so the callback succeeds; the commit failed and the run stays unsettled, with the
        // quantity to settle fixed in the same save.
        await h.CompleteAsync(run);

        var completed = await h.LoadAsync(run);
        completed.Status.Should().Be(RunStatus.Completed);
        completed.UsageQuantity.Should().Be(60);
        completed.UsageSettledAtUtc.Should().BeNull();
        h.ShouldBeUncharged(run);

        // The callback's retry is ignored; the poller leaves a run that ended under a minute ago to its writer.
        await h.CompleteAsync(run);
        h.Meter.LosesCharge = _ => false;
        await h.PollOnceAsync();
        (await h.LoadAsync(run)).UsageSettledAtUtc.Should().BeNull();

        // Then it settles it, once.
        await h.AgeAsync(run, completedAgo: TimeSpan.FromMinutes(2));
        await h.PollOnceAsync();
        await h.PollOnceAsync();

        (await h.LoadAsync(run)).UsageSettledAtUtc.Should().NotBeNull();
        h.ShouldBeChargedOnce(run).Should().Be(60);
    }

    [PostgresFact]
    public async Task CancelledAndErroredRuns_ReleaseTheReservation_AndRecordNoUsage()
    {
        await using var h = await Harness.CreateAsync();
        var errored = await h.AddRunAsync();
        var cancelled = await h.AddRunAsync();
        var timedOut = await h.AddRunAsync();
        (await h.SubmitAsync(errored)).Should().Be(RunSubmitOutcome.Submitted);
        (await h.SubmitAsync(timedOut)).Should().Be(RunSubmitOutcome.Submitted);
        await h.ReportAsync(timedOut, "running");

        await h.ReportAsync(errored, "error");
        await h.CancelAsync(cancelled);
        // Still running two hours later, far past its 10-minute limit: the poller ends it.
        h.Runner.Report(new RunStatusReport(timedOut, "running"));
        await h.AgeAsync(timedOut, createdAgo: TimeSpan.FromHours(2), startedAgo: TimeSpan.FromHours(2));
        await h.PollOnceAsync();

        foreach (var run in new[] { errored, cancelled, timedOut })
        {
            var ended = await h.LoadAsync(run);
            ended.Status.Should().BeOneOf(RunStatus.Error, RunStatus.Canceled);
            ended.UsageQuantity.Should().Be(0);
            ended.UsageSettledAtUtc.Should().NotBeNull();
            h.ShouldBeUncharged(run);
        }
        (await h.LoadAsync(timedOut)).ErrorJson.Should().Contain("time limit");
        h.Runner.LiveRuns.Should().NotContainKey(timedOut);
        h.Meter.Released.Select(r => r.Id).Should().BeEquivalentTo([$"res-{errored}", $"res-{cancelled}", $"res-{timedOut}"]);
        h.Meter.Committed.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ThePoller_ReconcilesEveryActiveRun_NotOnlyTheOldest()
    {
        // More active runs than one page of the old poller (20), all with a lost completion callback.
        await using var h = await Harness.CreateAsync();
        var runs = new List<Guid>();
        for (var i = 0; i < 45; i++)
        {
            var run = await h.AddRunAsync();
            (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
            h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 2));
            await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(i));
            runs.Add(run);
        }

        await h.PollOnceAsync();

        foreach (var run in runs)
            (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
    }

    [PostgresFact]
    public async Task AHungCloudrunner_DoesntHoldUpReservationExtensions_AndEndsReconcilingEarly()
    {
        // Every status request waits and then fails, as with a cloudrunner that stopped answering. Reconciling the 12
        // runs one by one would take 12 timeouts; the poller stops after 3 unanswered in a row, and extends the
        // reservations before it even asks.
        await using var h = await Harness.CreateAsync();
        var runs = new List<Guid>();
        for (var i = 0; i < 12; i++)
        {
            var run = await h.AddRunAsync();
            (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
            await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(5));
            await h.AgeReservationAsync(run, TimeSpan.FromMinutes(11));
            runs.Add(run);
        }
        h.Runner.FailStatus = true;
        h.Runner.StatusLatency = TimeSpan.FromMilliseconds(500);

        var poll = Stopwatch.StartNew();
        await h.PollOnceAsync();
        poll.Stop();

        h.Meter.Extended.Select(e => e.Id).Should().BeEquivalentTo(runs.Select(r => $"res-{r}"));
        h.Runner.StatusRequests.Should().BeLessThanOrEqualTo(4 + 3, "it stops once 3 in a row went unanswered");
        h.Runner.MaxStatusInFlight.Should().BeLessThanOrEqualTo(4);
        poll.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(5));
        foreach (var run in runs)
            (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Queued, "nothing is ended for want of an answer");
    }

    [PostgresFact]
    public async Task Reconciling_RunsAFewAtATime_AndStopsAtItsBudget_TheRestNextPoll()
    {
        await using var h = await Harness.CreateAsync();
        var runs = new List<Guid>();
        for (var i = 0; i < 20; i++)
        {
            var run = await h.AddRunAsync();
            (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
            h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 2));
            await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(i));
            runs.Add(run);
        }
        h.Runner.StatusLatency = TimeSpan.FromMilliseconds(300);

        var poll = Stopwatch.StartNew();
        await h.PollOnceAsync(reconcileBudget: TimeSpan.FromSeconds(1), reconcileParallelism: 2);
        poll.Stop();

        poll.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(4));
        h.Runner.MaxStatusInFlight.Should().Be(2);
        var completed = 0;
        foreach (var run in runs)
            completed += (await h.LoadAsync(run)).Status == RunStatus.Completed ? 1 : 0;
        completed.Should().BeInRange(1, 19, "the oldest were reconciled within the budget, not all of them");
        (await h.LoadAsync(runs[0])).Status.Should().Be(RunStatus.Completed, "oldest first");

        h.Runner.StatusLatency = TimeSpan.Zero;
        await h.PollOnceAsync();
        foreach (var run in runs)
            (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Completed);
    }

    [PostgresFact]
    public async Task TheReconcileBudget_DoesntCutOffWhatFollowsASave_TheManifestAndTheSettlement()
    {
        // The completion is saved within the budget; reading run.json (slow storage) and settling carry on past it.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.PutRecordingAsync(run, runtime: "0.3.7");
        h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 4));
        await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(5));
        h.Storage.InfoLatency = TimeSpan.FromSeconds(1);

        await h.PollOnceAsync(reconcileBudget: TimeSpan.FromMilliseconds(300));

        var ended = await h.LoadAsync(run);
        ended.Status.Should().Be(RunStatus.Completed);
        ended.RuntimeVersion.Should().Be("0.3.7", "the manifest is read even though the budget ran out meanwhile");
        ended.UsageSettledAtUtc.Should().NotBeNull();
    }

    [PostgresFact]
    public async Task TheReconcileBudget_DoesntCutOffStoppingARunItEnded()
    {
        // Still running far past its time limit: the poller ends it with an error and must stop it on the cloudrunner,
        // even when that takes longer than what is left of the budget.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.ReportAsync(run, "running");
        h.Runner.Report(new RunStatusReport(run, "running"));
        await h.AgeAsync(run, createdAgo: TimeSpan.FromHours(2), startedAgo: TimeSpan.FromHours(2));
        h.Runner.CancelLatency = TimeSpan.FromSeconds(1);

        await h.PollOnceAsync(reconcileBudget: TimeSpan.FromMilliseconds(300));

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Error);
        h.Runner.CancelledRuns.Should().Contain(run, "the DELETE /run after the save isn't lost to the budget");
    }

    [PostgresFact]
    public async Task TheReconcileBudget_CancelsAStatusRequestStillWaiting_AndChangesNothing()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 4));
        await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(5));
        h.Runner.StatusLatency = TimeSpan.FromSeconds(30);

        var poll = Stopwatch.StartNew();
        await h.PollOnceAsync(reconcileBudget: TimeSpan.FromMilliseconds(300));

        poll.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(5));
        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Queued);
    }

    [PostgresFact]
    public async Task AnActiveRunsReservation_IsExtendedEveryTenMinutes_UntilItEnds()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.PollOnceAsync();
        h.Meter.Extended.Should().BeEmpty("the reservation was made just now");

        await h.AgeReservationAsync(run, TimeSpan.FromMinutes(11));
        await h.PollOnceAsync();
        await h.PollOnceAsync();

        h.Meter.Extended.Select(e => e.Id).Should().Equal($"res-{run}");
        (await h.LoadAsync(run)).UsageReservationRenewedAtUtc.Should().BeCloseTo(DateTime.UtcNow, TimeSpan.FromMinutes(1));

        await h.CompleteAsync(run);
        await h.AgeReservationAsync(run, TimeSpan.FromMinutes(11));
        await h.PollOnceAsync();
        h.Meter.Extended.Should().HaveCount(1, "an ended run's reservation is settled, not extended");
    }

    [PostgresFact]
    public async Task ARefusedExtension_IsNeverAskedAgain_AndTheRunIsStillChargedWhenItEnds()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Meter.Lapsed = _ => true;

        await h.AgeReservationAsync(run, TimeSpan.FromMinutes(11));
        await h.PollOnceAsync();
        (await h.LoadAsync(run)).UsageReservationExtendRefusedAtUtc.Should().NotBeNull();

        await h.AgeReservationAsync(run, TimeSpan.FromMinutes(30));
        await h.PollOnceAsync();
        await h.PollOnceAsync();
        h.Meter.Extended.Should().HaveCount(1);

        await h.CompleteAsync(run);
        h.ShouldBeChargedOnce(run).Should().Be(60);
    }

    [PostgresFact]
    public async Task ErasingASimulationWhoseRunsUsageIsUnsettled_KeepsIt_UntilItCanBeSettled()
    {
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var run = await h.AddRunAsync(simulation);
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Meter.LosesCharge = _ => true;
        await h.CompleteAsync(run);

        await FluentActions.Awaiting(() => h.EraseSimulationAsync(simulation))
            .Should().ThrowAsync<RunUsageNotSettledException>();
        (await h.RunExistsAsync(run)).Should().BeTrue("the row is what is left to commit");

        h.Meter.LosesCharge = _ => false;
        await h.EraseSimulationAsync(simulation);

        (await h.RunExistsAsync(run)).Should().BeFalse();
        h.ShouldBeChargedOnce(run).Should().Be(60);
    }

    [PostgresFact]
    public async Task ARunTheCloudrunnerReportsCompleted_IsCommittedByItsOwnClock_EvenPastItsTime()
    {
        // The callback was lost and the API's clock says the run started two hours ago, far past its 10 minutes and
        // grace. The cloudrunner says it ran 75 seconds and completed: the poller asks before timing it out, and commits
        // the 75 seconds instead of releasing the reservation.
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.ReportAsync(run, "running");
        await h.AgeAsync(run, createdAgo: TimeSpan.FromHours(2), startedAgo: TimeSpan.FromHours(2));
        h.Runner.Report(FakeCloudRunner.Completed(run, durationSeconds: 74.2));

        await h.PollOnceAsync();

        var completed = await h.LoadAsync(run);
        completed.Status.Should().Be(RunStatus.Completed);
        completed.UsageQuantity.Should().Be(75, "74.2 seconds, rounded up, on one core");
        h.ShouldBeChargedOnce(run).Should().Be(75);
        h.Meter.Released.Select(r => r.Id).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ARunTheCloudrunnerLost_EndsWithAnError_AfterTheGrace()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.Forget(run);
        await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(3), submittedAgo: TimeSpan.FromMinutes(1));

        await h.PollOnceAsync();
        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Queued, "a 404 right after submission may be the cloudrunner catching up");

        await h.AgeAsync(run, submittedAgo: TimeSpan.FromMinutes(10));
        await h.PollOnceAsync();

        var lost = await h.LoadAsync(run);
        lost.Status.Should().Be(RunStatus.Error);
        lost.ErrorJson.Should().Contain("lost track");
        h.Meter.Released.Select(r => r.Id).Should().Equal($"res-{run}");
    }

    [PostgresFact]
    public async Task AnUnreachableCloudrunner_LeavesRunsAlone_UntilTheirTimeIsUp()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        h.Runner.FailStatus = true;
        await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(10), submittedAgo: TimeSpan.FromMinutes(10));

        await h.PollOnceAsync();

        (await h.LoadAsync(run)).Status.Should().Be(RunStatus.Queued, "not knowing is not the same as the run being lost");
    }

    [PostgresFact]
    public async Task ARunWaitingTooLongForCapacity_EndsWithAnError_AndIsStopped()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.AgeAsync(run, createdAgo: TimeSpan.FromMinutes(40), submittedAgo: TimeSpan.FromMinutes(40));

        await h.PollOnceAsync();

        (await h.LoadAsync(run)).ErrorJson.Should().Contain("too busy");
        h.Runner.LiveRuns.Should().NotContainKey(run);
    }

    [PostgresFact]
    public async Task AReportedRunTime_IsCappedAtTheRunsTimeLimit()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync();
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);

        await h.ReportAsync(run, "completed", durationSeconds: 99_999);

        (await h.LoadAsync(run)).UsageQuantity.Should().Be(600, "never more than the reservation covered: 1 core × 600 s");
    }

    [PostgresFact]
    public async Task TheRecordingsManifest_FillsInTheRuntimeVersionAndSettings_AndTheVersionsRuntime()
    {
        await using var h = await Harness.CreateAsync();
        var simulation = await h.AddSimulationAsync();
        var run = await h.AddRunAsync(simulation, ofTheCurrentVersion: true, steps: null, dt: null);
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.PutRecordingAsync(run, runtime: "0.3.1");

        await h.CompleteAsync(run);

        var completed = await h.LoadAsync(run);
        completed.RuntimeVersion.Should().Be("0.3.1");
        completed.Steps.Should().Be(10);
        completed.Dt.Should().Be(0.5);
        completed.RecordEvery.Should().Be(2);
        (await h.CurrentVersionAsync(simulation)).RuntimeVersion.Should().Be("0.3.1", "the run executed the version's code");
    }

    [PostgresFact]
    public async Task TheRetentionSweeper_DeletesExpiredEndedRuns_WithTheirRecordings_AndNothingElse()
    {
        await using var h = await Harness.CreateAsync();
        var expired = await h.AddRunAsync(expiresAtUtc: DateTime.UtcNow.AddDays(-1));
        var current = await h.AddRunAsync(expiresAtUtc: DateTime.UtcNow.AddDays(1));
        var kept = await h.AddRunAsync(expiresAtUtc: null);
        var active = await h.AddRunAsync(expiresAtUtc: DateTime.UtcNow.AddDays(-1));
        var unsettled = await h.AddRunAsync(expiresAtUtc: DateTime.UtcNow.AddDays(-1));
        foreach (var run in new[] { expired, current, kept, active, unsettled })
        {
            (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
            await h.PutRecordingAsync(run);
        }
        foreach (var run in new[] { expired, current, kept })
            await h.CompleteAsync(run);
        h.Meter.LosesCharge = _ => true;
        await h.CompleteAsync(unsettled);
        h.Meter.LosesCharge = _ => false;

        (await h.SweepAsync()).Should().Be(1);

        (await h.RunExistsAsync(expired)).Should().BeFalse();
        h.Storage.Objects.Keys.Should().NotContain(k => k.Contains(expired.ToString()));
        foreach (var run in new[] { current, kept, active, unsettled })
        {
            (await h.RunExistsAsync(run)).Should().BeTrue();
            h.Storage.Objects.Keys.Should().Contain(k => k.Contains(run.ToString()));
        }
    }

    [PostgresFact]
    public async Task TheRetentionSweeper_KeepsARunWhoseRecordingCantBeDeleted_AndTriesAgain()
    {
        await using var h = await Harness.CreateAsync();
        var run = await h.AddRunAsync(expiresAtUtc: DateTime.UtcNow.AddMinutes(-1));
        (await h.SubmitAsync(run)).Should().Be(RunSubmitOutcome.Submitted);
        await h.PutRecordingAsync(run);
        await h.CompleteAsync(run);
        h.Storage.FailDeletes = true;

        (await h.SweepAsync()).Should().Be(0);
        (await h.RunExistsAsync(run)).Should().BeTrue("deleting the record would orphan its recording");

        h.Storage.FailDeletes = false;
        (await h.SweepAsync()).Should().Be(1);
        (await h.RunExistsAsync(run)).Should().BeFalse();
    }

    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>The API's own services on a migrated database, with a fake cloudrunner and storage. Nobody signs in.</summary>
    private sealed class Harness : IAsyncDisposable
    {
        private const string Source = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

        private readonly TemporaryDatabase _database = TemporaryDatabase.Create();
        private readonly ChaoxApiFactory _factory;
        private Guid _userId;
        private Guid _workspaceId;

        private Harness()
        {
            _factory = new ChaoxApiFactory(
                new Dictionary<string, string?>
                {
                    ["ConnectionStrings:Database"] = _database.ConnectionString,
                    ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
                    ["Storage:Provider"] = "s3",
                    ["Storage:Bucket"] = "chaox",
                    ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
                },
                services =>
                {
                    RunsApiTests.Replace(services, Runner, Storage);
                    services.AddScoped<SaveHook>();
                    services.AddScoped<IRunRepository>(sp => new HookedRunRepository(
                        ActivatorUtilities.CreateInstance<RunRepository>(sp), sp.GetRequiredService<SaveHook>()));
                });
        }

        public FakeCloudRunner Runner { get; } = new();

        /// <summary>What was charged, given back and extended, and its failures.</summary>
        public FakeUsageMeter Meter => _factory.Meter;

        public InMemoryObjectStorage Storage { get; } = new();

        private IServiceProvider Services => _factory.Services;

        public static async Task<Harness> CreateAsync()
        {
            var harness = new Harness();
            await harness.AddOwnerAsync();
            return harness;
        }

        /// <summary>The harness's user and the workspace its runs belong to.</summary>
        private async Task AddOwnerAsync()
        {
            var user = new User("harness-user", "Harness");
            var workspace = new Workspace("ws_harness", WorkspaceKind.Personal, "Harness", "harness", TestClaims.FullPlan);
            await using var scope = Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            db.Users.Add(user);
            db.Workspaces.Add(workspace);
            db.WorkspaceMembers.Add(new WorkspaceMember(workspace.Id, user.Id, WorkspaceRole.Owner));
            await db.SaveChangesAsync();
            _userId = user.Id;
            _workspaceId = workspace.Id;
        }

        public async Task<Guid> AddSimulationAsync()
        {
            var simulation = new Simulation(_workspaceId, _userId, "Racing", null, Source, isPublic: false);
            await using var scope = Services.CreateAsyncScope();
            var context = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            context.Simulations.Add(simulation);
            await context.SaveChangesAsync();
            return simulation.Id;
        }

        /// <summary>A saved, unsubmitted server run (1 core, 10 minutes), holding a reservation for its maximum cost.</summary>
        public async Task<Guid> AddRunAsync(
            Guid? simulationId = null, bool ofTheCurrentVersion = false, int? steps = 100, double? dt = 0.1, DateTime? expiresAtUtc = null,
            int cpuMillicores = 1000)
        {
            Guid? versionId = null;
            if (ofTheCurrentVersion && simulationId is { } id)
            {
                await using var read = Services.CreateAsyncScope();
                versionId = (await read.ServiceProvider.GetRequiredService<ChaoxDbContext>().SimulationVersions
                    .SingleAsync(v => v.SimulationId == id && !v.IsLocked)).Id;
            }

            // A run belongs to a simulation that exists (Runs.SimulationId refers to it): its own, unless one is given.
            var run = new Run(_workspaceId, _userId, simulationId ?? await AddSimulationAsync(), versionId, RunKind.Batch, RunOrigin.Web,
                RunCode.Sha256(Source), """{"n":3}""", 42, steps, dt, null, cpuMillicores, 2048, 600, expiresAtUtc);
            run.HoldUsage($"res-{run.Id}");
            await using var scope = Services.CreateAsyncScope();
            var context = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            context.Runs.Add(run);
            await context.SaveChangesAsync();
            return run.Id;
        }

        /// <summary>What the create command does once the run is saved.</summary>
        public async Task<RunSubmitOutcome> SubmitAsync(Guid runId)
        {
            await using var scope = Services.CreateAsyncScope();
            var run = (await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(runId))!;
            return await scope.ServiceProvider.GetRequiredService<RunSubmitter>().SubmitAsync(run, Source, CancellationToken.None);
        }

        /// <summary>The cancel; <paramref name="beforeSave"/> runs before its first save.</summary>
        public async Task CancelAsync(Guid runId, Func<Task>? beforeSave = null)
        {
            await using var scope = Services.CreateAsyncScope();
            scope.ServiceProvider.GetRequiredService<SaveHook>().BeforeFirstSave = beforeSave;
            var run = await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(runId);
            if (run is not null)
                await scope.ServiceProvider.GetRequiredService<RunCanceller>().CancelAsync(run, CancellationToken.None);
        }

        /// <summary>One status-poller pass over the run; <paramref name="beforeSave"/> runs before its first save.</summary>
        public async Task PollAsync(Guid runId, Func<Task>? beforeSave = null)
        {
            await using var scope = Services.CreateAsyncScope();
            scope.ServiceProvider.GetRequiredService<SaveHook>().BeforeFirstSave = beforeSave;
            var run = (await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(runId))!;
            await scope.ServiceProvider.GetRequiredService<RunReconciler>().ReconcileAsync(run, CancellationToken.None);
        }

        /// <summary>A full poll of the status poller.</summary>
        public Task PollOnceAsync(TimeSpan? reconcileBudget = null, int? reconcileParallelism = null) =>
            new RunStatusPollingService(Services.GetRequiredService<IServiceScopeFactory>(), TimeProvider.System,
                NullLogger<RunStatusPollingService>.Instance)
            {
                ReconcileBudget = reconcileBudget ?? TimeSpan.FromMinutes(1),
                ReconcileParallelism = reconcileParallelism ?? 4
            }.PollOnceAsync(CancellationToken.None);

        public Task<int> SweepAsync() =>
            new RunRetentionSweeper(
                    Services.GetRequiredService<IServiceScopeFactory>(), Options.Create(new RunsOptions()), TimeProvider.System,
                    NullLogger<RunRetentionSweeper>.Instance)
                .SweepAsync(CancellationToken.None);

        public Task CompleteAsync(Guid runId) => ReportAsync(runId, "completed");

        /// <summary>A callback from the cloudrunner reporting <paramref name="status"/>.</summary>
        /// <param name="errorJson">An <c>error</c>'s error; the default is one of the infrastructure (no <c>phase</c>).</param>
        public async Task<RunReportOutcome> ReportAsync(
            Guid runId, string status, double? durationSeconds = 60, int cpuMillicores = 1000, string? errorJson = null)
        {
            var ended = status is "completed" or "failed" or "time_limit";
            var report = new RunStatusReport(
                runId,
                status,
                ended ? 100 : 0,
                DurationSeconds: ended || status == "error" ? durationSeconds : null,
                CpuMillicores: cpuMillicores,
                OutputUri: ended ? $"s3://chaox/runs/{runId}" : null,
                Error: status switch
                {
                    "failed" => JsonDocument.Parse("""{"phase":"step","message":"ZeroDivisionError: division by zero","line":3,"step":5}""").RootElement.Clone(),
                    "error" => JsonDocument.Parse(errorJson ?? """{"message":"The run's Job was deleted before it finished."}""").RootElement.Clone(),
                    _ => null
                });
            await using var scope = Services.CreateAsyncScope();
            var handler = ActivatorUtilities.CreateInstance<RunCallbackCommandHandler>(scope.ServiceProvider);
            return await handler.Handle(new RunCallbackCommand(report), CancellationToken.None);
        }

        /// <summary>Erases the simulation, as the worker does.</summary>
        public async Task EraseSimulationAsync(Guid simulationId)
        {
            await using var scope = Services.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<SimulationDeletion>().EraseAsync(simulationId, CancellationToken.None);
        }

        public Task PutRecordingAsync(Guid runId, string runtime = "0.3.0")
        {
            Storage.PutRecording(runId, runtime: runtime);
            return Task.CompletedTask;
        }

        /// <summary>Moves the run's timestamps into the past (this also changes its row version).</summary>
        public async Task AgeAsync(
            Guid runId, TimeSpan? createdAgo = null, TimeSpan? submittedAgo = null, TimeSpan? startedAgo = null, TimeSpan? completedAgo = null)
        {
            await using var scope = Services.CreateAsyncScope();
            var runs = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Runs.Where(r => r.Id == runId);
            if (createdAgo is { } created)
                await runs.ExecuteUpdateAsync(s => s.SetProperty(r => r.CreatedAtUtc, DateTime.UtcNow - created));
            if (submittedAgo is { } submitted)
                await runs.ExecuteUpdateAsync(s => s.SetProperty(r => r.SubmittedAtUtc, DateTime.UtcNow - submitted));
            if (startedAgo is { } started)
                await runs.ExecuteUpdateAsync(s => s.SetProperty(r => r.StartedAtUtc, DateTime.UtcNow - started));
            if (completedAgo is { } completed)
                await runs.ExecuteUpdateAsync(s => s.SetProperty(r => r.CompletedAtUtc, DateTime.UtcNow - completed));
        }

        public async Task AgeReservationAsync(Guid runId, TimeSpan ago)
        {
            await using var scope = Services.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Runs.Where(r => r.Id == runId)
                .ExecuteUpdateAsync(s => s.SetProperty(r => r.UsageReservationRenewedAtUtc, DateTime.UtcNow - ago));
        }

        public async Task<bool> RunExistsAsync(Guid runId)
        {
            await using var scope = Services.CreateAsyncScope();
            return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Runs.AnyAsync(r => r.Id == runId);
        }

        public async Task<bool> SimulationExistsAsync(Guid simulationId)
        {
            await using var scope = Services.CreateAsyncScope();
            return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Simulations.AnyAsync(s => s.Id == simulationId);
        }

        public async Task<SimulationVersion> CurrentVersionAsync(Guid simulationId)
        {
            await using var scope = Services.CreateAsyncScope();
            return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().SimulationVersions.AsNoTracking()
                .SingleAsync(v => v.SimulationId == simulationId && !v.IsLocked);
        }

        public async Task<Run> LoadAsync(Guid runId)
        {
            await using var scope = Services.CreateAsyncScope();
            return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Runs.AsNoTracking().SingleAsync(r => r.Id == runId);
        }

        public async Task ShouldBeCanceledWithNothingRunningAsync(Guid runId)
        {
            (await LoadAsync(runId)).Status.Should().Be(RunStatus.Canceled);
            Runner.LiveRuns.Should().NotContainKey(runId, "a cancelled run must not keep running");
            ShouldBeUncharged(runId);
        }

        public void ShouldBeUncharged(Guid runId) => Charges(runId).Should().BeEmpty();

        /// <summary>Charged once, for one core: returns the seconds.</summary>
        public decimal ShouldBeChargedOnce(Guid runId) => Charges(runId).Should().ContainSingle().Subject;

        /// <summary>What was charged for the run's CPU.</summary>
        private List<decimal> Charges(Guid runId) =>
            Meter.Committed.Where(c => c.Hold.Id == $"res-{runId}").Select(c => c.Quantity).ToList();

        public async ValueTask DisposeAsync()
        {
            await _factory.DisposeAsync();
            await _database.DisposeAsync();
        }
    }

    /// <summary>Per scope: something to run before that scope's first save of a run.</summary>
    private sealed class SaveHook
    {
        public Func<Task>? BeforeFirstSave { get; set; }
    }

    private sealed class HookedRunRepository(RunRepository inner, SaveHook hook) : IRunRepository
    {
        public async Task SaveChangesAsync(CancellationToken ct = default)
        {
            if (hook.BeforeFirstSave is { } before)
            {
                hook.BeforeFirstSave = null;
                await before();
            }
            await inner.SaveChangesAsync(ct);
        }

        public Task<Run?> GetByIdAsync(Guid id, CancellationToken ct = default) => inner.GetByIdAsync(id, ct);
        public Task<ListPage<Run>> ListBySimulationAsync(
            Guid simulationId, string? cursor, int? limit, bool savedCodeOnly = false, Guid? sweepId = null, RunListFilter? filter = null,
            CancellationToken ct = default) =>
            inner.ListBySimulationAsync(simulationId, cursor, limit, savedCodeOnly, sweepId, filter, ct);
        public Task<ListPage<Run>> ListByWorkspaceAsync(
            Guid workspaceId, bool scratchOnly, string? cursor, int? limit, Guid? sweepId = null, RunListFilter? filter = null,
            CancellationToken ct = default) =>
            inner.ListByWorkspaceAsync(workspaceId, scratchOnly, cursor, limit, sweepId, filter, ct);
        public Task<IReadOnlyList<Run>> GetAllBySimulationAsync(Guid simulationId, CancellationToken ct = default) =>
            inner.GetAllBySimulationAsync(simulationId, ct);
        public Task<IReadOnlyList<Guid>> GetActiveRunIdsAsync(DateTime createdBefore, CancellationToken ct = default) =>
            inner.GetActiveRunIdsAsync(createdBefore, ct);
        public Task<int> CountActiveInWorkspaceAsync(Guid workspaceId, CancellationToken ct = default) =>
            inner.CountActiveInWorkspaceAsync(workspaceId, ct);
        public Task<IReadOnlyList<Guid>> GetUnsettledEndedRunIdsAsync(DateTime endedBeforeUtc, CancellationToken ct = default) =>
            inner.GetUnsettledEndedRunIdsAsync(endedBeforeUtc, ct);
        public Task<IReadOnlyList<Guid>> GetActiveRunIdsWithReservationsRenewedBeforeAsync(DateTime renewedBeforeUtc, CancellationToken ct = default) =>
            inner.GetActiveRunIdsWithReservationsRenewedBeforeAsync(renewedBeforeUtc, ct);
        public Task<IReadOnlyList<RetentionKey>> GetExpiredRunsAsync(
            DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken ct = default) =>
            inner.GetExpiredRunsAsync(beforeUtc, limit, after, ct);
        public Task AddAsync(Run run, CancellationToken ct = default) => inner.AddAsync(run, ct);
        public bool IsSaved(Run run) => inner.IsSaved(run);
        public Task<bool> ExistsAsync(Guid id, CancellationToken ct = default) => inner.ExistsAsync(id, ct);

        public Task<bool> ReloadAsync(Run run, CancellationToken ct = default) => inner.ReloadAsync(run, ct);
        public Task<bool> DeleteAsync(Guid runId, CancellationToken ct = default) => inner.DeleteAsync(runId, ct);
    }
}
