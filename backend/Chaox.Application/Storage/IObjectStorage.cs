namespace Chaox.Application.Storage;

/// <summary>
/// Object storage addressed by URI (<see cref="ObjectUri"/>), implemented for the provider chosen by
/// <c>Storage:Provider</c>. URIs with the other provider's scheme are rejected, because this process only has
/// credentials for its own provider.
/// </summary>
public interface IObjectStorage
{
    StorageProvider Provider { get; }

    Task UploadAsync(string uri, Stream content, string? contentType = null, CancellationToken cancellationToken = default);

    /// <returns>The object's bytes, or null when it doesn't exist.</returns>
    Task<byte[]?> DownloadAsync(string uri, CancellationToken cancellationToken = default);

    /// <returns>The object as UTF-8 text, or null when it doesn't exist.</returns>
    Task<string?> DownloadStringAsync(string uri, CancellationToken cancellationToken = default);

    /// <returns>The object's size, or null when it doesn't exist.</returns>
    Task<StoredObjectInfo?> GetInfoAsync(string uri, CancellationToken cancellationToken = default);

    /// <returns>The bytes of every object whose key starts with the URI's key, together.</returns>
    Task<long> SizeOfPrefixAsync(string prefixUri, CancellationToken cancellationToken = default);

    /// <summary>Copies the object's bytes into <paramref name="destination"/> as they arrive (for streaming responses).</summary>
    /// <returns>False when the object doesn't exist (nothing was written).</returns>
    Task<bool> DownloadToAsync(string uri, Stream destination, CancellationToken cancellationToken = default);

    /// <summary>The object's first <paramref name="maxBytes"/> bytes (all of it when it is shorter), for previews.</summary>
    /// <returns>Null when the object doesn't exist.</returns>
    Task<byte[]?> DownloadHeadAsync(string uri, int maxBytes, CancellationToken cancellationToken = default);

    /// <summary>Deletes one object. Deleting one that doesn't exist is not an error.</summary>
    Task DeleteAsync(string uri, CancellationToken cancellationToken = default);

    /// <returns>False when the source doesn't exist.</returns>
    Task<bool> CopyAsync(string sourceUri, string destinationUri, CancellationToken cancellationToken = default);

    /// <summary>
    /// Deletes every object whose key starts with the URI's key. Deleting nothing is not an error; an object that
    /// couldn't be deleted is (it throws, after trying the rest).
    /// </summary>
    /// <returns>The number of objects deleted.</returns>
    Task<int> DeletePrefixAsync(string prefixUri, CancellationToken cancellationToken = default);
}

/// <summary>What <see cref="IObjectStorage.GetInfoAsync"/> knows about an object.</summary>
public sealed record StoredObjectInfo(long Length);
