using System.Text.Json;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Services;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Storage;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Moq;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// Starting a server run: who may, what the workspace's plan allows (<c>cloud</c>, <c>max_run_minutes</c>,
/// <c>concurrent_cloud_runs</c>, <c>run_retention_days</c>), what is reserved and what the cloudrunner is sent.
/// </summary>
public sealed class CreateRunCommandTests
{
    private readonly TestWorkspace _workspace = new();
    private readonly Mock<ISimulationRepository> _simulations = new();
    private readonly Mock<IRunRepository> _runs = new();
    private readonly Mock<ICloudRunnerService> _cloudRunner = new();
    private readonly Simulation _simulation;
    private readonly List<Run> _added = [];
    private RunSubmission? _submitted;

    public CreateRunCommandTests()
    {
        _simulation = _workspace.Simulation("def setup(sim): pass\ndef step(sim, dt): pass\n");
        _simulations.Setup(s => s.GetByIdAsync(_simulation.Id, It.IsAny<CancellationToken>())).ReturnsAsync(_simulation);
        _simulations.Setup(s => s.ExecuteLockedAsync(It.IsAny<Guid>(), It.IsAny<Func<Task<bool>>>(), It.IsAny<CancellationToken>()))
            .Returns((Guid _, Func<Task<bool>> action, CancellationToken _) => action());
        _runs.Setup(r => r.AddAsync(It.IsAny<Run>(), It.IsAny<CancellationToken>()))
            .Callback((Run run, CancellationToken _) => _added.Add(run)).Returns(Task.CompletedTask);
        _runs.Setup(r => r.IsSaved(It.IsAny<Run>())).Returns(true);
        _cloudRunner.Setup(c => c.SubmitRunAsync(It.IsAny<RunSubmission>(), It.IsAny<CancellationToken>()))
            .Callback((RunSubmission s, CancellationToken _) => _submitted = s)
            .ReturnsAsync(new RunSubmissionResult(true));
    }

