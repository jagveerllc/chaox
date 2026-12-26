using System.Collections.Concurrent;
using System.Net;
using System.Text;
using Chaox.Application.Storage;
using Google;
using Google.Apis.Auth.OAuth2;
using Google.Cloud.Storage.V1;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Storage;

/// <summary>
/// Google Cloud Storage with Application Default Credentials (Workload Identity on GKE,
/// <c>GOOGLE_APPLICATION_CREDENTIALS</c>, or <c>gcloud auth application-default login</c>).
/// Credentials load on first use; a failed load isn't cached, so a metadata server that is briefly unavailable
/// right after a pod starts is retried on the next call.
/// </summary>
public sealed class GcsObjectStorage : IObjectStorage, IDisposable
{
    /// <summary>How many objects are deleted at once: GCS deletes one per call.</summary>
    private const int ParallelDeletes = 16;

    private readonly ILogger<GcsObjectStorage> _logger;
    private readonly SemaphoreSlim _initLock = new(1, 1);
    private volatile StorageClient? _client;

    public GcsObjectStorage(ILogger<GcsObjectStorage> logger)
    {
        _logger = logger;
    }

    public StorageProvider Provider => StorageProvider.Gcs;

    public async Task UploadAsync(string uri, Stream content, string? contentType = null, CancellationToken cancellationToken = default)
    {
        var target = Parse(uri);
        var client = await GetClientAsync(cancellationToken);
        await client.UploadObjectAsync(target.Bucket, target.Key, contentType, content, cancellationToken: cancellationToken);
    }

    public async Task<byte[]?> DownloadAsync(string uri, CancellationToken cancellationToken = default)
    {
        var source = Parse(uri);
        var client = await GetClientAsync(cancellationToken);
        try
        {
            using var buffer = new MemoryStream();
            await client.DownloadObjectAsync(source.Bucket, source.Key, buffer, cancellationToken: cancellationToken);
            return buffer.ToArray();
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            _logger.LogWarning("GCS object not found: {Uri}", uri);
            return null;
        }
    }

    public async Task<string?> DownloadStringAsync(string uri, CancellationToken cancellationToken = default)
    {
        var bytes = await DownloadAsync(uri, cancellationToken);
        return bytes is null ? null : Encoding.UTF8.GetString(bytes);
    }

    public async Task<StoredObjectInfo?> GetInfoAsync(string uri, CancellationToken cancellationToken = default)
    {
        var source = Parse(uri);
        var client = await GetClientAsync(cancellationToken);
        try
        {
            var obj = await client.GetObjectAsync(source.Bucket, source.Key, cancellationToken: cancellationToken);
            return new StoredObjectInfo((long)(obj.Size ?? 0));
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    public async Task<bool> DownloadToAsync(string uri, Stream destination, CancellationToken cancellationToken = default)
    {
        var source = Parse(uri);
        var client = await GetClientAsync(cancellationToken);
        try
        {
            await client.DownloadObjectAsync(source.Bucket, source.Key, destination, cancellationToken: cancellationToken);
            return true;
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            return false;
        }
    }

    public async Task<byte[]?> DownloadHeadAsync(string uri, int maxBytes, CancellationToken cancellationToken = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBytes);
        var source = Parse(uri);
        var client = await GetClientAsync(cancellationToken);
        try
        {
            using var buffer = new MemoryStream();
            await client.DownloadObjectAsync(source.Bucket, source.Key, buffer,
                new DownloadObjectOptions { Range = new System.Net.Http.Headers.RangeHeaderValue(0, maxBytes - 1) }, cancellationToken);
            var bytes = buffer.ToArray();
            return bytes.Length <= maxBytes ? bytes : bytes[..maxBytes];
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.RequestedRangeNotSatisfiable)
        {
            return []; // an empty object has no first byte
        }
    }

    public async Task DeleteAsync(string uri, CancellationToken cancellationToken = default)
    {
        var target = Parse(uri);
        if (string.IsNullOrEmpty(target.Key))
            throw new ArgumentException("The URI must name an object.", nameof(uri));
        var client = await GetClientAsync(cancellationToken);
        try
        {
            await client.DeleteObjectAsync(target.Bucket, target.Key, cancellationToken: cancellationToken);
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            // Already gone.
        }
    }

    public async Task<bool> CopyAsync(string sourceUri, string destinationUri, CancellationToken cancellationToken = default)
    {
        var source = Parse(sourceUri);
        var destination = Parse(destinationUri);
        var client = await GetClientAsync(cancellationToken);
        try
        {
            await client.CopyObjectAsync(source.Bucket, source.Key, destination.Bucket, destination.Key, cancellationToken: cancellationToken);
            return true;
        }
        catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
        {
            _logger.LogWarning("GCS copy source not found: {Uri}", sourceUri);
            return false;
        }
    }

    public async Task<long> SizeOfPrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        var prefix = Parse(prefixUri);
        var client = await GetClientAsync(cancellationToken);
        long size = 0;
        await foreach (var obj in client.ListObjectsAsync(prefix.Bucket, prefix.Key).WithCancellation(cancellationToken))
            size += (long)(obj.Size ?? 0);
        return size;
    }

