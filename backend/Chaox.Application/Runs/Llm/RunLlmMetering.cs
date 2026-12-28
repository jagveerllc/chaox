using Chaox.Application.Ai;
using Chaox.Application.Usage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Llm;

/// <summary>
/// The <c>ai_tokens</c> of a server run's model calls (C18), on its <see cref="RunLlmUsage"/>: admitting each batch
/// within the run's caps (<c>Ai:Llm:MaxTokensPerRun</c>, or <see cref="Run.LlmTokenLimit"/> when that is less), holding
/// blocks of tokens with the usage meter (<c>Ai:Llm:ReserveTokens</c> at a time), counting what each batch used, keeping
/// the blocks alive while the run is active, and settling at the run's end: what was used is committed against the blocks,
/// the rest released.
/// </summary>
/// <remarks>
/// Settlement runs with the run's own (<see cref="RunUsageSettlement"/>), so a run is marked settled only once both its
/// CPU and its tokens are, however it ended (completed, failed, cancelled, lost), and the status poller retries both.
/// A server run that admitted no batch gets a closed, empty usage at settlement, so no batch is admitted after it.
/// A batch still in flight when the run ends holds settlement back until it completes, or until
/// <see cref="StaleAfter"/> when it never does (its API replica stopped).
/// </remarks>
public sealed class RunLlmMetering(
    IRunLlmUsageRepository usages,
    IRunRepository runs,
    IUsageMeter meter,
    IUserRepository users,
    IOptions<LlmOptions> options,
    ILogger<RunLlmMetering> logger)
{
    /// <summary>How often a change is decided again after another writer won.</summary>
    public const int MaxAttempts = 16;

    /// <summary>A batch admitted this long ago and never completed is taken as lost (longer than any batch takes).</summary>
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(10);

    /// <summary>
    /// Admits a batch of <paramref name="calls"/> calls whose worst case is <paramref name="estimate"/> tokens, reserving a
    /// block first when what is held doesn't cover it.
    /// </summary>
    /// <exception cref="LlmCapException">The run's calls or tokens are used up (Ai:Llm:MaxCallsPerRun, MaxTokensPerRun).</exception>
    /// <exception cref="RunNotActiveException">The run's usage was closed (it ended).</exception>
    /// <exception cref="UsageLimitException">The workspace has no <c>ai_tokens</c> left (402), and the other usage problems.</exception>
    public async Task AdmitAsync(Run run, Workspace workspace, int calls, long estimate, CancellationToken cancellationToken)
    {
        var limits = options.Value;
        var maxTokens = Math.Min(limits.MaxTokensPerRun, run.LlmTokenLimit ?? long.MaxValue);
        var usage = await usages.GetAsync(run.Id, cancellationToken);
        if (usage is null)
        {
            usage = new RunLlmUsage(run.Id, run.WorkspaceId);
            if (!await usages.TryAddAsync(usage, cancellationToken))
            {
                usage = await usages.GetAsync(run.Id, cancellationToken) ?? throw new ConcurrencyConflictException();
            }
            else if (!await runs.ExistsAsync(run.Id, cancellationToken))
            {
                // The run was checked while it was active, then ended, was settled and deleted with its (closed) usage
                // before this batch added one (RunDeletion deletes the usage after the record): nothing would ever
                // settle it, so it goes again and the batch is refused.
                await usages.TryDeleteAsync(usage, cancellationToken);
                throw new RunNotActiveException();
            }
        }

        for (var attempt = 1; ; attempt++)
        {
            if (usage.IsClosed)
                throw new RunNotActiveException();
            if (usage.CallsLeft(limits.MaxCallsPerRun) < calls)
                throw await CappedAsync(usage, run.Id,
                    $"The run has made {usage.Calls} of its {limits.MaxCallsPerRun} model calls (Ai:Llm:MaxCallsPerRun); this batch has {calls}.");
            if (usage.TokensLeft(maxTokens) < estimate)
                throw await CappedAsync(usage, run.Id,
                    $"The run has used {usage.UsedTokens + usage.PendingTokens} of its {maxTokens} tokens " +
                    $"({(maxTokens < limits.MaxTokensPerRun ? "what the assistant's other test runs left of " : "")}Ai:Llm:MaxTokensPerRun); " +
                    $"this batch could use up to {estimate}.");

            UsageHold? made = null;
            var shortfall = usage.Shortfall(estimate);
            if (shortfall > 0)
            {
                // A block covers at least this batch; otherwise Ai:Llm:ReserveTokens, but never past the run's cap.
                var size = Math.Max(shortfall, Math.Min(limits.ReserveTokens, maxTokens - usage.ReservedTokens));
                var user = await users.GetByIdAsync(run.CreatedByUserId, cancellationToken) ?? throw new RunNotActiveException();
                // The random part keeps two batches that add a block at once from sharing one.
                made = await meter.ReserveAsync(workspace.ExternalId, user.Sub, UsageMeters.AiTokens, size,
                    $"llm-run:{run.Id}:{Guid.NewGuid():N}", cancellationToken);
                if (!usage.AddBlock(made.Id, size))
                {
                    await meter.ReleaseAsync(made.Id);
                    throw await CappedAsync(usage, run.Id, $"The run holds {RunLlmUsage.MaxBlocks} blocks of tokens already.");
                }
            }
            if (!usage.Admit(calls, estimate))
                throw new InvalidOperationException($"Run {run.Id}'s batch wasn't admitted after its block was reserved.");

            try
            {
                // Once a block is reserved, the save isn't cancelled with the request: it decides whether the block
                // is kept or goes back.
                await usages.SaveChangesAsync(made is null ? cancellationToken : CancellationToken.None);
                return;
            }
            catch (Exception ex) when (made is not null && ex is not ConcurrencyConflictException)
            {
                // The database refused the save: the block reserved in this attempt wasn't saved, so it goes back now
                // rather than holding the workspace's tokens until the reservation expires.
                await meter.ReleaseAsync(made.Id);
                throw;
            }
            catch (ConcurrencyConflictException)
            {
                // Another batch or the settlement changed the row first (it is reloaded): decide again. A block reserved
                // in this attempt wasn't saved, so it goes back.
                if (made is not null)
                    await meter.ReleaseAsync(made.Id);
                if (attempt == MaxAttempts)
                    throw;
                logger.LogDebug("Run {RunId}'s model usage changed while a batch was admitted; deciding again", run.Id);
            }
        }
    }

    /// <summary>
    /// Records that the run reached its caps (<see cref="RunLlmUsage.CappedAtUtc"/>, the "capped" on run lists) and returns
    /// the refusal to throw. Recording it is best effort: the refusal stands either way.
    /// </summary>
    private async Task<LlmCapException> CappedAsync(RunLlmUsage usage, Guid runId, string detail)
    {
        for (var attempt = 1; attempt <= MaxAttempts; attempt++)
        {
            try
            {
                if (usage.MarkCapped())
                    await usages.SaveChangesAsync(CancellationToken.None);
                break;
            }
            catch (ConcurrencyConflictException)
            {
                // the row was reloaded: mark it again, unless another batch already did
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Couldn't record that run {RunId} reached its model-call caps", runId);
                break;
            }
        }
        return new LlmCapException(detail);
    }

    /// <summary>
    /// Counts a completed batch: its worst case gives way to what it used (the provider's tokens, and
    /// <paramref name="chargedTokens"/> <c>ai_tokens</c>: those weighed by the model's input, cached-input and output
    /// multipliers; by default their sum). Never cancelled: the tokens were spent.
    /// </summary>
    public async Task CompleteAsync(Guid runId, long estimate, long inputTokens, long outputTokens,
        long? chargedTokens = null)
    {
        for (var attempt = 1; attempt <= MaxAttempts; attempt++)
        {
            try
            {
                var usage = await usages.GetAsync(runId, CancellationToken.None);
                if (usage is null || !await usages.ReloadAsync(usage, CancellationToken.None))
                    return;
                usage.Complete(estimate, inputTokens, outputTokens, chargedTokens);
                await usages.SaveChangesAsync(CancellationToken.None);
                return;
            }
            catch (ConcurrencyConflictException)
            {
                // decide again on the reloaded row
            }
            catch (Exception ex)
            {
                NotCounted(ex);
                return;
            }
        }
        NotCounted(null);

        void NotCounted(Exception? reason) => logger.LogError(LogEvents.CorrectByHand, reason,
            "Run {RunId}'s model calls aren't charged: {Input} input and {Output} output tokens, {Charged} ai_tokens",
            runId, inputTokens, outputTokens, chargedTokens ?? inputTokens + outputTokens);
    }

    /// <summary>
    /// Settles an ended run's <c>ai_tokens</c>: closes its usage (fixing the quantity) once no batch is in flight,
    /// commits each block's share and releases the rest. True when settled (or there was nothing to settle); false when
    /// a batch is still in flight or the usage meter couldn't take it yet, so the caller retries.
    /// </summary>
    public async Task<bool> SettleAsync(Run run, CancellationToken cancellationToken)
    {
        var usage = await usages.GetAsync(run.Id, cancellationToken);
        if (usage is null)
        {
            if (!run.IsServerRun)
                return true; // only server runs call a model
            // No batch was admitted. The run's usage is added closed (and settled, with nothing to settle) all the same:
            // a first batch being admitted right now, checked while the run was active, then finds it closed and is
            // refused, instead of opening a usage after this settlement that nothing would ever settle.
            var closed = new RunLlmUsage(run.Id, run.WorkspaceId);
            closed.Close(DateTime.UtcNow);
            closed.MarkSettled();
            if (await usages.TryAddAsync(closed, cancellationToken))
                return true;
            // That batch added it first: its usage is settled as any other.
            usage = await usages.GetAsync(run.Id, cancellationToken);
            if (usage is null)
                return false;
        }
        if (usage.SettledAtUtc is not null)
            return true;
        if (!usage.IsClosed)
        {
            if (!usage.Close(DateTime.UtcNow - StaleAfter))
            {
                logger.LogInformation("Run {RunId} ended with a model batch in flight; its tokens are settled once it completes", run.Id);
                return false;
            }
            try
            {
                await usages.SaveChangesAsync(cancellationToken);
            }
            catch (ConcurrencyConflictException)
            {
                return false; // a batch completed meanwhile: the next try closes it
            }
        }

        var settled = true;
        foreach (var (block, share) in usage.Settlement())
            settled &= await meter.CommitAsync(block.ReservationId, share);
        if (!settled)
        {
            logger.LogWarning("The ai_tokens of run {RunId} aren't settled yet; the status poller retries", run.Id);
            return false;
        }

        if (!usage.MarkSettled())
            return true;
        try
        {
            await usages.SaveChangesAsync(cancellationToken);
        }
        catch (ConcurrencyConflictException)
        {
            return false; // settled again on the next try (commits and releases are idempotent)
        }
        logger.LogInformation("Settled run {RunId}'s model calls: {Calls} calls, {Quantity} ai_tokens", run.Id, usage.Calls, usage.Quantity);
        return true;
    }

    /// <summary>
    /// Keeps an open usage's blocks held. One that can't be kept longer isn't asked about again; its tokens still count when
    /// the run settles.
    /// </summary>
    public async Task ExtendAsync(Guid runId, CancellationToken cancellationToken)
    {
        var usage = await usages.GetAsync(runId, cancellationToken);
        if (usage is null || usage.IsClosed)
            return;
        var refused = new List<int>();
        var reached = true;
        foreach (var block in usage.Blocks.Where(b => !b.ExtendRefused))
        {
            try
            {
                if (await meter.ExtendAsync(block.ReservationId, RunUsageSettlement.ExtendMinutes, cancellationToken) is null)
                    refused.Add(block.Number);
            }
            catch (UsageUnavailableException)
            {
                reached = false; // the next poll asks again
            }
        }
        // Both, when some were refused and the rest extended: the rest's renewal counts.
        if (!(usage.MarkBlocksExtendRefused(refused) | (reached && usage.MarkReservationExtended())))
            return;
        try
        {
            await usages.SaveChangesAsync(cancellationToken);
        }
        catch (ConcurrencyConflictException)
        {
            // a batch changed it meanwhile; the next poll extends again
        }
    }
}
