using System.Text.Json;

namespace Chaox.Domain.Usage;

/// <summary>
/// A server run's language-model calls (<c>cx.llm()</c>, C18): how many it made and the tokens they used, the
/// <c>ai_tokens</c> held for it in blocks, and its settlement. One per server run that called a model or was settled (an
/// empty one, closed then, so no batch is admitted after the settlement), keyed by the run's id.
/// </summary>
/// <remarks>
/// <para>
/// A batch is <b>admitted</b> before its model calls are made: its calls are counted and its worst case (the prompts at
/// four characters per token plus their output cap) is held as pending, so the per-run caps hold even while batches are
/// in flight. When the batch's calls are done it is <b>completed</b>: the pending worst case gives way to what the
/// provider reported. Blocks of <c>ai_tokens</c> are reserved with the usage meter whenever the used, pending and new
/// tokens would pass what is held.
/// </para>
/// <para>
/// At the run's end the usage is <b>closed</b> (no batch is admitted after it) once nothing is pending, which fixes
/// <see cref="Quantity"/>; the blocks are then committed up to it and the rest released, and the usage is marked
/// <b>settled</b>. Every transition returns false, changing nothing, when it doesn't apply; the row version makes
/// concurrent writers (two batches, a batch and the settlement) decide again on the current state.
/// </para>
/// </remarks>
public sealed class RunLlmUsage
{
    public const int MaxBlocks = 64;

    public Guid RunId { get; private set; }

    /// <summary>The run's workspace: its usage is charged there.</summary>
    public Guid WorkspaceId { get; private set; }

    /// <summary>Model calls admitted (each prompt of a batch is one, a schema's retry too).</summary>
    public int Calls { get; private set; }

    /// <summary>Input (prompt) tokens the provider reported for completed calls (estimated when it reported none).</summary>
    public long InputTokens { get; private set; }

    /// <summary>Output tokens of completed calls.</summary>
    public long OutputTokens { get; private set; }

    /// <summary>
    /// The <c>ai_tokens</c> completed calls count as: their input, cached-input and output tokens weighed by the
    /// multipliers of the model each call used (<c>Ai:Models</c>; 1 unless configured), rounded up per call. The caps,
    /// the blocks and the settlement count these.
    /// </summary>
    public long ChargedTokens { get; private set; }

    /// <summary>The worst case of the batches admitted and not completed yet, as <c>ai_tokens</c>.</summary>
    public long PendingTokens { get; private set; }

    /// <summary>When the latest batch was admitted.</summary>
    public DateTime? LastAdmittedAtUtc { get; private set; }

    /// <summary>The <c>ai_tokens</c> reserved for the run so far (the blocks together).</summary>
    public long ReservedTokens { get; private set; }

    /// <summary>The reservations as JSON (<see cref="Blocks"/>).</summary>
    public string BlocksJson { get; private set; } = "[]";

    /// <summary>
    /// When the blocks' reservations were last renewed together: the oldest renewal outstanding. A block reserved since
    /// leaves it alone (it is younger), so the blocks made before it are extended in time (BILL F5); the poller then
    /// extends them all.
    /// </summary>
    public DateTime? ReservationRenewedAtUtc { get; private set; }

    /// <summary>
    /// When Accounts had refused to extend every block (each is marked, <see cref="LlmTokenBlock.ExtendRefused"/>):
    /// the usage is never asked about again. Until then the others are still extended.
    /// </summary>
    public DateTime? ReservationExtendRefusedAtUtc { get; private set; }

    /// <summary>
    /// When a batch was first refused for the run's caps (<c>Ai:Llm:MaxCallsPerRun</c>, <c>MaxTokensPerRun</c>): the run's
    /// later model calls got <c>cap</c> instead of an answer. Run lists show it as "capped".
    /// </summary>
    public DateTime? CappedAtUtc { get; private set; }

    /// <summary>When the usage was closed at the run's end: no batch is admitted after it.</summary>
    public DateTime? ClosedAtUtc { get; private set; }

    /// <summary>The <c>ai_tokens</c> to settle, fixed when the usage is closed.</summary>
    public long? Quantity { get; private set; }

