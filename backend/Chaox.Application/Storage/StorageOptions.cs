namespace Chaox.Application.Storage;

public enum StorageProvider
{
    /// <summary>Google Cloud Storage with Application Default Credentials (Workload Identity on GKE).</summary>
    Gcs,

    /// <summary>Amazon S3 or any S3-compatible store (MinIO, Ceph, R2, ...).</summary>
    S3
}

/// <summary>
/// The <c>Storage</c> section: where run recordings (<c>runs/{runId}/...</c>, C4) live. The cloudrunner uses the same
/// bucket with its own <c>STORAGE_*</c> settings. Objects are referenced by URI whose scheme names
/// the provider (<c>gs://bucket/key</c> or <c>s3://bucket/key</c>).
/// </summary>
public sealed class StorageOptions
{
    public const string SectionName = "Storage";

    public StorageProvider Provider { get; set; } = StorageProvider.Gcs;

    /// <summary>The bucket every service reads and writes. Required once a provider is chosen.</summary>
    public string Bucket { get; set; } = string.Empty;

    public S3StorageOptions S3 { get; set; } = new();

    public bool IsConfigured => !string.IsNullOrWhiteSpace(Bucket);

    /// <summary><c>gs</c> or <c>s3</c>.</summary>
    public string Scheme => ObjectUri.SchemeFor(Provider);

    /// <summary>The URI of <paramref name="key"/> in the configured bucket, for example <c>s3://chaox/runs/{id}</c>.</summary>
    public string UriFor(string key) => new ObjectUri(Scheme, Bucket, key.TrimStart('/')).ToString();
}

public sealed class S3StorageOptions
{
    /// <summary>
    /// The S3 API endpoint the backend uses, for example <c>http://minio:9000</c>. Empty means AWS S3 in
    /// <see cref="Region"/>.
    /// </summary>
    public string? Endpoint { get; set; }

    public string Region { get; set; } = "us-east-1";

    /// <summary>Secret. Set together with <see cref="SecretKey"/>; both empty uses the AWS default credential chain.</summary>
    public string? AccessKey { get; set; }

    /// <summary>Secret.</summary>
    public string? SecretKey { get; set; }

    /// <summary>Path-style URLs (<c>http://host/bucket/key</c>), which MinIO and most S3-compatible stores need.</summary>
    public bool ForcePathStyle { get; set; } = true;
}
