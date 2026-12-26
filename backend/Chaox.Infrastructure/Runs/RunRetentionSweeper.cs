using Chaox.Application.Runs;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Simulations;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Runs;

/// <summary>
/// Deletes runs past their retention (<c>run_retention_days</c>, fixed per run when it was created): the recording
/// first, then the record. A run whose recording can't be deleted keeps its record for the next scan. Runs
/// that haven't ended or whose usage isn't settled are left until they are. Runs every
/// <c>Runs:RetentionSweepInterval</c>.
/// </summary>
public sealed class RunRetentionSweeper(
    IServiceScopeFactory scopeFactory,
    IOptions<RunsOptions> options,
    TimeProvider time,
    ILogger<RunRetentionSweeper> logger) : BackgroundService
{
    internal const int BatchSize = 100;
    private readonly FailedTries _tries = new(time, logger);
    private RetentionPage.Cursor? _cursor;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("Run retention sweeper started (every {Interval})", options.Value.RetentionSweepInterval);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await SweepAsync(stoppingToken);
                using var scope = scopeFactory.CreateScope();
                await scope.ServiceProvider.GetRequiredService<IRunInputRelease>().RetryAsync(stoppingToken);
                _tries.Worked("delete expired runs");
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _tries.Failed("delete expired runs", ex);
            }

            try
            {
                await Task.Delay(options.Value.RetentionSweepInterval, time, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>Drain expired runs until the end of the scan or a batch deletes nothing. Resume next pass.</summary>
    /// <returns>How many runs were deleted.</returns>
    internal async Task<int> SweepAsync(CancellationToken cancellationToken)
    {
        var total = 0;
        while (true)
        {
            using var scope = scopeFactory.CreateScope();
            var runs = scope.ServiceProvider.GetRequiredService<IRunRepository>();
            var page = await RetentionPage.ReadAsync(runs.GetExpiredRunsAsync, _cursor,
                time.GetUtcNow().UtcDateTime, BatchSize, cancellationToken, firstBatch: total == 0);
            var deletion = scope.ServiceProvider.GetRequiredService<RunDeletion>();

            var deleted = 0;
            foreach (var run in page.Items)
            {
                if (await deletion.DeleteAsync(run.Id, cancellationToken) == RunDeletionResult.Deleted)
                    deleted++;
            }
            total += deleted;
            if (deleted > 0)
                logger.LogInformation("Deleted {Count} expired runs", deleted);
            _cursor = page.Next;
            if (_cursor is null || deleted == 0)
                return total;
        }
    }
}
