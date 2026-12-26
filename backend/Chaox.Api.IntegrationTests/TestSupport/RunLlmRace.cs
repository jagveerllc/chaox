using Chaox.Domain.Usage;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Usage;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// Forces an interleaving of a run's model usage writers (C18): <see cref="BeforeFirstAdd"/> runs once, just before the
/// first <see cref="IRunLlmUsageRepository.TryAddAsync"/> of any writer (a batch's admission or the run's settlement)
/// goes to the database, so another writer can act exactly then.
/// </summary>
public sealed class RunLlmRace
{
    private int _fired;

    public Func<Task>? BeforeFirstAdd { get; set; }

    public bool Fired => Volatile.Read(ref _fired) == 1;

    /// <summary>Puts the race in front of the API's <see cref="RunLlmUsageRepository"/>.</summary>
    public void Install(IServiceCollection services)
    {
        services.RemoveAll<IRunLlmUsageRepository>();
        services.AddScoped<IRunLlmUsageRepository>(provider =>
            new Repository(new RunLlmUsageRepository(provider.GetRequiredService<ChaoxDbContext>()), this));
    }

    private async Task BeforeAddAsync()
    {
        if (BeforeFirstAdd is { } hook && Interlocked.Exchange(ref _fired, 1) == 0)
            await hook();
    }

    private sealed class Repository(IRunLlmUsageRepository inner, RunLlmRace race) : IRunLlmUsageRepository
    {
        public Task<RunLlmUsage?> GetAsync(Guid runId, CancellationToken ct = default) => inner.GetAsync(runId, ct);

        public Task<IReadOnlyDictionary<Guid, RunLlmUsage>> GetByRunIdsAsync(IReadOnlyCollection<Guid> runIds, CancellationToken ct = default) =>
            inner.GetByRunIdsAsync(runIds, ct);

        public async Task<bool> TryAddAsync(RunLlmUsage usage, CancellationToken ct = default)
        {
            await race.BeforeAddAsync();
            return await inner.TryAddAsync(usage, ct);
        }

        public Task SaveChangesAsync(CancellationToken ct = default) => inner.SaveChangesAsync(ct);

        public Task<bool> ReloadAsync(RunLlmUsage usage, CancellationToken ct = default) => inner.ReloadAsync(usage, ct);

        public Task<IReadOnlyList<Guid>> GetOpenWithReservationsRenewedBeforeAsync(DateTime renewedBeforeUtc, CancellationToken ct = default) =>
            inner.GetOpenWithReservationsRenewedBeforeAsync(renewedBeforeUtc, ct);

        public Task<bool> DeleteSettledAsync(Guid runId, CancellationToken ct = default) => inner.DeleteSettledAsync(runId, ct);

        public Task<bool> TryDeleteAsync(RunLlmUsage usage, CancellationToken ct = default) => inner.TryDeleteAsync(usage, ct);
    }
}
