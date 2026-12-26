using System.Buffers.Binary;
using Chaox.Application.Common;
using Chaox.Application.Storage;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Simulations.Thumbnails;

/// <summary>
/// The checks a simulation's thumbnail passes before it is stored. It is untrusted user content served from the API's
/// origin, so only a small PNG is taken: the PNG signature, an <c>IHDR</c> chunk first with dimensions within
/// <see cref="MaxWidth"/> x <see cref="MaxHeight"/>, an <c>IEND</c> chunk last, and at most <see cref="MaxBytes"/> bytes.
/// It is then served only as <c>image/png</c>, with <c>nosniff</c> and a sandboxing CSP, so even bytes that pass these
/// checks and are something else as well are never a page or a script.
/// </summary>
public static class ThumbnailPng
{
    /// <summary>The most bytes a thumbnail may have.</summary>
    public const int MaxBytes = 256 * 1024;

    /// <summary>The widest a thumbnail may be, in pixels.</summary>
    public const int MaxWidth = 1280;

    /// <summary>The tallest a thumbnail may be, in pixels.</summary>
    public const int MaxHeight = 800;

    public const string ContentType = "image/png";

    private static ReadOnlySpan<byte> Signature => [0x89, (byte)'P', (byte)'N', (byte)'G', 0x0D, 0x0A, 0x1A, 0x0A];

    /// <summary>The length and type of the first chunk: 13 bytes of <c>IHDR</c>.</summary>
    private static ReadOnlySpan<byte> HeaderChunk => [0, 0, 0, 13, (byte)'I', (byte)'H', (byte)'D', (byte)'R'];

    /// <summary>The whole last chunk: <c>IEND</c>, empty, with its CRC.</summary>
    private static ReadOnlySpan<byte> EndChunk => [0, 0, 0, 0, (byte)'I', (byte)'E', (byte)'N', (byte)'D', 0xAE, 0x42, 0x60, 0x82];

    /// <summary>The signature, the IHDR chunk (8 + 13 + 4 bytes) and the IEND chunk.</summary>
    private const int MinBytes = 8 + 25 + 12;

    /// <summary>Checks <paramref name="png"/>; returns its width and height.</summary>
    /// <exception cref="InvalidThumbnailException">It isn't a PNG, or one too large in pixels.</exception>
    public static (int Width, int Height) Check(ReadOnlySpan<byte> png)
    {
        if (png.Length < MinBytes || !png[..8].SequenceEqual(Signature))
            throw new InvalidThumbnailException("A thumbnail must be a PNG image.");
        if (!png.Slice(8, 8).SequenceEqual(HeaderChunk))
            throw new InvalidThumbnailException("This PNG doesn't start with its header (IHDR).");
        var width = BinaryPrimitives.ReadUInt32BigEndian(png.Slice(16, 4));
        var height = BinaryPrimitives.ReadUInt32BigEndian(png.Slice(20, 4));
        if (width == 0 || height == 0 || width > MaxWidth || height > MaxHeight)
            throw new InvalidThumbnailException(
                $"A thumbnail may be at most {MaxWidth} x {MaxHeight} pixels; this one is {width} x {height}.");
        if (!png[^12..].SequenceEqual(EndChunk))
            throw new InvalidThumbnailException("This PNG is cut off: it doesn't end with IEND.");
        return ((int)width, (int)height);
    }
}

/// <summary>
/// Where a simulation's thumbnail is served: <c>/api/simulations/{id}/thumbnail?v=...</c>, with <c>v</c> naming the
/// thumbnail (the start of its sha256), so the URL changes with it and can be cached. Summaries and agents give this URL.
/// </summary>
public static class ThumbnailUrls
{
    /// <summary>The <c>v</c> that names a thumbnail in its URL: the first 16 hex digits of its sha256.</summary>
    public static string Version(string sha256) => sha256[..16];

    /// <summary>The thumbnail's path below the API's origin.</summary>
    public static string Path(Guid simulationId, string sha256) => $"/api/simulations/{simulationId:D}/thumbnail?v={Version(sha256)}";
}

