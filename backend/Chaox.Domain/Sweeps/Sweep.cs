using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;

namespace Chaox.Domain.Sweeps;

/// <summary>
/// A parameter sweep (docs/CONTRACTS.md C15): one simulation's code run over a grid, a random sample or a search of parameter
/// values, each point with several seeds, as ordinary server runs (<see cref="Run.SweepId"/>, <see cref="Run.SweepIndex"/>).
/// The sweep scheduler creates the runs as the workspace's <c>concurrent_cloud_runs</c> slots free up, records what each
/// one ended with (<see cref="SweepResult"/>), and writes the results table to <c>sweeps/{id}/</c> in object storage.
/// </summary>
/// <remarks>
/// The sweep keeps the code it runs (<see cref="Source"/>), so every run of it runs the same code even when the
/// simulation is saved meanwhile, and its spec as it was resolved (<see cref="SpecJson"/>: seeds expanded, the random
/// sample's seed chosen). Statuses only move forward: Queued, then Running, then one of the four ends; every change
/// returns false, changing nothing, when it no longer applies, so the scheduler and a person's cancel can race safely
/// (sweeps carry a row version, like runs).
/// </remarks>
public sealed class Sweep : IListed
{
    public Guid Id { get; private set; }

    /// <summary>The workspace it belongs to: its simulation's, or the one a scratch sweep was started in.</summary>
    public Guid WorkspaceId { get; private set; }

    /// <summary>The member who started it. Its runs are started (and metered) as them.</summary>
    public Guid CreatedByUserId { get; private set; }

    /// <summary>The simulation it sweeps; null for a scratch sweep (code an agent swept without saving it).</summary>
    public Guid? SimulationId { get; private set; }

    /// <summary>
    /// The version whose code it runs, when <see cref="Source"/> was that version's code when the sweep was created; null
    /// for other code. Sweeps of other code are for the workspace's members only, as runs of it are.
    /// </summary>
    public Guid? SimulationVersionId { get; private set; }

    public RunOrigin Origin { get; private set; }

    /// <summary>The kind of every run it starts: quick or batch.</summary>
    public RunKind Kind { get; private set; }

    public SweepStatus Status { get; private set; }

    /// <summary>The Python source every run of the sweep runs.</summary>
    public string Source { get; private set; } = string.Empty;

    /// <summary>Lowercase hex sha256 of <see cref="Source"/>.</summary>
    public string CodeSha256 { get; private set; } = string.Empty;

    private readonly List<SweepDataFile> _dataFiles = [];

    /// <summary>The immutable input manifest. Every file keeps its simulation's object alive.</summary>
    public IReadOnlyCollection<SweepDataFile> DataFiles => _dataFiles.AsReadOnly();

    /// <summary>Digest of the manifest, even an empty one.</summary>
    public string? InputsSha256 { get; private set; }

    /// <summary>Whether the manifest is whole: a row that went missing or changed no longer adds up to the digest.</summary>
    public bool HasPinnedInputs() => InputsSha256 == SweepDataFile.Digest(_dataFiles);

    /// <summary>The spec as it was resolved (C15), a JSON object.</summary>
    public string SpecJson { get; private set; } = "{}";

    // Reviewed compute ceilings survive queued work, definition edits and server configuration changes.
    // Ordinary sweeps leave these unset and retain the existing scheduler semantics.
    public int? ApprovedTimeLimitSeconds { get; init; }
    public int? ApprovedCpuMillicores { get; init; }
    public int? ApprovedMemoryMb { get; init; }

    public bool AllowsResources(int seconds, int cpu, int memory) =>
        !(seconds > ApprovedTimeLimitSeconds || cpu > ApprovedCpuMillicores || memory > ApprovedMemoryMb);

    /// <summary>Runs in all: points × seeds.</summary>
    public int Total { get; private set; }

    /// <summary>Runs that ended and whose end is recorded (<see cref="SweepResult"/>), failed ones included.</summary>
    public int Done { get; private set; }

    /// <summary>Of <see cref="Done"/>, the runs that ended without a result: failed, error or canceled.</summary>
    public int Failed { get; private set; }

