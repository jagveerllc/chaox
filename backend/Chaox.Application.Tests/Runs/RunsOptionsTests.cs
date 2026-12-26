using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Xunit;

namespace Chaox.Application.Tests.Runs;

public sealed class RunsOptionsTests
{
    [Fact]
    public void TheDefaults_AreValid()
    {
        Assert.True(new RunsOptionsValidator().Validate(null, new RunsOptions()).Succeeded);
    }

    [Theory]
    [InlineData("quick wait")]
    [InlineData("quick limit")]
    [InlineData("quick cpu")]
    [InlineData("batch cpu")]
    [InlineData("batch longest")]
    [InlineData("batch memory")]
    [InlineData("batch limit")]
    [InlineData("upload")]
    [InlineData("sweep")]
    public void SettingsNoRunCouldSatisfy_FailStartup(string what)
    {
        var options = new RunsOptions();
        switch (what)
        {
            case "quick wait": options.Quick.WaitSeconds = 61; break;
            case "quick limit": options.Quick.TimeLimitSeconds = 3601; break;
            case "quick cpu": options.Quick.CpuMillicores = 50; break;
            case "batch cpu": options.Batch.DefaultCpuMillicores = 50; break;
            case "batch longest": options.Batch.MaxTimeLimitSeconds = 3601; break;
            case "batch memory": options.Batch.MaxMemoryMb = 64; break;
            case "batch limit": options.Batch.DefaultTimeLimitSeconds = 0; break;
            case "upload": options.Upload.MaxMegabytes = 0; break;
            case "sweep": options.RetentionSweepInterval = TimeSpan.FromSeconds(10); break;
        }

        var result = new RunsOptionsValidator().Validate(null, options);

        Assert.True(result.Failed);
        Assert.Contains("Runs:", result.FailureMessage);
    }

    /// <summary>So lowering a cap is one setting, not two.</summary>
    [Fact]
    public void ADefault_IsNeverOverItsCap()
    {
        var options = new RunsOptions { Batch = new() { MaxTimeLimitSeconds = 300, MaxCpuMillicores = 500, MaxMemoryMb = 1024 } };

        Assert.True(new RunsOptionsValidator().Validate(null, options).Succeeded);
        Assert.Equal((300, 500, 1024), CreateRunCommandHandler.Resources(new CreateRunCommand(Guid.NewGuid(), null, RunKind.Batch), options));
        Assert.Equal(1000, new DataFilesOptions { MaxTotalBytes = 1000 }.MaxFileBytes);
    }

    [Fact]
    public void ARunsLongestLife_IsWithinTheTwoHoursThatAccountsKeepsAHold()
    {
        Assert.True(RunPolling.LongestRunLifetime < TimeSpan.FromHours(2));
    }

    [Fact]
    public async Task ASignal_WakesTheWaiter_AndUnusedSignalsAreDropped()
    {
        var signals = new RunSignals();
        var run = Guid.NewGuid();

        var waiting = signals.WaitAsync(run, TimeSpan.FromSeconds(30), CancellationToken.None);
        signals.Notify(run);
        var woke = await Task.WhenAny(waiting, Task.Delay(TimeSpan.FromSeconds(5)));

        Assert.Same(waiting, woke);
        await signals.WaitAsync(run, TimeSpan.FromMilliseconds(10), CancellationToken.None);
        Assert.Equal(0, signals.Pending);
    }
}