/// <summary>
/// The thumbnail objects of simulations: <c>simulations/{simulationId}/thumbnail/{sha256}</c>, one per simulation at a
/// time (the one its row names; a replaced one is deleted once the new one is saved).
/// </summary>
public sealed class ThumbnailObjects(
    IObjectStorage storage,
    IOptions<StorageOptions> storageOptions,
    ILogger<ThumbnailObjects> logger)
{
    /// <summary>Thumbnails need object storage.</summary>
    public bool Enabled => storageOptions.Value.IsConfigured;

    public void RequireEnabled()
    {
        if (!Enabled)
            throw new ThumbnailsDisabledException();
    }

    public static string Key(Guid simulationId, string sha256) => $"{Prefix(simulationId)}{sha256}";

    /// <summary>Every thumbnail object of the simulation is under this prefix.</summary>
    public static string Prefix(Guid simulationId) => $"simulations/{simulationId:D}/thumbnail/";

    private string Uri(Guid simulationId, string sha256) => storageOptions.Value.UriFor(Key(simulationId, sha256));

    /// <exception cref="ThumbnailUnavailableException">Storage failed.</exception>
    public async Task UploadAsync(Guid simulationId, string sha256, byte[] png, CancellationToken cancellationToken)
    {
        try
        {
            using var content = new MemoryStream(png, writable: false);
            await storage.UploadAsync(Uri(simulationId, sha256), content, ThumbnailPng.ContentType, cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Could not store the thumbnail of simulation {SimulationId}", simulationId);
            throw new ThumbnailUnavailableException("The thumbnail couldn't be stored right now. Try again in a moment.", ex);
        }
    }

    /// <summary>Whether the thumbnail's object is in storage.</summary>
    /// <exception cref="ThumbnailUnavailableException">Storage failed.</exception>
    public async Task<bool> ExistsAsync(Guid simulationId, string sha256, CancellationToken cancellationToken)
    {
        try
        {
            return await storage.GetInfoAsync(Uri(simulationId, sha256), cancellationToken) is not null;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Could not read the thumbnail of simulation {SimulationId}", simulationId);
            throw new ThumbnailUnavailableException("The thumbnail couldn't be read right now. Try again in a moment.", ex);
        }
    }

    /// <returns>The PNG, or null when its object is missing.</returns>
    /// <exception cref="ThumbnailUnavailableException">Storage failed.</exception>
    public async Task<byte[]?> DownloadAsync(Guid simulationId, string sha256, CancellationToken cancellationToken)
    {
        try
        {
            return await storage.DownloadAsync(Uri(simulationId, sha256), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Could not read the thumbnail of simulation {SimulationId}", simulationId);
            throw new ThumbnailUnavailableException("The thumbnail couldn't be read right now. Try again in a moment.", ex);
        }
    }

    /// <summary>Deletes one thumbnail object that nothing names any more (best effort: logged, and left for the simulation's delete).</summary>
    public async Task DeleteQuietlyAsync(Guid simulationId, string sha256)
    {
        try
        {
            await storage.DeleteAsync(Uri(simulationId, sha256), CancellationToken.None);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Could not delete thumbnail {Sha256} of simulation {SimulationId}; it stays until the simulation is deleted",
                sha256, simulationId);
        }
    }

    /// <summary>Deletes every thumbnail object of a simulation (it is being deleted).</summary>
    /// <exception cref="ThumbnailUnavailableException">Storage couldn't delete them all.</exception>
    public async Task DeleteAllAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        if (!Enabled)
            return;
        try
        {
            await storage.DeletePrefixAsync(storageOptions.Value.UriFor(Prefix(simulationId)), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Could not delete the thumbnail of simulation {SimulationId}", simulationId);
            throw new ThumbnailUnavailableException(
                "The simulation's thumbnail couldn't be deleted from storage right now, so the simulation was kept. Try again in a moment.", ex);
        }
    }
}

/// <summary>400 <c>invalid-thumbnail</c>: the body isn't a PNG the server takes as a thumbnail.</summary>
public sealed class InvalidThumbnailException(string message) : ProblemException("invalid-thumbnail", 400, "Invalid thumbnail", message);

/// <summary>413 <c>too-large</c>: a thumbnail over <see cref="ThumbnailPng.MaxBytes"/>.</summary>
public sealed class ThumbnailTooLargeException() : ProblemException(
    "too-large", 413, "Thumbnail too large",
    $"A thumbnail may be at most {ThumbnailPng.MaxBytes:N0} bytes.");

/// <summary>503: thumbnails need object storage (<c>Storage:Bucket</c>), which this server doesn't have.</summary>
public sealed class ThumbnailsDisabledException() : ProblemException("feature-disabled", 404,
    "Thumbnails are disabled", "This server has no object storage for thumbnails (Storage:Bucket).");

/// <summary>503 <c>thumbnail-unavailable</c>: storage failed while reading, writing or deleting a thumbnail; retry.</summary>
public sealed class ThumbnailUnavailableException(string message, Exception? inner = null)
    : TemporarilyUnavailableException(ProblemCode, "Thumbnail unavailable", message, inner)
{
    public const string ProblemCode = "thumbnail-unavailable";
}
