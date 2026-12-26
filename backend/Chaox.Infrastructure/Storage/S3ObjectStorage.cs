using System.Net;
using System.Text;
using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using Chaox.Application.Storage;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Storage;

/// <summary>
/// Amazon S3 or an S3-compatible store (MinIO, Ceph, R2, ...) at <c>Storage:S3:Endpoint</c>.
/// </summary>
public sealed class S3ObjectStorage : IObjectStorage, IDisposable
{
    private const int DeleteBatchSize = 1000;

    private readonly IAmazonS3 _client;
    private readonly ILogger<S3ObjectStorage> _logger;

    public S3ObjectStorage(IOptions<StorageOptions> options, ILogger<S3ObjectStorage> logger)
    {
        var s3 = options.Value.S3;
        _logger = logger;

        _client = CreateClient(s3, s3.Endpoint);
    }

    public StorageProvider Provider => StorageProvider.S3;

    internal static IAmazonS3 CreateClient(S3StorageOptions s3, string? endpoint)
    {
        var config = new AmazonS3Config
        {
            ForcePathStyle = s3.ForcePathStyle,
            AuthenticationRegion = s3.Region,
            // Only send and check checksums where S3 requires them; many S3-compatible stores reject the
            // flexible-checksum trailers newer SDKs add by default.
            RequestChecksumCalculation = RequestChecksumCalculation.WHEN_REQUIRED,
            ResponseChecksumValidation = ResponseChecksumValidation.WHEN_REQUIRED
        };

        if (string.IsNullOrWhiteSpace(endpoint))
            config.RegionEndpoint = RegionEndpoint.GetBySystemName(s3.Region);
        else
            config.ServiceURL = endpoint;

        return string.IsNullOrWhiteSpace(s3.AccessKey)
            ? new AmazonS3Client(config)
            : new AmazonS3Client(new BasicAWSCredentials(s3.AccessKey, s3.SecretKey), config);
    }

    public async Task UploadAsync(string uri, Stream content, string? contentType = null, CancellationToken cancellationToken = default)
    {
        var target = Parse(uri);
        await _client.PutObjectAsync(new PutObjectRequest
        {
            BucketName = target.Bucket,
            Key = target.Key,
            InputStream = content,
            AutoCloseStream = false,
            ContentType = contentType
        }, cancellationToken);
    }

