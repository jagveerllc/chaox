using Chaox.Domain.Simulations;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Simulations;

/// <summary>
/// Hourly: records submissions that never reported back as failed, and deletes reviews a day after they expired (kept
/// that long so a refreshed page still shows the decision, including after the connection was revoked).
/// </summary>
public sealed class ComputeReviewCleanup(IServiceScopeFactory scopes, TimeProvider time, ILogger<ComputeReviewCleanup> logger)
    : BackgroundService
{
    private readonly FailedTries _tries = new(time, logger);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1), time);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                await scope.ServiceProvider.GetRequiredService<IComputeReviewRepository>()
                    .CleanUpAsync(time.GetUtcNow().UtcDateTime, stoppingToken);
                _tries.Worked("remove expired reviews");
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                _tries.Failed("remove expired reviews", ex);
            }
        }
    }
}