    /// <summary>Why the sweep ended early (<c>partial</c>, <c>failed</c>): <c>{"message", "code"?}</c>.</summary>
    public string? ErrorJson { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>When its first run was created.</summary>
    public DateTime? StartedAtUtc { get; private set; }

    /// <summary>When it ended (its runs may still be finishing after a <c>partial</c> end or a cancel).</summary>
    public DateTime? CompletedAtUtc { get; private set; }

    /// <summary>
    /// When the retention sweeper deletes it (and what is left of its runs): fixed at creation, like a run's, unless
    /// someone deletes it before (<see cref="Delete"/>). Nobody sees an ended sweep past it.
    /// </summary>
    public DateTime? ExpiresAtUtc { get; private set; }

    /// <summary>The results table's URI (<c>…/sweeps/{id}/results.csv</c>) once it was written.</summary>
    public string? ResultsUri { get; private set; }

    /// <summary>When the results table was last written.</summary>
    public DateTime? ResultsWrittenAtUtc { get; private set; }

    /// <summary>A run's end was recorded since the results table was last written.</summary>
    public bool ResultsDirty { get; private set; }

    /// <summary>
    /// The sweep has ended, every run it created has ended and is recorded, and the final results are written: the
    /// scheduler has nothing left to do for it.
    /// </summary>
    public bool ResultsComplete { get; private set; }

    /// <summary>Until when one scheduler (of possibly several API replicas) works on the sweep.</summary>
    public DateTime? LeaseUntilUtc { get; private set; }

    /// <summary>
    /// Past the highest index whose run the scheduler created: an index below it never starts again, even when its run
    /// was deleted before its end was recorded (BILL F3). The scheduler also looks at the runs and results there are,
    /// which cover a sweep that started before this was kept.
    /// </summary>
    public int NextIndex { get; private set; }

    public bool IsScratch => SimulationId is null;

    public bool RanSavedCode => SimulationVersionId is not null;

    private Sweep() { } // For EF Core

    public Sweep(
        Guid workspaceId,
        Guid createdByUserId,
        Guid? simulationId,
        Guid? simulationVersionId,
        RunOrigin origin,
        RunKind kind,
        string source,
        string codeSha256,
        string specJson,
        int total,
        DateTime? expiresAtUtc,
        IEnumerable<SimulationDataFile> dataFiles)
    {
        if (workspaceId == Guid.Empty)
            throw new ArgumentException("Workspace id is required", nameof(workspaceId));
        if (createdByUserId == Guid.Empty)
            throw new ArgumentException("Creator user id is required", nameof(createdByUserId));
        if (simulationId == Guid.Empty)
            throw new ArgumentException("A simulation id can't be empty (leave it out for a scratch sweep)", nameof(simulationId));
        if (simulationId is null && simulationVersionId is not null)
            throw new ArgumentException("A scratch sweep has no simulation version", nameof(simulationVersionId));
        if (kind == RunKind.Browser)
            throw new ArgumentException("Sweeps run on the server", nameof(kind));
        if (codeSha256 is not { Length: Run.CodeSha256Length } || !codeSha256.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
            throw new ArgumentException("The code's sha256 must be 64 lowercase hex characters", nameof(codeSha256));
        if (total < 1)
            throw new ArgumentOutOfRangeException(nameof(total), "A sweep has at least one run.");

        Id = Guid.NewGuid();
        WorkspaceId = workspaceId;
        CreatedByUserId = createdByUserId;
        SimulationId = simulationId;
        SimulationVersionId = simulationVersionId;
        Origin = origin;
        Kind = kind;
        Source = source;
        CodeSha256 = codeSha256;
        _dataFiles.AddRange(dataFiles.Select(f => new SweepDataFile(f)));
        if (IsScratch && _dataFiles.Count > 0)
            throw new ArgumentException("A scratch sweep has no simulation data files.", nameof(dataFiles));
        InputsSha256 = SweepDataFile.Digest(_dataFiles);
        SpecJson = specJson;
        Total = total;
        Status = SweepStatus.Queued;
        CreatedAtUtc = DateTime.UtcNow;
        ExpiresAtUtc = expiresAtUtc;
    }

    /// <summary>Its first run was created: Queued→Running. False unless it is Queued.</summary>
    public bool MarkRunning()
    {
        if (Status != SweepStatus.Queued)
            return false;
        Status = SweepStatus.Running;
        StartedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>The run of <paramref name="index"/> was created. False when the mark is past it already.</summary>
    public bool MarkStarted(int index)
    {
        if (index < NextIndex)
            return false;
        NextIndex = index + 1;
        return true;
    }

    /// <summary>Ends the sweep (<paramref name="status"/> is an end). False, changing nothing, once it has ended.</summary>
    public bool End(SweepStatus status, string? errorJson = null)
    {
        if (Status.IsTerminal() || !status.IsTerminal())
            return false;
        Status = status;
        ErrorJson = errorJson;
        CompletedAtUtc = DateTime.UtcNow;
        ResultsDirty = true; // the final table says how it ended
        return true;
    }

    /// <summary>Someone deleted it: it is cancelled, gone for everyone at once, and the retention sweeper erases it.</summary>
    public void Delete()
    {
        End(SweepStatus.Canceled);
        ExpiresAtUtc = DateTime.UtcNow;
    }

    /// <summary>Counts a run whose end was recorded (<paramref name="withoutResult"/>: failed, error or canceled).</summary>
    public void CountEnded(bool withoutResult)
    {
        Done++;
        if (withoutResult)
            Failed++;
        ResultsDirty = true;
    }

    /// <summary>The results table was written to <paramref name="uri"/>.</summary>
    public void MarkResultsWritten(string? uri)
    {
        ResultsUri = uri ?? ResultsUri;
        ResultsWrittenAtUtc = DateTime.UtcNow;
        ResultsDirty = false;
    }

    /// <summary>Nothing is left to schedule or record. False unless the sweep has ended.</summary>
    public bool MarkResultsComplete()
    {
        if (!Status.IsTerminal() || ResultsComplete)
            return false;
        ResultsComplete = true;
        return true;
    }

    /// <summary>Takes the scheduler's lease until <paramref name="untilUtc"/>. False while another holds it.</summary>
    public bool TryLease(DateTime nowUtc, DateTime untilUtc)
    {
        if (LeaseUntilUtc is { } held && held > nowUtc)
            return false;
        LeaseUntilUtc = untilUtc;
        return true;
    }

    public void ReleaseLease() => LeaseUntilUtc = null;
}

/// <summary>
/// How one run of a sweep ended, recorded once it has (the scheduler reads its summary and its recording's metrics):
/// what the results table and the per-point aggregate are made of. It outlives the run, so the table keeps a run that
/// was deleted.
/// </summary>
public sealed class SweepResult
{
    public Guid SweepId { get; private set; }

    /// <summary>The run's place in the sweep (<see cref="Run.SweepIndex"/>), which says its point and seed (C15).</summary>
    public int Index { get; private set; }

    public Guid RunId { get; private set; }

    public RunStatus Status { get; private set; }

    /// <summary>
    /// The run's numbers, a JSON object: each summary number as <c>summary.key</c> (nested keys joined with dots) and the
    /// last value of each metric by its name (null when the run's last value was null). Empty without a recording.
    /// </summary>
    public string ValuesJson { get; private set; } = "{}";

    public DateTime RecordedAtUtc { get; private set; }

    /// <summary>Ended with a result the aggregate counts: completed or time_limit.</summary>
    public bool HasResult => Status is RunStatus.Completed or RunStatus.TimeLimit;

    private SweepResult() { } // For EF Core

    public SweepResult(Guid sweepId, int index, Guid runId, RunStatus status, string valuesJson)
    {
        if (!status.IsTerminal())
            throw new ArgumentException("Only an ended run is recorded", nameof(status));
        if (index < 0)
            throw new ArgumentOutOfRangeException(nameof(index));
        SweepId = sweepId;
        Index = index;
        RunId = runId;
        Status = status;
        ValuesJson = valuesJson;
        RecordedAtUtc = DateTime.UtcNow;
    }
}
