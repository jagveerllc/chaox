using System.Text;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Simulations;
using Chaox.Application.Storage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs.Commands;

/// <summary>One file of an uploaded recording: its C4 path and a way to read it (once).</summary>
public sealed record UploadedRunFile(string Path, long Length, Func<Stream> OpenRead);

/// <summary>
/// Saves a run that ran in the browser (a member who can edit the simulation's workspace): its C4 recording is checked,
/// stored under <c>runs/{id}/</c> and recorded as a <c>browser</c> run, so a share link replays it without running it
/// again. Not metered.
/// </summary>
/// <remarks>
/// The recording is the user's own data, so it is checked as far as the API relies on it: only C4 paths, within
/// <c>Runs:Upload:MaxMegabytes</c> together; a <c>chaox-run/1</c> <c>run.json</c> that ended with a recording
/// (<c>completed</c>, <c>time_limit</c> or <c>failed</c>), whose <c>code_sha256</c> is the uploaded <c>sim.py</c>'s and whose
/// seed and parameters are valid; every file it lists uploaded and every uploaded file listed; frame chunks that are
/// gzip data. Frame contents and metric rows are not parsed.
/// </remarks>
public sealed record UploadRunCommand(Guid UserId, Guid SimulationId, IReadOnlyList<UploadedRunFile> Files) : IRequest<Run>;

/// <summary>
/// Whether the caller may save a run of the simulation (what <see cref="UploadRunCommand"/> checks first), asked before
/// the upload's body is read: storage must be configured, and the caller a member who can edit the simulation's
/// workspace (404 to others, 403 to a Viewer) with room for the <paramref name="Length"/> bytes it announced (402).
/// </summary>
public sealed record AuthorizeRunUploadCommand(Guid UserId, Guid SimulationId, long? Length) : IRequest;

public sealed class AuthorizeRunUploadCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    WorkspaceStorage room,
    IOptions<StorageOptions> storageOptions
) : IRequestHandler<AuthorizeRunUploadCommand>
{
    public async Task Handle(AuthorizeRunUploadCommand request, CancellationToken cancellationToken)
    {
        var membership = await UploadRunCommandHandler.AuthorizeAsync(
            simulations, access, storageOptions.Value, request.UserId, request.SimulationId, cancellationToken);
        await room.RequireRoomAsync(membership.Workspace, request.Length ?? 1, cancellationToken);
    }
}

