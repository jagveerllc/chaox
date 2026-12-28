namespace Chaox.Domain.Runs;

/// <summary>
/// One run of a simulation's Python code: a server run (quick or batch) that the cloudrunner executes, or a browser run
/// whose recording was uploaded. A run is a reproducible record: the code's sha256, the parameters, the seed and the
/// runtime version, plus its C4 recording under <c>runs/{id}/</c> in object storage (docs/CONTRACTS.md).
/// </summary>
/// <remarks>
/// Statuses only move forward (<see cref="RunStatus"/>); every transition returns false, changing nothing, when it no
/// longer applies, so concurrent writers (callbacks, the status poller, the submitter, a cancel) can each decide
/// from what they read and lose a race harmlessly. Server runs hold a usage reservation from creation until the save
/// that ends them fixes what to settle (<see cref="UsageQuantity"/>); they are marked settled only once the usage meter
/// took it.
/// </remarks>
public sealed class Run : IListed
{
    /// <summary>The longest time limit any server run may ask for: 60 minutes (DESIGN 5.3).</summary>
    public const int MaxTimeLimitSeconds = 3600;

    /// <summary>The shortest time limit a server run may ask for.</summary>
    public const int MinTimeLimitSeconds = 1;

    public const int CodeSha256Length = 64;
    public const int MaxRuntimeVersionLength = 32;

    /// <summary>The longest name a person can give a run.</summary>
    public const int MaxNameLength = 100;

    /// <summary>The longest note a person can write on a run.</summary>
    public const int MaxNoteLength = 2000;

    /// <summary>Content hashes pinned until standalone compute ends. Expired pins are released under the data lock.</summary>
    public string[] InputHashes { get; private set; } = [];

    public void PinInputs(IEnumerable<string> hashes)
    {
        if (SimulationId is null || SweepId is not null || Status != RunStatus.Queued || InputHashes.Length != 0)
            throw new InvalidOperationException("Only a new standalone simulation run can pin inputs.");
        InputHashes = hashes.Distinct(StringComparer.Ordinal).ToArray();
    }

    public void ReleaseInputs()
    {
        if (!Status.IsTerminal()) throw new InvalidOperationException("The run may still need its inputs.");
        InputHashes = [];
    }

    public Guid Id { get; private set; }

    /// <summary>The workspace the run belongs to: its simulation's, or the one a scratch run was started in. Its usage is charged there.</summary>
    public Guid WorkspaceId { get; private set; }

    /// <summary>The member who started (or uploaded) the run. Usage is attributed to them while they can still edit.</summary>
    public Guid CreatedByUserId { get; private set; }

    /// <summary>
    /// The simulation whose code (or whose context, for unsaved code) ran; null for a <b>scratch run</b>: code an agent
    /// ran in a workspace without saving a simulation (<see cref="IsScratch"/>).
    /// </summary>
    public Guid? SimulationId { get; private set; }

    /// <summary>
    /// The simulation version whose source this run executed, when the code that ran was that version's code at the
    /// time; null when the caller ran other code (unsaved editor code, an agent's draft).
    /// </summary>
    public Guid? SimulationVersionId { get; private set; }

    /// <summary>
    /// A positive attestation by the server at submission: the source and data came from the same
    /// already-published immutable version. Never inferred from an eventual match or a browser upload.
    /// This alone does not grant access: the parent must still be public and the version still locked.
    /// </summary>
    public bool PublicationVerified { get; private set; }

    /// <summary>The sweep that started this run (docs/CONTRACTS.md C15), when one did; null for every other run.</summary>
    public Guid? SweepId { get; private set; }

    /// <summary>The run's place in its sweep (<c>seed index × points + point</c>); null outside a sweep.</summary>
    public int? SweepIndex { get; private set; }

    public RunKind Kind { get; private set; }

    public RunOrigin Origin { get; private set; }

    /// <summary>
    /// What the workspace's members call the run (one line, at most <see cref="MaxNameLength"/> characters); null until
    /// someone names it. Shown in run lists, comparisons and replays instead of its date.
    /// </summary>
    public string? Name { get; private set; }

