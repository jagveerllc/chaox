using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Simulations;
using Jagveer.Platform.Runtime.Hosting;
using Jagveer.Platform.Runtime.SignIn;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Sweeps;

public static class SweepServiceCollectionExtensions
{
    /// <summary>
    /// Sweeps (C15): their options (<c>Runs:Sweeps</c>), repository, operations and scheduler, and two background
    /// services: the scheduler (<see cref="SweepSchedulerService"/>) and the retention sweeper. Both are also resolvable
    /// as themselves, so tests can run a pass.
    /// </summary>
    public static IServiceCollection AddChaoxSweeps(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<SweepsOptions>().Bind(configuration.GetSection(SweepsOptions.SectionName)).ValidateOnStart();
        services.AddSingleton<IValidateOptions<SweepsOptions>, SweepsOptionsValidator>();
        services.AddScoped<ISweepRepository, SweepRepository>();
        services.AddScoped<SweepOperations>();
        services.AddScoped<SweepRunValues>();
        services.AddScoped<SweepScheduler>();
        services.AddSingleton<SweepSignals>();
        services.AddSingleton<SweepDeletionSignal>();
        services.AddSingleton<SweepSchedulerService>();
        services.AddHostedService(provider => provider.GetRequiredService<SweepSchedulerService>());
        services.AddSingleton<SweepRetentionSweeper>();
        services.AddHostedService(provider => provider.GetRequiredService<SweepRetentionSweeper>());
        return services;
    }
}

/// <summary>
/// The sweep scheduler (C15): every <c>Runs:Sweeps:SchedulerIntervalSeconds</c>, and at once when a sweep is created or
/// one of its runs ends here, it goes through the sweeps it isn't done with, workspace by workspace. It shares each
/// workspace's free <c>concurrent_cloud_runs</c> slots between its sweeps (<see cref="SweepPlanner"/>), then lets each
/// sweep record its ended runs, start its share and write its results (<see cref="SweepScheduler"/>), each in a scope of
/// its own so one failing sweep doesn't stop the rest.
/// </summary>
public sealed class SweepSchedulerService(
    IServiceScopeFactory scopeFactory,
    SweepSignals signals,
    IOptions<SweepsOptions> options,
    TimeProvider time,
    ILogger<SweepSchedulerService> logger) : BackgroundService
{
    private readonly FailedTries _tries = new(time, logger);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("Sweep scheduler started");
        var interval = TimeSpan.FromSeconds(options.Value.SchedulerIntervalSeconds);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await PassAsync(stoppingToken);
                _tries.Worked("schedule sweeps");
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _tries.Failed("schedule sweeps", ex);
            }

            try
            {
                await signals.WaitAsync(interval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>One pass over every sweep the scheduler isn't done with.</summary>
    public async Task PassAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<SweepWork> pending;
        using (var scope = scopeFactory.CreateScope())
            pending = await scope.ServiceProvider.GetRequiredService<ISweepRepository>().GetPendingAsync(cancellationToken);

        foreach (var workspace in pending.GroupBy(p => p.WorkspaceId))
        {
            Dictionary<Guid, int> allowances = [];
            try
            {
                using var scope = scopeFactory.CreateScope();
                var services = scope.ServiceProvider;
                await RefreshCreatorsAsync(workspace, services, cancellationToken);
                allowances = await SweepPlanner.ForWorkspaceAsync(
                    workspace.Key,
                    workspace.ToList(),
                    services.GetRequiredService<IWorkspaceRepository>(),
                    services.GetRequiredService<TimeProvider>(),
                    services.GetRequiredService<IRunRepository>(),
                    services.GetRequiredService<ISweepRepository>(),
                    options.Value.MaxConcurrentRuns,
                    cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // No run starts in this pass. What has ended is still recorded below.
                logger.LogWarning(ex, "Couldn't plan the sweeps of workspace {WorkspaceId}; trying again next pass", workspace.Key);
            }

            foreach (var sweep in workspace)
            {
                try
                {
                    using var scope = scopeFactory.CreateScope();
                    await scope.ServiceProvider.GetRequiredService<SweepScheduler>()
                        .ProcessAsync(sweep.Id, allowances.GetValueOrDefault(sweep.Id), sweep.NextIndex, cancellationToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Couldn't schedule sweep {SweepId}; trying again next pass", sweep.Id);
                }
            }
        }
    }

    /// <summary>A sweep can go on for hours after its creator closed the app, so ask Accounts for their role and the plan.</summary>
    private static async Task RefreshCreatorsAsync(IEnumerable<SweepWork> sweeps, IServiceProvider services, CancellationToken cancellationToken)
    {
        var creators = sweeps.Where(sweep => sweep.HasRunsToStart).Select(sweep => sweep.CreatedByUserId).Distinct();
        foreach (var creator in await services.GetRequiredService<IUserRepository>().GetByIdsAsync(creators, cancellationToken))
            await services.GetRequiredService<WorkspaceRefresh>().RefreshAsync(creator.Sub, cancellationToken);
    }
}