public sealed class UploadRunCommandHandler(
    ISimulationRepository simulations,
    IRunRepository runs,
    IAccessControlService access,
    IObjectStorage storage,
    RunDeletion deletion,
    WorkspaceStorage room,
    IOptions<StorageOptions> storageOptions,
    IOptions<RunsOptions> runsOptions,
    TimeProvider time,
    ILogger<UploadRunCommandHandler> logger
) : IRequestHandler<UploadRunCommand, Run>
{
    /// <summary>Small files stored at once: the recording reaches storage quickly without a connection per chunk.</summary>
    public const int StoreParallelism = 4;

    /// <summary>
    /// Files up to this size are copied into memory to be stored in parallel (frame chunks are at most ~8 MB, so a
    /// request holds at most <see cref="StoreParallelism"/> × 8 MiB); larger ones are streamed from the form one at a
    /// time.
    /// </summary>
    public const long InMemoryMaxBytes = 8L * 1024 * 1024;

    public static async Task<SimulationMembership> AuthorizeAsync(
        ISimulationRepository simulations,
        IAccessControlService access,
        StorageOptions storage,
        Guid userId,
        Guid simulationId,
        CancellationToken cancellationToken)
    {
        if (!storage.IsConfigured)
            throw new RunStorageDisabledException();
        return await ContentAccess.RequireSimulationAsync(
            simulations, access, userId, simulationId, WorkspacePermission.EditContent, cancellationToken);
    }

    public async Task<Run> Handle(UploadRunCommand request, CancellationToken cancellationToken)
    {
        var storageSettings = storageOptions.Value;
        var membership = await AuthorizeAsync(simulations, access, storageSettings, request.UserId, request.SimulationId, cancellationToken);

        CheckFiles(request.Files, runsOptions.Value.Upload.MaxBytes);
        // The preflight may not know Content-Length. Enforce the measured file sizes before storing anything.
        var bytes = request.Files.Sum(f => f.Length);
        await room.RequireRoomAsync(membership.Workspace, bytes, cancellationToken);
        var manifestBytes = await ReadAsync(request.Files.Single(f => f.Path == RunFiles.Manifest), RunManifest.MaxBytes, cancellationToken);
        var sourceBytes = await ReadAsync(request.Files.Single(f => f.Path == RunFiles.Source), SimulationSourceLimits.MaxSourceBytes, cancellationToken);
        var manifest = RunManifest.Parse(manifestBytes, out var manifestError)
                       ?? throw new InvalidRecordingException(manifestError!);
        var (report, paramsJson, seed) = CheckManifest(manifest, sourceBytes, request.Files);
        await CheckChunksAsync(request.Files, cancellationToken);

        var simulation = membership.Simulation;
        var version = simulation.GetCurrentVersion();
        await simulations.LoadCodeAsync(version, cancellationToken);
        var runId = Guid.NewGuid();
        var outputUri = storageSettings.UriFor(RunFiles.OutputPath(runId));
        try
        {
            await StoreAsync(request.Files, storageSettings, runId, cancellationToken);

            var run = Run.Uploaded(
                membership.Workspace.Id,
                request.UserId,
                simulation.Id,
                manifest.CodeSha256 == RunCode.Sha256(version.SourceCode) ? version.Id : null,
                manifest.CodeSha256!,
                paramsJson,
                seed,
                report,
                outputUri,
                RunRetention.ExpiresAt(membership.Workspace.PlanAt(time), time.GetUtcNow().UtcDateTime),
                runId,
                bytes);
            await runs.AddAsync(run, cancellationToken);
            await runs.SaveChangesAsync(cancellationToken);
            logger.LogInformation("Saved browser run {RunId} of simulation {SimulationId} ({Files} files)", run.Id, simulation.Id, request.Files.Count);
            return run;
        }
        catch (Exception ex)
        {
            // Don't leave a recording without a record (nothing could ever delete it).
            await deletion.DeleteObjectsAsync(runId, CancellationToken.None);
            // Its simulation was deleted meanwhile: no run can be added to it.
            if (ex is ForeignKeyConstraintException)
                throw new RuleException(404, "Simulation not found.");
            throw;
        }
    }

    /// <summary>
    /// Stores the files. The form's file streams may share one buffered request body, so only one is read at a time:
    /// files over <see cref="InMemoryMaxBytes"/> are streamed to storage one after another, then the small ones are
    /// read into memory one at a time and stored <see cref="StoreParallelism"/> at a time.
    /// </summary>
    private async Task StoreAsync(
        IReadOnlyList<UploadedRunFile> files, StorageOptions storageSettings, Guid runId, CancellationToken cancellationToken)
    {
        foreach (var file in files.Where(f => f.Length > InMemoryMaxBytes))
        {
            await using var source = file.OpenRead();
            await storage.UploadAsync(RunFiles.ObjectUri(storageSettings, runId, file.Path), source, RunFiles.ContentType(file.Path), cancellationToken);
        }

        using var reading = new SemaphoreSlim(1, 1);
        var parallel = new ParallelOptions { MaxDegreeOfParallelism = StoreParallelism, CancellationToken = cancellationToken };
        await Parallel.ForEachAsync(files.Where(f => f.Length <= InMemoryMaxBytes), parallel, async (file, token) =>
        {
            using var content = new MemoryStream((int)Math.Clamp(file.Length, 0, int.MaxValue));
            await reading.WaitAsync(token);
            try
            {
                await using var source = file.OpenRead();
                await source.CopyToAsync(content, token);
            }
            finally
            {
                reading.Release();
            }

            content.Position = 0;
            await storage.UploadAsync(RunFiles.ObjectUri(storageSettings, runId, file.Path), content, RunFiles.ContentType(file.Path), token);
        });
    }

    private static void CheckFiles(IReadOnlyList<UploadedRunFile> files, long maxBytes)
    {
        if (files.Count == 0)
            throw new InvalidRecordingException("The upload has no files. Send the recording's files as multipart form fields named by their paths.");
        if (files.Count > RunFiles.MaxChunks + 4)
            throw new InvalidRecordingException("The recording has too many files.");

        var paths = new HashSet<string>(StringComparer.Ordinal);
        long total = 0;
        foreach (var file in files)
        {
            if (!RunFiles.IsAllowed(file.Path))
                throw new InvalidRecordingException(
                    $"'{Shorten(file.Path)}' is not a recording file. Allowed: run.json, sim.py, metrics.csv, logs.jsonl and frames/NNNNNN.cxf.gz.");
            if (!paths.Add(file.Path))
                throw new InvalidRecordingException($"'{file.Path}' was sent twice.");
            total += Math.Max(0, file.Length);
        }
        if (total > maxBytes)
            throw new RecordingTooLargeException($"The recording is {total:N0} bytes; at most {maxBytes:N0} can be saved.", maxBytes);
        if (!paths.Contains(RunFiles.Manifest) || !paths.Contains(RunFiles.Source))
            throw new InvalidRecordingException("A recording needs run.json and sim.py.");
    }

    private static (RunUploadReport Report, string ParamsJson, long Seed) CheckManifest(
        RunManifest manifest, byte[] sourceBytes, IReadOnlyList<UploadedRunFile> files)
    {
        if (manifest.Status is not { } status || !status.HasRecording())
            throw new InvalidRecordingException("run.json's status must be completed, time_limit or failed.");
        if (!IsUtf8(sourceBytes))
            throw new InvalidRecordingException("sim.py must be UTF-8 text.");
        if (manifest.CodeSha256 != RunCode.Sha256(sourceBytes))
            throw new InvalidRecordingException("run.json's code_sha256 doesn't match sim.py.");
        if (manifest.Seed is not { } seed || seed < 0 || seed > uint.MaxValue)
            throw new InvalidRecordingException("run.json's seed must be a whole number from 0 to 2^32-1.");
        var paramsJson = RunJson.NormalizeParams(manifest.Params, out var paramsError)
                         ?? throw new InvalidRecordingException($"run.json: {paramsError}");
        var changesJson = RunJson.NormalizeChanges(manifest.Changes, out var changesError);
        if (changesError is not null)
            throw new InvalidRecordingException($"run.json: {changesError}");

        // Every file the manifest lists was sent, and nothing it doesn't list.
        var listed = new HashSet<string>(manifest.ChunkFiles, StringComparer.Ordinal) { RunFiles.Manifest, RunFiles.Source };
        if (manifest.MetricsFile is { } metrics)
            listed.Add(metrics);
        if (manifest.LogsFile is { } logs)
            listed.Add(logs);
        var sent = files.Select(f => f.Path).ToHashSet(StringComparer.Ordinal);
        if (listed.FirstOrDefault(path => !sent.Contains(path)) is { } missing)
            throw new InvalidRecordingException($"run.json lists '{Shorten(missing)}', which wasn't sent.");
        if (sent.FirstOrDefault(path => !listed.Contains(path)) is { } extra)
            throw new InvalidRecordingException($"'{extra}' was sent but run.json doesn't list it.");

        var report = new RunUploadReport(
            status,
            manifest.StepsCompleted,
            manifest.Steps,
            manifest.Dt,
            manifest.RecordEvery,
            manifest.StartedAtUtc,
            manifest.DurationSeconds,
            RunJson.Summary(manifest.Summary),
            RunJson.Error(manifest.Error),
            manifest.RuntimeVersion,
            changesJson);
        return (report, paramsJson, seed);
    }

    /// <summary>Frame chunks must at least be gzip data (CXF is gzipped; the player decompresses it).</summary>
    private static async Task CheckChunksAsync(IReadOnlyList<UploadedRunFile> files, CancellationToken cancellationToken)
    {
        foreach (var file in files.Where(f => RunFiles.IsFrameChunk(f.Path)))
        {
            await using var stream = file.OpenRead();
            var head = new byte[2];
            var read = await stream.ReadAtLeastAsync(head, 2, throwOnEndOfStream: false, cancellationToken);
            if (read < 2 || head[0] != 0x1f || head[1] != 0x8b)
                throw new InvalidRecordingException($"{file.Path} is not gzip data.");
        }
    }

    private static async Task<byte[]> ReadAsync(UploadedRunFile file, int maxBytes, CancellationToken cancellationToken)
    {
        if (file.Length > maxBytes)
            throw new InvalidRecordingException($"{file.Path} must be at most {maxBytes:N0} bytes.");
        await using var stream = file.OpenRead();
        using var buffer = new MemoryStream();
        await stream.CopyToAsync(buffer, cancellationToken);
        if (buffer.Length > maxBytes)
            throw new InvalidRecordingException($"{file.Path} must be at most {maxBytes:N0} bytes.");
        return buffer.ToArray();
    }

    private static bool IsUtf8(byte[] bytes)
    {
        try
        {
            _ = new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(bytes);
            return true;
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }

    private static string Shorten(string path) => path.Length <= 80 ? path : path[..80] + "…";
}

/// <summary>Uploads need object storage, and none is configured (<c>Storage:Bucket</c> is empty).</summary>
public sealed class RunStorageDisabledException() : ProblemException("feature-disabled", 404,
    "Saving runs is disabled",
    "Runs can't be saved on this server: no object storage is configured. An administrator can set Storage:Bucket.");