    /// <summary>A note on the run (plain text, at most <see cref="MaxNoteLength"/> characters); null when it has none.</summary>
    public string? Note { get; private set; }

    public RunStatus Status { get; private set; }

    /// <summary>Lowercase hex sha256 of the UTF-8 source that ran.</summary>
    public string CodeSha256 { get; private set; } = string.Empty;

    /// <summary>The parameter values the caller gave, as a JSON object (defaults fill the rest at run time).</summary>
    public string ParamsJson { get; private set; } = "{}";

    /// <summary>
    /// New values of live parameters from a step on, a JSON list of <c>{"step", "params"}</c>; null when the run has none.
    /// They are part of the run: with the same seed and the same changes it gives the same result.
    /// </summary>
    public string? ChangesJson { get; private set; }

    /// <summary>
    /// The most <c>ai_tokens</c> that the run's model calls may use, when that is less than any run may: what the
    /// assistant's other test runs in the same answer left. Null for every other run.
    /// </summary>
    public long? LlmTokenLimit { get; private set; }

    /// <summary>The seed (0 to 2^32-1). Chosen by the API when the caller gave none, so every run is reproducible.</summary>
    public long Seed { get; private set; }

    /// <summary>Steps asked for; null means the simulation's <c>cx.settings</c> (filled in from the recording when known).</summary>
    public int? Steps { get; private set; }

    /// <summary>The step size asked for; null means the simulation's <c>cx.settings</c>.</summary>
    public double? Dt { get; private set; }

    /// <summary>Record spatial frames every this many steps; null lets the runtime choose.</summary>
    public int? RecordEvery { get; private set; }

    /// <summary>CPU in thousandths of a core (1000 = one core).</summary>
    public int CpuMillicores { get; private set; }

    public int MemoryMb { get; private set; }

    /// <summary>Wall-clock limit: the runtime stops the run here (status <c>time_limit</c>).</summary>
    public int TimeLimitSeconds { get; private set; }

    public int StepsCompleted { get; private set; }

    /// <summary>The recording's prefix (<c>{scheme}://{bucket}/runs/{id}</c>) once the run has one.</summary>
    public string? OutputUri { get; private set; }

    /// <summary>What its recording takes in storage, counted when the run ends (an upload's when it is saved).</summary>
    public long RecordingBytes { get; private set; }

    /// <summary>What <c>summary(sim)</c> returned (a JSON object), when the run reached it.</summary>
    public string? SummaryJson { get; private set; }

    /// <summary>
    /// Why the run failed: the C1 <c>SimulationError</c> object for <c>failed</c>, or <c>{"message": ...}</c> for an
    /// infrastructure <c>error</c>.
    /// </summary>
    public string? ErrorJson { get; private set; }

