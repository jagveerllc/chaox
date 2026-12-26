using Chaox.Application.Runs.Services;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.DataFiles;

/// <summary>
/// A simulation's data file objects in storage (C16): content-addressed, <c>simulations/{simulationId}/data/{sha256}</c>,
/// one object for every version and name with the same bytes. Their lifetime follows the manifests: an object is deleted
/// once no active run, version or sweep of its simulation lists it, under the simulation's data lock
/// (<see cref="ISimulationRepository.ExecuteDataLockedAsync"/>).
/// </summary>
public sealed class DataFileObjects(
    IObjectStorage storage,
    ISweepRepository sweeps,
    IOptions<StorageOptions> storageOptions,
    IOptions<DataFilesOptions> options,
    ILogger<DataFileObjects> logger)
{
    /// <summary>How much of a file a preview reads.</summary>
    public const int PreviewBytes = 2048;

    /// <summary>How many lines a preview keeps.</summary>
    public const int PreviewLines = 20;

    /// <summary>Data files need object storage.</summary>
    public bool Enabled => storageOptions.Value.IsConfigured;

    public DataFilesOptions Limits => options.Value;

    public void RequireEnabled()
    {
        if (!Enabled)
            throw new DataFilesDisabledException();
    }

    /// <summary>The object key of these bytes in this simulation, as the cloudrunner is given it.</summary>
    public static string Key(Guid simulationId, string sha256) => $"simulations/{simulationId:D}/data/{sha256}";

    /// <summary>Every data object of the simulation is under this prefix.</summary>
    public static string Prefix(Guid simulationId) => $"simulations/{simulationId:D}/data/";

    public string Uri(Guid simulationId, string sha256) => storageOptions.Value.UriFor(Key(simulationId, sha256));

    /// <summary>The C10 <c>data</c> of a run or check of this version: its files by name, with their objects' keys.</summary>
    public static IReadOnlyList<RunDataFile> ForRun(Guid simulationId, SimulationVersion version) =>
        version.DataFiles
            .OrderBy(f => f.Name, StringComparer.Ordinal)
            .Select(f => new RunDataFile(f.Name, f.Size, f.Sha256, Key(simulationId, f.Sha256)))
            .ToList();

    /// <summary>The version's files, by name.</summary>
    public static IReadOnlyList<SimulationDataFile> Sorted(SimulationVersion version) =>
        version.DataFiles.OrderBy(f => f.Name, StringComparer.Ordinal).ToList();

    /// <summary>Stores the bytes of <paramref name="content"/> (a new object; the caller holds the data lock).</summary>
    public async Task UploadAsync(Guid simulationId, string sha256, Stream content, CancellationToken cancellationToken)
    {
        try
        {
            await storage.UploadAsync(Uri(simulationId, sha256), content, "application/octet-stream", cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Could not store a data file of simulation {SimulationId}", simulationId);
            throw new DataFilesUnavailableException("The file couldn't be stored right now. Try again in a moment.", ex);
        }
    }

    /// <summary>Includes immutable sweep references, even after a file was removed from the editable version.</summary>
    public async Task<bool> IsReferencedAsync(Simulation simulation, string sha256, CancellationToken cancellationToken) =>
        simulation.ReferencesDataObject(sha256) || await sweeps.ReferencesDataObjectAsync(simulation.Id, sha256, null, cancellationToken);

    /// <summary>
    /// Release a terminal sweep's last references under the data lock. As with its recordings and results, storage
    /// failure keeps the sweep record for a retry. Deleting an already-absent object is safe.
    /// </summary>
    public Task ReleaseSweepAsync(Simulation simulation, Guid sweepId, IEnumerable<string> hashes, CancellationToken ct) =>
        ReleaseInputsAsync(simulation, sweepId, hashes, ct);

    public async Task ReleaseInputsAsync(Simulation simulation, Guid? sweepId, IEnumerable<string> hashes, CancellationToken ct)
    {
        foreach (var sha256 in hashes)
        {
            if (simulation.ReferencesDataObject(sha256) || await sweeps.ReferencesDataObjectAsync(simulation.Id, sha256, sweepId, ct))
                continue;
            RequireEnabled();
            try
            {
                await storage.DeleteAsync(Uri(simulation.Id, sha256), ct);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Could not release inputs of simulation {SimulationId}. Keeping the record for retry", simulation.Id);
                throw new DataFilesUnavailableException("Input files could not be deleted. Try again later.", ex);
            }
        }
    }

    /// <summary>
    /// Deletes the object of <paramref name="sha256"/> when no version or sweep of <paramref name="simulation"/> lists it any more.
    /// The caller holds the data lock and has saved the change that dropped it. A failure is logged and leaves the object
    /// behind (deleted with the simulation at the latest); the change itself stands.
    /// </summary>
    public async Task DeleteIfUnreferencedAsync(Simulation simulation, string sha256, CancellationToken cancellationToken)
    {
        if (!await IsReferencedAsync(simulation, sha256, cancellationToken))
            await DeleteObjectAsync(simulation.Id, sha256);
    }

    /// <summary>Deletes one object that nothing lists (best effort, as <see cref="DeleteIfUnreferencedAsync"/>).</summary>
    public async Task DeleteObjectAsync(Guid simulationId, string sha256)
    {
        if (!Enabled)
            return;
        try
        {
            await storage.DeleteAsync(Uri(simulationId, sha256), CancellationToken.None);
            logger.LogInformation("Deleted unreferenced data object {Sha256} of simulation {SimulationId}", sha256, simulationId);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Could not delete data object {Sha256} of simulation {SimulationId}; it stays until the simulation is deleted",
                sha256, simulationId);
        }
    }

    /// <summary>Deletes every data object of a simulation (it is being deleted).</summary>
    /// <exception cref="DataFilesUnavailableException">Storage couldn't delete them all.</exception>
    public async Task DeleteAllAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        if (!Enabled)
            return;
        try
        {
            var deleted = await storage.DeletePrefixAsync(storageOptions.Value.UriFor(Prefix(simulationId)), cancellationToken);
            if (deleted > 0)
                logger.LogInformation("Deleted {Count} data objects of simulation {SimulationId}", deleted, simulationId);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Could not delete the data objects of simulation {SimulationId}", simulationId);
            throw new DataFilesUnavailableException(
                "The simulation's data files couldn't be deleted from storage right now, so the simulation was kept. Try again in a moment.", ex);
        }
    }

    /// <summary>Deletes every data object of a simulation that was never saved (best effort, logged).</summary>
    public async Task DeleteAllQuietlyAsync(Guid simulationId)
    {
        try
        {
            await DeleteAllAsync(simulationId, CancellationToken.None);
        }
        catch (DataFilesUnavailableException)
        {
            // Logged; the objects stay behind under a prefix nothing uses.
        }
    }

    /// <summary>
    /// Copies the objects of <paramref name="files"/> from one simulation to another (a fork), server-side, once per
    /// distinct content.
    /// </summary>
    /// <exception cref="DataFilesUnavailableException">An object is missing or storage failed.</exception>
    private async Task CopyAsync(Guid fromSimulationId, Guid toSimulationId, IEnumerable<SimulationDataFile> files, CancellationToken cancellationToken)
    {
        foreach (var file in files.DistinctBy(f => f.Sha256))
        {
            bool copied;
            try
            {
                copied = await storage.CopyAsync(Uri(fromSimulationId, file.Sha256), Uri(toSimulationId, file.Sha256), cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogError(ex, "Could not copy data file {Name} of simulation {SimulationId}", file.Name, fromSimulationId);
                throw new DataFilesUnavailableException($"The data file '{file.Name}' couldn't be copied right now. Try again in a moment.", ex);
            }
            if (!copied)
            {
                logger.LogError("Data object {Sha256} ({Name}) of simulation {SimulationId} is missing", file.Sha256, file.Name, fromSimulationId);
                throw new DataFilesUnavailableException($"The data file '{file.Name}' couldn't be copied: it is missing from storage.");
            }
        }
    }

    /// <summary>
    /// Saves a copy of a simulation, its files first: once it is saved, its manifest must find them. They go again when
    /// <paramref name="save"/> fails or answers with another simulation, which was there already.
    /// </summary>
    /// <returns>What <paramref name="save"/> answered: the ID of the copy.</returns>
    public async Task<Guid> SaveCopyAsync(
        Guid fromSimulationId, Guid copyId, IReadOnlyCollection<SimulationDataFile> files, Func<Task<Guid>> save, CancellationToken cancellationToken)
    {
        if (files.Count == 0)
            return await save();
        RequireEnabled();
        var saved = Guid.Empty;
        try
        {
            await CopyAsync(fromSimulationId, copyId, files, cancellationToken);
            return saved = await save();
        }
        finally
        {
            if (saved != copyId)
                await DeleteAllQuietlyAsync(copyId);
        }
    }

    /// <summary>The first <paramref name="maxBytes"/> bytes of a file, or null when its object is missing.</summary>
    /// <exception cref="DataFilesUnavailableException">Storage failed.</exception>
    public async Task<byte[]?> HeadAsync(Guid simulationId, SimulationDataFile file, int maxBytes, CancellationToken cancellationToken)
    {
        if (file.Size == 0)
            return [];
        try
        {
            return await storage.DownloadHeadAsync(Uri(simulationId, file.Sha256), (int)Math.Min(maxBytes, file.Size), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Could not read data file {Name} of simulation {SimulationId}", file.Name, simulationId);
            throw new DataFilesUnavailableException("The file couldn't be read right now. Try again in a moment.", ex);
        }
    }

    /// <summary>
    /// The preview of a text file (C16): its first <see cref="PreviewLines"/> lines, line ends kept, within
    /// <see cref="PreviewBytes"/>; null for a binary file, or when it can't be read now (a preview is a convenience).
    /// </summary>
    public async Task<string?> PreviewAsync(Guid simulationId, SimulationDataFile file, CancellationToken cancellationToken)
    {
        byte[]? head;
        try
        {
            head = await HeadAsync(simulationId, file, PreviewBytes, cancellationToken);
        }
        catch (DataFilesUnavailableException)
        {
            return null;
        }
        return head is null ? null : DataText.Preview(head);
    }
}

/// <summary>Reading the start of a data file as text (C16).</summary>
public static class DataText
{
    private static readonly System.Text.UTF8Encoding Strict = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// <summary>
    /// The start of a file as text: valid UTF-8 (a character cut off at the end is dropped) without a NUL byte; else null
    /// (a binary file).
    /// </summary>
    public static string? Text(ReadOnlySpan<byte> head)
    {
        if (head.IndexOf((byte)0) >= 0)
            return null;
        var length = head.Length - IncompleteTail(head);
        try
        {
            return Strict.GetString(head[..length]);
        }
        catch (System.Text.DecoderFallbackException)
        {
            return null;
        }
    }

    /// <summary>The first <see cref="DataFileObjects.PreviewLines"/> lines of a text head (line ends kept), or null.</summary>
    public static string? Preview(ReadOnlySpan<byte> head)
    {
        var text = Text(head.Length > DataFileObjects.PreviewBytes ? head[..DataFileObjects.PreviewBytes] : head);
        if (text is null)
            return null;
        var end = 0;
        for (var line = 0; line < DataFileObjects.PreviewLines && end < text.Length; line++)
        {
            var next = text.IndexOf('\n', end);
            end = next < 0 ? text.Length : next + 1;
        }
        return text[..end];
    }

    /// <summary>The bytes at the end that start a UTF-8 sequence the head cut off (0 to 3).</summary>
    private static int IncompleteTail(ReadOnlySpan<byte> bytes)
    {
        for (var back = 1; back <= Math.Min(3, bytes.Length); back++)
        {
            var b = bytes[^back];
            if ((b & 0xC0) == 0x80)
                continue; // a continuation byte: look further back for its lead
            var needed = (b & 0xE0) == 0xC0 ? 2 : (b & 0xF0) == 0xE0 ? 3 : (b & 0xF8) == 0xF0 ? 4 : 1;
            return needed > back ? back : 0;
        }
        return 0;
    }
}