    public async Task<byte[]?> DownloadAsync(string uri, CancellationToken cancellationToken = default)
    {
        var source = Parse(uri);
        try
        {
            using var response = await _client.GetObjectAsync(source.Bucket, source.Key, cancellationToken);
            using var buffer = new MemoryStream();
            await response.ResponseStream.CopyToAsync(buffer, cancellationToken);
            return buffer.ToArray();
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            _logger.LogWarning("S3 object not found: {Uri}", uri);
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
        try
        {
            var metadata = await _client.GetObjectMetadataAsync(source.Bucket, source.Key, cancellationToken);
            return new StoredObjectInfo(metadata.ContentLength);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    public async Task<bool> DownloadToAsync(string uri, Stream destination, CancellationToken cancellationToken = default)
    {
        var source = Parse(uri);
        GetObjectResponse response;
        try
        {
            response = await _client.GetObjectAsync(source.Bucket, source.Key, cancellationToken);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return false;
        }

        using (response)
            await response.ResponseStream.CopyToAsync(destination, cancellationToken);
        return true;
    }

    public async Task<byte[]?> DownloadHeadAsync(string uri, int maxBytes, CancellationToken cancellationToken = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBytes);
        var source = Parse(uri);
        try
        {
            using var response = await _client.GetObjectAsync(new GetObjectRequest
            {
                BucketName = source.Bucket,
                Key = source.Key,
                ByteRange = new ByteRange(0, maxBytes - 1)
            }, cancellationToken);
            return await ReadAtMostAsync(response.ResponseStream, maxBytes, cancellationToken);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable)
        {
            return []; // an empty object has no first byte
        }
    }

    /// <summary>At most <paramref name="maxBytes"/> of a stream, whatever the store sent (a store that ignores ranges).</summary>
    internal static async Task<byte[]> ReadAtMostAsync(Stream stream, int maxBytes, CancellationToken cancellationToken)
    {
        var buffer = new byte[maxBytes];
        var read = 0;
        int n;
        while (read < maxBytes && (n = await stream.ReadAsync(buffer.AsMemory(read, maxBytes - read), cancellationToken)) > 0)
            read += n;
        return buffer[..read];
    }

    public async Task DeleteAsync(string uri, CancellationToken cancellationToken = default)
    {
        var target = Parse(uri);
        if (string.IsNullOrEmpty(target.Key))
            throw new ArgumentException("The URI must name an object.", nameof(uri));
        // S3 answers 204 for a key that doesn't exist.
        await _client.DeleteObjectAsync(target.Bucket, target.Key, cancellationToken);
    }

    public async Task<bool> CopyAsync(string sourceUri, string destinationUri, CancellationToken cancellationToken = default)
    {
        var source = Parse(sourceUri);
        var destination = Parse(destinationUri);
        try
        {
            await _client.CopyObjectAsync(new CopyObjectRequest
            {
                SourceBucket = source.Bucket,
                SourceKey = source.Key,
                DestinationBucket = destination.Bucket,
                DestinationKey = destination.Key
            }, cancellationToken);
            return true;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            _logger.LogWarning("S3 copy source not found: {Uri}", sourceUri);
            return false;
        }
    }

    public async Task<long> SizeOfPrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        var prefix = Parse(prefixUri);
        var request = new ListObjectsV2Request { BucketName = prefix.Bucket, Prefix = prefix.Key };
        long size = 0;
        ListObjectsV2Response page;
        do
        {
            page = await _client.ListObjectsV2Async(request, cancellationToken);
            size += (page.S3Objects ?? []).Sum(o => o.Size ?? 0);
            request.ContinuationToken = page.NextContinuationToken;
        }
        while (page.IsTruncated == true);
        return size;
    }

    public async Task<int> DeletePrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
    {
        var prefix = Parse(prefixUri);
        if (string.IsNullOrEmpty(prefix.Key))
            throw new ArgumentException("Refusing to delete a whole bucket; the prefix must include a key.", nameof(prefixUri));

        var deleted = 0;
        var failed = 0;
        var request = new ListObjectsV2Request { BucketName = prefix.Bucket, Prefix = prefix.Key };
        ListObjectsV2Response page;
        do
        {
            page = await _client.ListObjectsV2Async(request, cancellationToken);
            var keys = (page.S3Objects ?? []).Select(o => new KeyVersion { Key = o.Key }).ToList();
            foreach (var batch in keys.Chunk(DeleteBatchSize))
            {
                DeleteObjectsResponse result;
                try
                {
                    result = await _client.DeleteObjectsAsync(new DeleteObjectsRequest
                    {
                        BucketName = prefix.Bucket,
                        Objects = batch.ToList(),
                        Quiet = true
                    }, cancellationToken);
                }
                catch (DeleteObjectsException ex)
                {
                    // The SDK's way of saying the request succeeded but some keys weren't deleted.
                    result = ex.Response;
                }

                var errors = result.DeleteErrors ?? [];
                foreach (var error in errors)
                    _logger.LogWarning("Could not delete s3://{Bucket}/{Key}: {Code}", prefix.Bucket, error.Key, error.Code);
                deleted += batch.Length - errors.Count;
                failed += errors.Count;
            }

            request.ContinuationToken = page.NextContinuationToken;
        }
        while (page.IsTruncated == true);

        // A batch delete answers 200 even when some keys failed: report it, so the caller keeps what refers to them and
        // tries again.
        if (failed > 0)
            throw new IOException($"{failed} objects under s3://{prefix.Bucket}/{prefix.Key} could not be deleted ({deleted} were).");
        return deleted;
    }

    private static ObjectUri Parse(string uri)
    {
        var parsed = ObjectUri.Parse(uri);
        if (parsed.Scheme != ObjectUri.S3Scheme)
        {
            throw new ArgumentException(
                $"'{uri}' is not an S3 URI. Storage:Provider is 's3', so only s3:// URIs can be read or written.", nameof(uri));
        }

        return parsed;
    }

    public void Dispose()
    {
        _client.Dispose();
    }
}