    public async Task<int> DeletePrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        var prefix = Parse(prefixUri);
        if (string.IsNullOrEmpty(prefix.Key))
            throw new ArgumentException("Refusing to delete a whole bucket; the prefix must include a key.", nameof(prefixUri));

        var client = await GetClientAsync(cancellationToken);
        var deleted = 0;
        var errors = new ConcurrentQueue<GoogleApiException>();
        var parallel = new ParallelOptions { MaxDegreeOfParallelism = ParallelDeletes, CancellationToken = cancellationToken };
        await Parallel.ForEachAsync(client.ListObjectsAsync(prefix.Bucket, prefix.Key), parallel, async (obj, token) =>
        {
            try
            {
                await client.DeleteObjectAsync(prefix.Bucket, obj.Name, cancellationToken: token);
                Interlocked.Increment(ref deleted);
            }
            catch (GoogleApiException ex) when (ex.HttpStatusCode == HttpStatusCode.NotFound)
            {
                // Deleted concurrently.
            }
            catch (GoogleApiException ex)
            {
                _logger.LogWarning("Could not delete gs://{Bucket}/{Key}: {Status}", prefix.Bucket, obj.Name, ex.HttpStatusCode);
                errors.Enqueue(ex);
            }
        });

        // As for S3: report the objects left, so the caller keeps what refers to them and tries again.
        if (errors.TryPeek(out var firstError))
            throw new IOException($"{errors.Count} objects under gs://{prefix.Bucket}/{prefix.Key} could not be deleted ({deleted} were).", firstError);
        return deleted;
    }

    private static ObjectUri Parse(string uri)
    {
        var parsed = ObjectUri.Parse(uri);
        if (parsed.Scheme != ObjectUri.GcsScheme)
        {
            throw new ArgumentException(
                $"'{uri}' is not a GCS URI. Storage:Provider is 'gcs', so only gs:// URIs can be read or written.", nameof(uri));
        }

        return parsed;
    }

    private async Task<StorageClient> GetClientAsync(CancellationToken cancellationToken)
    {
        if (_client is { } ready)
            return ready;


        await _initLock.WaitAsync(cancellationToken);
        try
        {
            if (_client is { } created)
                return created;

            var credential = await GoogleCredential.GetApplicationDefaultAsync(cancellationToken);
            var client = await StorageClient.CreateAsync(credential);
            _logger.LogInformation("GCS storage ready");
            return _client = client;
        }
        finally
        {
            _initLock.Release();
        }
    }

    public void Dispose()
    {
        _client?.Dispose();
        _initLock.Dispose();
    }
}