    [Fact]
    public async Task AQuickRun_UsesTheQuickLimits_ReservesThem_AndIsSubmitted()
    {
        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick,
            Params: JsonDocument.Parse("""{"n": 3}""").RootElement, Seed: 7, Steps: 100,
            Changes: JsonDocument.Parse("""[{"step": 40, "params": {"n": 5}}]""").RootElement));

        Assert.Equal(RunStatus.Queued, run.Status);
        Assert.NotNull(run.SubmittedAtUtc);
        Assert.Equal((60, 1000, 1024), (run.TimeLimitSeconds, run.CpuMillicores, run.MemoryMb));
        var held = Assert.Single(_workspace.Meter.Reserved);
        Assert.Equal(("cloud_cpu_seconds", 60m, $"cloud-run:{run.Id}"), (held.Meter, held.Quantity, held.Operation));
        Assert.Equal((_workspace.Workspace.ExternalId, _workspace.User.Sub), (held.WorkspaceId, held.AccountSub));
        Assert.Equal(held.Id, run.UsageReservationId);
        Assert.Equal(_simulation.GetCurrentVersion().Id, run.SimulationVersionId);
        Assert.Equal(RunCode.Sha256(_simulation.GetCurrentVersion().SourceCode), run.CodeSha256);
        Assert.Equal("""{"n":3}""", run.ParamsJson);
        Assert.Equal("""[{"step":40,"params":{"n":5}}]""", run.ChangesJson);
        Assert.Null(run.ExpiresAtUtc);

        Assert.NotNull(_submitted);
        Assert.Equal(run.Id, _submitted!.RunId);
        Assert.Equal(RunKind.Quick, _submitted.Kind);
        Assert.Equal(_simulation.GetCurrentVersion().SourceCode, _submitted.Source);
        Assert.Equal(run.ChangesJson, _submitted.ChangesJson);
        Assert.Equal(7, _submitted.Seed);
        Assert.Equal(100, _submitted.Steps);
        Assert.Null(_submitted.Dt);
        Assert.Equal(2000, _submitted.MaxFrames);
        Assert.Equal($"runs/{run.Id}", _submitted.OutputPath);
        Assert.Equal($"/runs/{run.Id}/callback", _submitted.CallbackUrl);
    }

    [Fact]
    public async Task ABatchRun_UsesWhatItAsks_OrTheDefaults()
    {
        var asked = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch,
            TimeLimitSeconds: 1800, CpuMillicores: 2000, MemoryMb: 4096));
        var defaults = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch));

        Assert.Equal((1800, 2000, 4096), (asked.TimeLimitSeconds, asked.CpuMillicores, asked.MemoryMb));
        Assert.Equal([3600, 600], _workspace.Meter.Reserved.Select(held => held.Quantity));
        Assert.Equal((600, 1000, 2048), (defaults.TimeLimitSeconds, defaults.CpuMillicores, defaults.MemoryMb));
    }

    [Fact]
    public async Task OtherCode_IsRun_ButIsntTiedToTheVersion()
    {
        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick, Source: "def setup(sim): pass\n"));

        Assert.Null(run.SimulationVersionId);
        Assert.Equal(RunCode.Sha256("def setup(sim): pass\n"), run.CodeSha256);
        Assert.Equal("def setup(sim): pass\n", _submitted!.Source);
    }

    [Fact]
    public async Task WithoutASeed_OneIsChosen_AndRecorded()
    {
        var seeds = new HashSet<long>();
        for (var i = 0; i < 5; i++)
            seeds.Add((await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick))).Seed);

        Assert.True(seeds.Count > 1, "seeds are random");
        Assert.All(seeds, seed => Assert.InRange(seed, 0, uint.MaxValue));
    }

    [Fact]
    public async Task TheRetentionLimit_FixesTheRunsExpiry()
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["run_retention_days"] = 30 });

        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick));

        Assert.NotNull(run.ExpiresAtUtc);
        Assert.InRange(run.ExpiresAtUtc!.Value, DateTime.UtcNow.AddDays(30).AddMinutes(-1), DateTime.UtcNow.AddDays(30).AddMinutes(1));
    }

    [Theory]
    [InlineData(36_499, true)]
    [InlineData(36_500, false)]
    [InlineData(int.MaxValue, false)]
    public async Task AVeryLongRetention_KeepsRuns(int days, bool expires)
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["run_retention_days"] = days });

        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick));

        Assert.Equal(expires, run.ExpiresAtUtc is not null);
    }

    [Theory]
    [InlineData(null, 600)]
    [InlineData(60, 600)]
    [InlineData(5, 300)]
    [InlineData(1, 60)]
    public async Task ABatchRunsDefaultTimeLimit_IsCutToMaxRunMinutes(int? maxRunMinutes, int expected)
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["max_run_minutes"] = maxRunMinutes });

        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch));

        Assert.Equal(expected, run.TimeLimitSeconds);
        Assert.Equal(expected, _submitted!.TimeLimitSeconds);
    }

    [Fact]
    public async Task AMaxRunMinutesOfZero_RefusesBatchRunsWithoutATimeLimit()
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["max_run_minutes"] = 0 });

        var problem = await Assert.ThrowsAsync<LimitReachedException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch)));

        Assert.Equal("max_run_minutes", problem.Limit);
        Assert.Empty(_added);
    }

    [Fact]
    public async Task WithoutTheCloudFeature_ItIs402_AndNothingIsReserved()
    {
        _workspace.Plan = TestWorkspace.Allowed(null, EntitlementKeys.Features.Ai);

        var problem = await Assert.ThrowsAsync<FeatureNotIncludedException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick)));

        Assert.Equal("cloud", problem.Feature);
        Assert.Empty(_workspace.Meter.Reserved);
        Assert.Empty(_added);
    }

    [Fact]
    public async Task ATimeLimitOverMaxRunMinutes_Is402()
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["max_run_minutes"] = 10 });

        await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch, TimeLimitSeconds: 600));
        var problem = await Assert.ThrowsAsync<LimitReachedException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Batch, TimeLimitSeconds: 601)));

        Assert.Equal("max_run_minutes", problem.Limit);
        Assert.Equal(10, problem.Max);
    }

    [Fact]
    public async Task AtTheConcurrencyLimit_ItIs402_AndAnyReservationIsReleased()
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["concurrent_cloud_runs"] = 2 });
        // The quick check sees one run; by the time the locked count runs, a second one has started.
        _runs.SetupSequence(r => r.CountActiveInWorkspaceAsync(_workspace.Workspace.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(1).ReturnsAsync(2);

        await Assert.ThrowsAsync<LimitReachedException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick)));

        Assert.Empty(_added);
        Assert.Equal(_workspace.Meter.Reserved, _workspace.Meter.Released);
        _cloudRunner.Verify(c => c.SubmitRunAsync(It.IsAny<RunSubmission>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task ASweepCannotTakeTheLastInteractiveSlot_WhenThePlannerSawAnOlderCount()
    {
        _workspace.Plan = TestWorkspace.Allowed(new Dictionary<string, int?> { ["concurrent_cloud_runs"] = 2 });
        var version = _simulation.GetCurrentVersion();
        var sweep = new Sweep(_workspace.Workspace.Id, _workspace.User.Id, _simulation.Id, version.Id,
            RunOrigin.Web, RunKind.Quick, version.SourceCode, RunCode.Sha256(version.SourceCode), "{}", 1, null, []);
        // Another run gets a slot between the first count and the count under the workspace lock.
        _runs.SetupSequence(r => r.CountActiveInWorkspaceAsync(_workspace.Workspace.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(0).ReturnsAsync(1);

        var problem = await Assert.ThrowsAsync<LimitReachedException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick,
                Source: version.SourceCode, ParentSweep: sweep, SweepIndex: 0)));

        Assert.Equal("concurrent_cloud_runs", problem.Limit);
        Assert.Single(_workspace.Meter.Reserved);
        Assert.Equal(_workspace.Meter.Reserved, _workspace.Meter.Released);
        _cloudRunner.Verify(c => c.SubmitRunAsync(It.IsAny<RunSubmission>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task CanceledSave_GivesTheHoldBack_AndKeepsTheOriginalFailure()
    {
        using var caller = new CancellationTokenSource();
        var failure = new OperationCanceledException(caller.Token);
        _runs.Setup(r => r.SaveChangesAsync(caller.Token)).Callback(() => caller.Cancel()).ThrowsAsync(failure);

        var error = await Assert.ThrowsAsync<OperationCanceledException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick), ct: caller.Token));

        Assert.Same(failure, error);
        Assert.Equal(_workspace.Meter.Reserved, _workspace.Meter.Released);
        _cloudRunner.Verify(c => c.SubmitRunAsync(It.IsAny<RunSubmission>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task WithoutACloudrunner_ItIs503_AfterTheAccessCheck()
    {
        await Assert.ThrowsAsync<ServerRunsDisabledException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick), configured: false));

        _workspace.Role = Domain.Workspaces.WorkspaceRole.Viewer;
        await Assert.ThrowsAsync<RuleException>(() =>
            CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick), configured: false));
    }

    [Fact]
    public async Task ARefusedSubmission_EndsTheRunWithAnError_AndReleases()
    {
        _cloudRunner.Setup(c => c.SubmitRunAsync(It.IsAny<RunSubmission>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new RunSubmissionResult(false, "400 bad"));

        var run = await CreateAsync(new CreateRunCommand(_workspace.User.Id, _simulation.Id, RunKind.Quick));

        Assert.Equal(RunStatus.Error, run.Status);
        Assert.Contains("could not be started", run.ErrorJson);
        Assert.Equal(0, run.UsageQuantity);
        Assert.Equal(_workspace.Meter.Reserved, _workspace.Meter.Released);
        _cloudRunner.Verify(c => c.CancelRunAsync(run.Id, It.IsAny<CancellationToken>()), "a lost response may hide a created run");
    }

    [Fact]
    public void TheValidator_RefusesWhatNoRunCanTake()
    {
        var validator = new CreateRunCommandValidator(Options.Create(new RunsOptions()));
        CreateRunCommand Command(RunKind kind = RunKind.Batch) => new(Guid.NewGuid(), Guid.NewGuid(), kind);

        Assert.True(validator.Validate(Command()).IsValid);
        Assert.False(validator.Validate(Command() with { Steps = 0 }).IsValid);
        Assert.False(validator.Validate(Command() with { Steps = 1_000_001 }).IsValid);
        Assert.False(validator.Validate(Command() with { Dt = 0 }).IsValid);
        Assert.False(validator.Validate(Command() with { Dt = double.PositiveInfinity }).IsValid);
        Assert.False(validator.Validate(Command() with { Seed = -1 }).IsValid);
        Assert.False(validator.Validate(Command() with { Seed = 4_294_967_296 }).IsValid);
        Assert.False(validator.Validate(Command() with { Source = "" }).IsValid);
        Assert.False(validator.Validate(Command() with { Source = new string('#', 256 * 1024 + 1) }).IsValid);
        Assert.False(validator.Validate(Command() with { Params = JsonDocument.Parse("[1]").RootElement }).IsValid);
        Assert.False(validator.Validate(Command() with { TimeLimitSeconds = 3601 }).IsValid);
        Assert.False(validator.Validate(Command() with { CpuMillicores = 4001 }).IsValid);
        Assert.False(validator.Validate(Command() with { MemoryMb = 64 }).IsValid);
        Assert.False(validator.Validate(Command(RunKind.Quick) with { CpuMillicores = 2000 }).IsValid, "quick runs have fixed resources");
        Assert.False(validator.Validate(Command(RunKind.Browser)).IsValid);
    }

    private async Task<Run> CreateAsync(CreateRunCommand command, bool configured = true, CancellationToken ct = default)
    {
        var transitions = _workspace.Transitions(_runs.Object, _simulations.Object);
        var handler = new CreateRunCommandHandler(
            _simulations.Object,
            _runs.Object,
            Mock.Of<ISweepRepository>(),
            Mock.Of<IComputeReviewRepository>(),
            _workspace.Access.Object,
            _workspace.Users.Object,
            new WorkspaceStorage(Mock.Of<IStorageUse>(), TimeProvider.System),
            _workspace.Settlement(),
            new RunSubmitter(_cloudRunner.Object, transitions, NullLogger<RunSubmitter>.Instance),
            transitions,
            Options.Create(new CloudRunnerServiceOptions { BaseUrl = configured ? "http://cloudrunner" : "" }),
            Options.Create(new RunsOptions()),
            TimeProvider.System,
            NullLogger<CreateRunCommandHandler>.Instance);
        return await handler.Handle(command, ct);
    }
}
