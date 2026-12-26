using Chaox.Application.Runs.EndNotices;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Runs;

/// <summary>Every half minute: the emails about runs and sweeps that have ended (<see cref="EndNoticeSender"/>).</summary>
public sealed class EndNoticeService(IServiceScopeFactory scopes, TimeProvider time, ILogger<EndNoticeService> logger) : BackgroundService
{
    private readonly FailedTries _tries = new(time, logger);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30), time);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                await scope.ServiceProvider.GetRequiredService<EndNoticeSender>().SendDueAsync(stoppingToken);
                _tries.Worked("send the emails about ended runs");
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                _tries.Failed("send the emails about ended runs", ex);
            }
        }
    }
}