    public DateTime? SettledAtUtc { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>The <c>ai_tokens</c> completed calls used (<see cref="ChargedTokens"/>).</summary>
    public long UsedTokens => ChargedTokens;

    public bool IsClosed => ClosedAtUtc is not null;

    public bool IsCapped => CappedAtUtc is not null;

    private RunLlmUsage() { } // For EF Core

    public RunLlmUsage(Guid runId, Guid workspaceId)
    {
        if (runId == Guid.Empty)
            throw new ArgumentException("Run id is required", nameof(runId));
        if (workspaceId == Guid.Empty)
            throw new ArgumentException("Workspace id is required", nameof(workspaceId));
        RunId = runId;
        WorkspaceId = workspaceId;
        CreatedAtUtc = DateTime.UtcNow;
    }

    /// <summary>The reservations, in the order they were made.</summary>
    public IReadOnlyList<LlmTokenBlock> Blocks =>
        JsonSerializer.Deserialize<List<LlmTokenBlock>>(BlocksJson, JsonOptions) ?? [];

    /// <summary>How many more tokens must be held before a batch of <paramref name="estimate"/> tokens is admitted.</summary>
    public long Shortfall(long estimate) => Math.Max(0, UsedTokens + PendingTokens + Math.Max(0, estimate) - ReservedTokens);

    /// <summary>
    /// Records a reservation of <paramref name="quantity"/> tokens. False once closed, or when the run holds
    /// <see cref="MaxBlocks"/> already.
    /// </summary>
    public bool AddBlock(string reservationId, long quantity)
    {
        if (IsClosed || quantity <= 0)
            return false;
        var blocks = Blocks.ToList();
        if (blocks.Count >= MaxBlocks)
            return false;
        blocks.Add(new LlmTokenBlock(blocks.Count + 1, reservationId, quantity));
        BlocksJson = JsonSerializer.Serialize(blocks, JsonOptions);
        ReservedTokens += quantity;
        ReservationRenewedAtUtc ??= DateTime.UtcNow;
        return true;
    }

    /// <summary>
    /// Admits a batch of <paramref name="calls"/> calls whose worst case is <paramref name="estimate"/> tokens. False once
    /// closed, or when the held tokens don't cover it.
    /// The caller checks the caps first (<see cref="CallsLeft"/>, <see cref="TokensLeft"/>).
    /// </summary>
    public bool Admit(int calls, long estimate)
    {
        if (IsClosed || calls <= 0 || Shortfall(estimate) > 0)
            return false;
        Calls += calls;
        PendingTokens += Math.Max(0, estimate);
        LastAdmittedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>Records that a batch was refused for the run's caps; false when it was already recorded.</summary>
    public bool MarkCapped()
    {
        if (CappedAtUtc is not null)
            return false;
        CappedAtUtc = DateTime.UtcNow;
        return true;
    }

    public int CallsLeft(int maxCalls) => Math.Max(0, maxCalls - Calls);

    public long TokensLeft(long maxTokens) => Math.Max(0, maxTokens - UsedTokens - PendingTokens);

    /// <summary>
    /// Completes an admitted batch: its worst case leaves <see cref="PendingTokens"/> and what it used is counted, as
    /// the provider's tokens and as <paramref name="chargedTokens"/> <c>ai_tokens</c> (by default their sum: a model
    /// whose weights are all 1). A batch completed after the usage was closed (as stale) is counted for display
    /// only; its charge was fixed then.
    /// </summary>
    public void Complete(long estimate, long inputTokens, long outputTokens, long? chargedTokens = null)
    {
        PendingTokens = Math.Max(0, PendingTokens - Math.Max(0, estimate));
        InputTokens += Math.Max(0, inputTokens);
        OutputTokens += Math.Max(0, outputTokens);
        ChargedTokens += Math.Max(0, chargedTokens ?? Math.Max(0, inputTokens) + Math.Max(0, outputTokens));
    }

    /// <summary>
    /// Closes the usage at the run's end and fixes <see cref="Quantity"/>: the tokens used, once no batch is pending. A
    /// batch pending since before <paramref name="staleBeforeUtc"/> never got an answer (the replica answering it stopped),
    /// so it is free. False while a batch is in flight, or once closed.
    /// </summary>
    public bool Close(DateTime staleBeforeUtc)
    {
        if (IsClosed)
            return false;
        if (PendingTokens > 0 && LastAdmittedAtUtc >= staleBeforeUtc)
            return false;
        PendingTokens = 0;
        Quantity = UsedTokens;
        ClosedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>
    /// What each block settles with: its share of <see cref="Quantity"/>, blocks in order (the last one takes what the
    /// estimates under-held), 0 for a block to release.
    /// </summary>
    public IReadOnlyList<(LlmTokenBlock Block, long Quantity)> Settlement()
    {
        var blocks = Blocks;
        var remaining = Quantity ?? 0;
        var shares = new List<(LlmTokenBlock, long)>(blocks.Count);
        for (var i = 0; i < blocks.Count; i++)
        {
            var share = i == blocks.Count - 1 ? remaining : Math.Min(blocks[i].Quantity, remaining);
            remaining -= share;
            shares.Add((blocks[i], share));
        }
        return shares;
    }

    public bool MarkSettled()
    {
        if (!IsClosed || SettledAtUtc is not null)
            return false;
        SettledAtUtc = DateTime.UtcNow;
        return true;
    }

    public bool MarkReservationExtended()
    {
        if (IsClosed)
            return false;
        ReservationRenewedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>
    /// Marks the blocks numbered <paramref name="numbers"/> as refused an extension: they are never asked again, the
    /// others still are. Once no block is left to extend, the usage is marked refused. False when nothing
    /// changed.
    /// </summary>
    public bool MarkBlocksExtendRefused(IReadOnlyCollection<int> numbers)
    {
        if (IsClosed || numbers.Count == 0)
            return false;
        var blocks = Blocks.ToList();
        var changed = false;
        for (var i = 0; i < blocks.Count; i++)
        {
            if (numbers.Contains(blocks[i].Number) && !blocks[i].ExtendRefused)
            {
                blocks[i] = blocks[i] with { ExtendRefused = true };
                changed = true;
            }
        }
        if (!changed)
            return false;
        BlocksJson = JsonSerializer.Serialize(blocks, JsonOptions);
        if (!blocks.Any(b => !b.ExtendRefused))
            ReservationExtendRefusedAtUtc ??= DateTime.UtcNow;
        return true;
    }

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
}

/// <summary>
/// One reservation of <c>ai_tokens</c> for a run's model calls. <paramref name="ReservationId"/> is Accounts'.
/// <paramref name="ExtendRefused"/>: it can't be kept longer, so Accounts isn't asked again.
/// </summary>
public sealed record LlmTokenBlock(int Number, string ReservationId, long Quantity, bool ExtendRefused = false);

/// <summary>A run's <see cref="RunLlmUsage"/> rows. Saves are conditional on the row being unchanged since it was read.</summary>
public interface IRunLlmUsageRepository
{
    Task<RunLlmUsage?> GetAsync(Guid runId, CancellationToken ct = default);

    /// <summary>The rows of these runs (read-only), by run id; runs without one are left out.</summary>
    Task<IReadOnlyDictionary<Guid, RunLlmUsage>> GetByRunIdsAsync(IReadOnlyCollection<Guid> runIds, CancellationToken ct = default);

    /// <summary>Adds a new row and saves it; false when another writer added it first (read it again).</summary>
    Task<bool> TryAddAsync(RunLlmUsage usage, CancellationToken ct = default);

    /// <summary>Saves changes; throws <see cref="ConcurrencyConflictException"/> (the row is reloaded) when another writer won.</summary>
    Task SaveChangesAsync(CancellationToken ct = default);

    /// <summary>Re-reads the row; false when it no longer exists.</summary>
    Task<bool> ReloadAsync(RunLlmUsage usage, CancellationToken ct = default);

    /// <summary>Open usages (not closed) that hold reservations last renewed before <paramref name="renewedBeforeUtc"/>.</summary>
    Task<IReadOnlyList<Guid>> GetOpenWithReservationsRenewedBeforeAsync(DateTime renewedBeforeUtc, CancellationToken ct = default);

    /// <summary>
    /// Deletes the run's usage once it is settled (the run itself was just deleted); false when it has none, or one that
    /// isn't settled (which stays, so its reservations are still settled or extended).
    /// </summary>
    Task<bool> DeleteSettledAsync(Guid runId, CancellationToken ct = default);

    /// <summary>Deletes this row unless another writer changed it since it was read; false then (the row is reloaded).</summary>
    Task<bool> TryDeleteAsync(RunLlmUsage usage, CancellationToken ct = default);
}
