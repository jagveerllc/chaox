using Chaox.Application.Runs;
using Chaox.Application.Simulations;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Simulations;

/// <summary>
/// Erases what is due, each in a scope of its own. What can't be erased yet (a run's usage isn't settled, storage refused)
/// is tried again by the next scan. Scans every <c>Runs:RetentionSweepInterval</c>, and at once when someone here deletes
/// something for good.
/// </summary>
public abstract class RetentionSweeper(
    IServiceScopeFactory scopeFactory,
    WakeSignal deletions,
    IOptions<RunsOptions> options,
    TimeProvider time,
    ILogger logger) : BackgroundService
{
    internal const int BatchSize = 50;

    private readonly FailedTries _tries = new(time, logger);
    private RetentionPage.Cursor? _cursor;

    /// <summary>What it erases, for the log.</summary>
    protected abstract string Kind { get; }

    protected abstract Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        IServiceProvider services, DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken cancellationToken);

    protected abstract Task EraseAsync(IServiceProvider services, Guid id, CancellationToken cancellationToken);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                do
                    await SweepAsync(stoppingToken);
                while (_cursor is not null);
                _tries.Worked("erase what has expired");
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _tries.Failed("erase what has expired", ex);
            }

            try
            {
                await deletions.WaitAsync(options.Value.RetentionSweepInterval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>The next batch of the scan.</summary>
    /// <returns>How many were erased.</returns>
    public async Task<int> SweepAsync(CancellationToken cancellationToken)
    {
        RetentionPage page;
        using (var scope = scopeFactory.CreateScope())
        {
            page = await RetentionPage.ReadAsync(
                (before, limit, after, ct) => GetExpiredAsync(scope.ServiceProvider, before, limit, after, ct),
                _cursor, time.GetUtcNow().UtcDateTime, BatchSize, cancellationToken);
        }

        var erased = 0;
        foreach (var item in page.Items)
        {
            try
            {
                using var scope = scopeFactory.CreateScope();
                await EraseAsync(scope.ServiceProvider, item.Id, cancellationToken);
                erased++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogInformation("{Id} of the expired {Kind} not erased yet ({Reason}); trying again later", item.Id, Kind, ex.Message);
            }
        }
        _cursor = page.Next;
        if (erased > 0)
            logger.LogInformation("Erased {Count} expired {Kind}", erased, Kind);
        return erased;
    }
}

/// <summary>Erases sweeps past their retention (fixed when each was created, like a run's) or deleted by someone.</summary>
public sealed class SweepRetentionSweeper(
    IServiceScopeFactory scopeFactory, SweepDeletionSignal deletions, IOptions<RunsOptions> options, TimeProvider time,
    ILogger<SweepRetentionSweeper> logger) : RetentionSweeper(scopeFactory, deletions, options, time, logger)
{
    protected override string Kind => "sweeps";

    protected override Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        IServiceProvider services, DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken cancellationToken) =>
        services.GetRequiredService<ISweepRepository>().GetExpiredAsync(beforeUtc, limit, after, cancellationToken);

    protected override async Task EraseAsync(IServiceProvider services, Guid id, CancellationToken cancellationToken)
    {
        if (await services.GetRequiredService<ISweepRepository>().GetByIdAsync(id, cancellationToken) is { } sweep)
            await services.GetRequiredService<SweepOperations>().DeleteAsync(sweep, cancellationToken);
    }
}

/// <summary>Erases simulations whose days in the Deleted list are over, or that someone deleted for good.</summary>
public sealed class SimulationRetentionSweeper(
    IServiceScopeFactory scopeFactory, SimulationDeletionSignal deletions, IOptions<RunsOptions> options, TimeProvider time,
    ILogger<SimulationRetentionSweeper> logger) : RetentionSweeper(scopeFactory, deletions, options, time, logger)
{
    protected override string Kind => "simulations";

    protected override Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        IServiceProvider services, DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken cancellationToken) =>
        services.GetRequiredService<ISimulationRepository>().GetExpiredAsync(beforeUtc, limit, after, cancellationToken);

    protected override Task EraseAsync(IServiceProvider services, Guid id, CancellationToken cancellationToken) =>
        services.GetRequiredService<SimulationDeletion>().EraseAsync(id, cancellationToken);
}