    /// <summary>The <c>chaox</c> runtime version that ran it (from the recording's <c>run.json</c>).</summary>
    public string? RuntimeVersion { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>When the cloudrunner accepted the run. A Queued run without it was never submitted.</summary>
    public DateTime? SubmittedAtUtc { get; private set; }

    /// <summary>When the run started, as reported (or as the API first saw it running).</summary>
    public DateTime? StartedAtUtc { get; private set; }

    /// <summary>When the API recorded the run's end. Internal timing (settlement retries) is measured from here.</summary>
    public DateTime? CompletedAtUtc { get; private set; }

    /// <summary>How long the simulation ran by the cloudrunner's (or the browser's) clock.</summary>
    public double? DurationSeconds { get; private set; }

    /// <summary>
    /// When the retention sweeper deletes the run and its recording: fixed at creation from the workspace's
    /// <c>run_retention_days</c>; null keeps it.
    /// </summary>
    public DateTime? ExpiresAtUtc { get; private set; }

    // =========================================================================
    // Usage (docs/workspaces.md): the run's hold on its workspace's usage, and its settlement
    // =========================================================================

    /// <summary>What Accounts holds for the run (its hold's id); null for runs that aren't metered.</summary>
    public string? UsageReservationId { get; private set; }

    /// <summary>When the reservation was made, or last extended.</summary>
    public DateTime? UsageReservationRenewedAtUtc { get; private set; }

    /// <summary>
    /// When Accounts said the reservation can't be kept longer. It isn't asked again; the run's usage still counts when
    /// it ends.
    /// </summary>
    public DateTime? UsageReservationExtendRefusedAtUtc { get; private set; }

    /// <summary>
    /// The usage to settle, fixed in the same save that ended the run: the measured quantity for a charged end
    /// (<see cref="IsChargedEnd"/>), 0 for any other (the reservation is released). Retries settle this same number.
    /// </summary>
    public long? UsageQuantity { get; private set; }

    /// <summary>
    /// The CPU the run is billed for (what the cloudrunner reported, never more than it asked for), fixed with
    /// <see cref="UsageQuantity"/>; null when nothing is charged.
    /// </summary>
    public int? UsageCpuMillicores { get; private set; }

    /// <summary>The whole seconds the run is billed for, fixed with <see cref="UsageQuantity"/>; null when nothing is charged.</summary>
    public int? UsageSeconds { get; private set; }

    /// <summary>When the run's usage was settled. Until then the status poller retries the settlement.</summary>
    public DateTime? UsageSettledAtUtc { get; private set; }

    /// <summary>True when the run ended and its usage still has to be settled.</summary>
    public bool NeedsUsageSettlement => Status.IsTerminal() && UsageSettledAtUtc is null;

    /// <summary>True for runs the cloudrunner executes.</summary>
    public bool IsServerRun => Kind is RunKind.Quick or RunKind.Batch;

    /// <summary>
    /// True for a run without a simulation: code started in a workspace (an agent's draft). Only the workspace's members
    /// read it; it is metered, limited and kept like any other run.
    /// </summary>
    public bool IsScratch => SimulationId is null;

    /// <summary>
    /// True when the code that ran is a saved version's (<see cref="SimulationVersionId"/>). Runs of other code (an
    /// editor's unsaved draft, an agent's) are only for the workspace's members, even in a public simulation.
    /// </summary>
    public bool RanSavedCode => SimulationVersionId is not null;

    /// <summary>
    /// Whether the run's end is charged: the user's code used the CPU. <c>completed</c>, <c>time_limit</c> and
    /// <c>failed</c>; an <c>error</c> the code caused (phase <c>limit</c>: out of memory, a step that wouldn't stop, an
    /// oversized recording; phase <c>code</c>: it exited, killed itself or crashed, the runtime failing under it
    /// included); and a cancel after the run started. Not charged: cancels before it started, and errors of the
    /// infrastructure (never submitted, refused, lost, evicted by the platform, a broken image).
    /// </summary>
    public bool IsChargedEnd => Status switch
    {
        RunStatus.Completed or RunStatus.TimeLimit or RunStatus.Failed => true,
        RunStatus.Error => RunErrors.IsCausedByCode(ErrorJson),
        RunStatus.Canceled => StartedAtUtc is not null,
        _ => false
    };

    private Run() { } // For EF Core

    /// <summary>A new server run, Queued and not yet submitted; <paramref name="simulationId"/> is null for a scratch run.</summary>
    public Run(
        Guid workspaceId,
        Guid createdByUserId,
        Guid? simulationId,
        Guid? simulationVersionId,
        RunKind kind,
        RunOrigin origin,
        string codeSha256,
        string paramsJson,
        long seed,
        int? steps,
        double? dt,
        int? recordEvery,
        int cpuMillicores,
        int memoryMb,
        int timeLimitSeconds,
        DateTime? expiresAtUtc,
        bool publicationVerified = false,
        string? changesJson = null,
        long? llmTokenLimit = null)
    {
        if (publicationVerified && simulationVersionId is null)
            throw new ArgumentException("Public runs must name a published version.", nameof(simulationVersionId));
        PublicationVerified = publicationVerified;
        if (kind == RunKind.Browser)
            throw new ArgumentException("Browser runs are uploaded, not created", nameof(kind));
        if (timeLimitSeconds is < MinTimeLimitSeconds or > MaxTimeLimitSeconds)
            throw new ArgumentOutOfRangeException(nameof(timeLimitSeconds), $"A time limit must be {MinTimeLimitSeconds} to {MaxTimeLimitSeconds} seconds.");
        if (cpuMillicores <= 0)
            throw new ArgumentOutOfRangeException(nameof(cpuMillicores), "CPU must be positive.");
        if (memoryMb <= 0)
            throw new ArgumentOutOfRangeException(nameof(memoryMb), "Memory must be positive.");

        Init(workspaceId, createdByUserId, simulationId, simulationVersionId, kind, origin, codeSha256, paramsJson, seed, expiresAtUtc);
        ChangesJson = changesJson;
        LlmTokenLimit = llmTokenLimit;
        Steps = steps;
        Dt = dt;
        RecordEvery = recordEvery;
        CpuMillicores = cpuMillicores;
        MemoryMb = memoryMb;
        TimeLimitSeconds = timeLimitSeconds;
        Status = RunStatus.Queued;
    }

    /// <summary>
    /// A browser run whose recording was uploaded: already ended (<paramref name="status"/> is one that leaves a
    /// recording), never metered, so nothing is left to settle.
    /// </summary>
    public static Run Uploaded(
        Guid workspaceId,
        Guid createdByUserId,
        Guid simulationId,
        Guid? simulationVersionId,
        string codeSha256,
        string paramsJson,
        long seed,
        RunUploadReport report,
        string outputUri,
        DateTime? expiresAtUtc,
        Guid? id = null,
        long recordingBytes = 0)
    {
        if (!report.Status.HasRecording())
            throw new ArgumentException("An uploaded run must have ended with a recording.", nameof(report));

        var run = new Run();
        run.Init(workspaceId, createdByUserId, simulationId, simulationVersionId, RunKind.Browser, RunOrigin.Web, codeSha256,
            paramsJson, seed, expiresAtUtc);
        if (id is { } given)
            run.Id = given;
        run.ChangesJson = report.ChangesJson;
        run.Steps = report.Steps;
        run.Dt = report.Dt;
        run.RecordEvery = report.RecordEvery;
        run.Status = report.Status;
        run.StepsCompleted = Math.Max(0, report.StepsCompleted);
        run.SummaryJson = report.SummaryJson;
        run.ErrorJson = report.ErrorJson;
        run.RuntimeVersion = report.RuntimeVersion;
        run.DurationSeconds = report.DurationSeconds is { } d ? Math.Max(0, d) : null;
        run.StartedAtUtc = report.StartedAtUtc;
        run.OutputUri = outputUri;
        run.RecordingBytes = recordingBytes;
        run.CompletedAtUtc = run.CreatedAtUtc;
        run.UsageQuantity = 0;
        run.UsageSettledAtUtc = run.CreatedAtUtc;
        return run;
    }

    private void Init(
        Guid workspaceId, Guid createdByUserId, Guid? simulationId, Guid? simulationVersionId, RunKind kind, RunOrigin origin,
        string codeSha256, string paramsJson, long seed, DateTime? expiresAtUtc)
    {
        if (workspaceId == Guid.Empty)
            throw new ArgumentException("Workspace id is required", nameof(workspaceId));
        if (createdByUserId == Guid.Empty)
            throw new ArgumentException("Creator user id is required", nameof(createdByUserId));
        if (simulationId == Guid.Empty)
            throw new ArgumentException("A simulation id can't be empty (leave it out for a scratch run)", nameof(simulationId));
        if (simulationId is null && simulationVersionId is not null)
            throw new ArgumentException("A scratch run has no simulation version", nameof(simulationVersionId));
        if (codeSha256 is not { Length: CodeSha256Length } || !codeSha256.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
            throw new ArgumentException("The code's sha256 must be 64 lowercase hex characters", nameof(codeSha256));
        if (seed is < 0 or > uint.MaxValue)
            throw new ArgumentOutOfRangeException(nameof(seed), "A seed must be 0 to 2^32-1.");

        Id = Guid.NewGuid();
        WorkspaceId = workspaceId;
        CreatedByUserId = createdByUserId;
        SimulationId = simulationId;
        SimulationVersionId = simulationVersionId;
        Kind = kind;
        Origin = origin;
        CodeSha256 = codeSha256;
        ParamsJson = string.IsNullOrWhiteSpace(paramsJson) ? "{}" : paramsJson;
        Seed = seed;
        CreatedAtUtc = DateTime.UtcNow;
        ExpiresAtUtc = expiresAtUtc;
    }

    /// <summary>Makes a new server run part of a sweep, before its first save.</summary>
    public void BelongToSweep(Guid sweepId, int index)
    {
        if (sweepId == Guid.Empty)
            throw new ArgumentException("A sweep id can't be empty", nameof(sweepId));
        if (index < 0)
            throw new ArgumentOutOfRangeException(nameof(index), "A sweep index can't be negative.");
        if (!IsServerRun)
            throw new InvalidOperationException("Only server runs belong to sweeps.");
        SweepId = sweepId;
        SweepIndex = index;
    }

    /// <summary>
    /// Names the run and sets its note: each is trimmed, and an empty one removes it. A run of any status can be
    /// described (a batch run while it runs too). False when nothing changed.
    /// </summary>
    /// <param name="setName">Change the name (false keeps it, whatever <paramref name="name"/> is).</param>
    /// <param name="setNote">Change the note (false keeps it).</param>
    public bool Describe(string? name, string? note, bool setName = true, bool setNote = true)
    {
        var changed = false;
        if (setName)
        {
            var value = Clean(name, MaxNameLength, nameof(name));
            changed |= value != Name;
            Name = value;
        }
        if (setNote)
        {
            var value = Clean(note, MaxNoteLength, nameof(note));
            changed |= value != Note;
            Note = value;
        }
        return changed;

        static string? Clean(string? text, int max, string parameter)
        {
            var trimmed = text?.Trim();
            if (string.IsNullOrEmpty(trimmed))
                return null;
            if (trimmed.Length > max)
                throw new ArgumentException($"At most {max} characters.", parameter);
            return trimmed;
        }
    }

    // =========================================================================
    // State transitions
    // =========================================================================

    /// <summary>The cloudrunner accepted the run. False, changing nothing, unless it is Queued and not marked yet.</summary>
    public bool MarkSubmitted()
    {
        if (Status != RunStatus.Queued || SubmittedAtUtc is not null)
            return false;
        SubmittedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>Queued→Running. False, changing nothing, unless the run is Queued.</summary>
    public bool MarkRunning(DateTime? startedAtUtc = null)
    {
        if (Status != RunStatus.Queued)
            return false;
        Status = RunStatus.Running;
        SubmittedAtUtc ??= DateTime.UtcNow;
        StartedAtUtc = startedAtUtc ?? DateTime.UtcNow;
        return true;
    }

    /// <summary>
    /// Ends the run as the cloudrunner reported it (<paramref name="report"/>'s status is terminal). False, changing
    /// nothing, once the run has ended: a late or repeated report can't change an ended run.
    /// </summary>
    public bool End(RunEndReport report)
    {
        if (Status.IsTerminal() || !report.Status.IsTerminal())
            return false;

        Status = report.Status;
        CompletedAtUtc = DateTime.UtcNow;
        if (report.StepsCompleted is { } steps)
            StepsCompleted = Math.Max(0, steps);
        if (report.StartedAtUtc is { } started)
            StartedAtUtc = started;
        if (report.DurationSeconds is { } duration)
            DurationSeconds = Math.Max(0, duration);
        OutputUri = report.Status.HasRecording() ? report.OutputUri : null;
        SummaryJson = report.SummaryJson;
        ErrorJson = report.ErrorJson;
        return true;
    }

    /// <summary>Ends the run as cancelled. False once it has ended.</summary>
    public bool MarkCanceled()
    {
        if (Status.IsTerminal())
            return false;
        Status = RunStatus.Canceled;
        CompletedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>Ends the run with an infrastructure error (<c>{"message": ...}</c>). False once it has ended.</summary>
    public bool MarkError(string errorJson)
    {
        if (Status.IsTerminal())
            return false;
        Status = RunStatus.Error;
        ErrorJson = errorJson;
        CompletedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>Records what the ended run left in storage. False when that is known already.</summary>
    public bool RecordSize(long bytes)
    {
        if (RecordingBytes == bytes)
            return false;
        RecordingBytes = bytes;
        return true;
    }

    /// <summary>
    /// Fills in what the recording's <c>run.json</c> says about an ended run: the runtime version, the parameter values
    /// (<paramref name="paramsJson"/>: the caller's with the defaults of the rest), and the steps, dt and frame spacing
    /// the simulation's settings chose when the caller left them out. False when nothing changed.
    /// </summary>
    public bool RecordManifest(string? runtimeVersion, string paramsJson, int? steps, double? dt, int? recordEvery)
    {
        var changed = false;
        if (ParamsJson != paramsJson)
        {
            ParamsJson = paramsJson;
            changed = true;
        }
        if (runtimeVersion is not null && RuntimeVersion != runtimeVersion)
        {
            RuntimeVersion = runtimeVersion;
            changed = true;
        }
        if (Steps is null && steps is not null)
        {
            Steps = steps;
            changed = true;
        }
        if (Dt is null && dt is not null)
        {
            Dt = dt;
            changed = true;
        }
        if (RecordEvery is null && recordEvery is not null)
        {
            RecordEvery = recordEvery;
            changed = true;
        }
        return changed;
    }

    // =========================================================================
    // Usage
    // =========================================================================

    /// <summary>Records the usage held for this run when it is created (before its first save).</summary>
    public void HoldUsage(string reservationId)
    {
        UsageReservationId = reservationId;
        UsageReservationRenewedAtUtc = DateTime.UtcNow;
    }

    /// <summary>Records that the reservation was extended. False, changing nothing, once the run has ended.</summary>
    public bool MarkReservationExtended()
    {
        if (Status.IsTerminal() || UsageReservationId is null)
            return false;
        UsageReservationRenewedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>Records that the reservation can't be kept longer, so Accounts isn't asked again. False once the run ended.</summary>
    public bool MarkReservationExtendRefused()
    {
        if (Status.IsTerminal() || UsageReservationId is null || UsageReservationExtendRefusedAtUtc is not null)
            return false;
        UsageReservationExtendRefusedAtUtc = DateTime.UtcNow;
        return true;
    }

    /// <summary>
    /// Fixes the usage to settle once the run has ended (before the save that ends it): the quantity, and the CPU and
    /// seconds it was computed from. Only the first call counts.
    /// </summary>
    public void FixUsage(long quantity, int? cpuMillicores = null, int? seconds = null)
    {
        if (!Status.IsTerminal() || UsageQuantity is not null)
            return;
        UsageQuantity = Math.Max(0, quantity);
        UsageCpuMillicores = UsageQuantity > 0 ? cpuMillicores : null;
        UsageSeconds = UsageQuantity > 0 ? seconds : null;
    }

    /// <summary>Marks the usage settled. False, changing nothing, unless the run ended and was not settled yet.</summary>
    public bool MarkUsageSettled()
    {
        if (!NeedsUsageSettlement)
            return false;
        UsageSettledAtUtc = DateTime.UtcNow;
        return true;
    }
}

/// <summary>
/// A terminal status from the cloudrunner (a callback, or <c>GET /run/{id}</c>), with what it reported.
/// </summary>
/// <param name="DurationSeconds">How long the run ran by the cloudrunner's clock (from the run container's start).</param>
/// <param name="SummaryJson">A JSON object, already size-checked.</param>
/// <param name="ErrorJson">A JSON object, already size-checked.</param>
public sealed record RunEndReport(
    RunStatus Status,
    int? StepsCompleted = null,
    DateTime? StartedAtUtc = null,
    double? DurationSeconds = null,
    string? OutputUri = null,
    string? SummaryJson = null,
    string? ErrorJson = null);

/// <summary>What an uploaded browser run's <c>run.json</c> says, already checked.</summary>
public sealed record RunUploadReport(
    RunStatus Status,
    int StepsCompleted,
    int? Steps,
    double? Dt,
    int? RecordEvery,
    DateTime? StartedAtUtc,
    double? DurationSeconds,
    string? SummaryJson,
    string? ErrorJson,
    string? RuntimeVersion,
    string? ChangesJson = null);
