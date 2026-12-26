using System.Collections.Concurrent;
using Chaox.Domain.Runs;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs;

/// <summary>
/// In-process signals that a run changed (a callback arrived), so a quick run's wait wakes at once instead of at its
/// next poll. Only a shortcut: with several API replicas the callback may land on another one, and the wait still sees
/// the change when it reads the run again.
/// </summary>
public sealed class RunSignals
{
    private readonly ConcurrentDictionary<Guid, TaskCompletionSource> _waiting = new();

    /// <summary>Waits until <see cref="Notify"/> is called for the run, or <paramref name="timeout"/> passes.</summary>
    public async Task WaitAsync(Guid runId, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var signal = _waiting.GetOrAdd(runId, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
        try
        {
            await signal.Task.WaitAsync(timeout, cancellationToken);
        }
        catch (TimeoutException)
        {
            // Nothing arrived; the caller reads the run again anyway.
        }
        finally
        {
            // Don't keep signals for runs nobody waits on (a later wait adds a new one).
            _waiting.TryRemove(KeyValuePair.Create(runId, signal));
        }
    }

    public void Notify(Guid runId)
    {
        if (_waiting.TryRemove(runId, out var signal))
            signal.TrySetResult();
    }

    /// <summary>Signals still registered (for tests).</summary>
    public int Pending => _waiting.Count;
}

/// <summary>
/// Waits for a quick run to end so <c>POST .../runs</c> can answer with the finished run. It reads the run again every
/// second (or at once on a signal), and asks the cloudrunner itself every few seconds, so a lost or slow callback
/// doesn't turn a finished quick run into a 202.
/// </summary>
public sealed class RunWaiter(IRunRepository runs, RunReconciler reconciler, RunSignals signals, TimeProvider time, ILogger<RunWaiter> logger)
{
    private static readonly TimeSpan ReadEvery = TimeSpan.FromSeconds(1);
    internal static readonly TimeSpan AskEvery = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan ManifestWait = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan ManifestReadEvery = TimeSpan.FromMilliseconds(200);

    /// <summary>Waits up to <paramref name="timeout"/>; the run (tracked) is current afterwards.</summary>
    /// <returns>Whether the run has ended.</returns>
    public async Task<bool> WaitForEndAsync(Run run, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var deadline = time.GetUtcNow() + timeout;
        var nextAsk = time.GetUtcNow() + AskEvery;
        while (!run.Status.IsTerminal())
        {
            var remaining = deadline - time.GetUtcNow();
            if (remaining <= TimeSpan.Zero)
                break;

            await signals.WaitAsync(run.Id, remaining < ReadEvery ? remaining : ReadEvery, cancellationToken);
            if (!await runs.ReloadAsync(run, cancellationToken))
                return false; // deleted meanwhile

            if (!run.Status.IsTerminal() && time.GetUtcNow() >= nextAsk)
            {
                nextAsk = time.GetUtcNow() + AskEvery;
                try
                {
                    await reconciler.ReconcileAsync(run, cancellationToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Couldn't reconcile quick run {RunId} while waiting for it", run.Id);
                }
            }
        }

        if (!run.Status.IsTerminal())
            return false;

        // The save that ends a run comes before its run.json is read (RunTransitions), so a run seen ending through
        // another writer (a callback) may not show its runtime version and settings yet. Give that writer a moment, so
        // the answer matches a later GET; the signal comes once it is done.
        var manifestDeadline = time.GetUtcNow() + ManifestWait;
        while (run.Status.HasRecording() && run.OutputUri is not null && run.RuntimeVersion is null &&
               time.GetUtcNow() < manifestDeadline)
        {
            await signals.WaitAsync(run.Id, ManifestReadEvery, cancellationToken);
            if (!await runs.ReloadAsync(run, cancellationToken))
                return false;
        }
        return true;
    }
}
