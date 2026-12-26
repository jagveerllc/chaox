using System.Diagnostics.CodeAnalysis;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Storage;

/// <summary>
/// A storage object reference, <c>gs://bucket/key</c> or <c>s3://bucket/key</c>. The key may be empty (the bucket
/// root) or a prefix.
/// </summary>
public sealed record ObjectUri(string Scheme, string Bucket, string Key)
{
    public const string GcsScheme = "gs";
    public const string S3Scheme = "s3";

    public static string SchemeFor(StorageProvider provider) => provider switch
    {
        StorageProvider.Gcs => GcsScheme,
        StorageProvider.S3 => S3Scheme,
        _ => throw new ArgumentOutOfRangeException(nameof(provider), provider, null)
    };

    public static bool TryParse(string? uri, [NotNullWhen(true)] out ObjectUri? result)
    {
        result = null;
        if (string.IsNullOrWhiteSpace(uri))
            return false;

        var separator = uri.IndexOf("://", StringComparison.Ordinal);
        if (separator <= 0)
            return false;

        var scheme = uri[..separator].ToLowerInvariant();
        if (scheme is not (GcsScheme or S3Scheme))
            return false;

        var remainder = uri[(separator + 3)..];
        var slash = remainder.IndexOf('/');
        var bucket = slash < 0 ? remainder : remainder[..slash];
        var key = slash < 0 ? string.Empty : remainder[(slash + 1)..];
        if (bucket.Length == 0)
            return false;

        result = new ObjectUri(scheme, bucket, key);
        return true;
    }

    public static ObjectUri Parse(string uri) =>
        TryParse(uri, out var result)
            ? result
            : throw new ArgumentException($"'{uri}' is not a storage URI (expected gs://bucket/key or s3://bucket/key).", nameof(uri));

    public override string ToString() => $"{Scheme}://{Bucket}/{Key}";
}
