using Chaox.Application.Storage;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;

namespace Chaox.Api.Endpoints;

/// <summary>Streams an object without buffering it.</summary>
internal static class StorageDownload
{
    /// <summary>
    /// Sends the object. A missing one is 404, unless <paramref name="listedSize"/> says that it must exist, with that size.
    /// </summary>
    /// <param name="count">Counts the bytes that are about to be sent (<see cref="FileDownloads"/>), or refuses them.</param>
    public static async Task<IResult> SendAsync(
        HttpContext http, IObjectStorage storage, string uri, string contentType, Func<long, Task> count, long? listedSize = null)
    {
        var response = http.Response;
        var aborted = http.RequestAborted;
        try
        {
            if (await storage.GetInfoAsync(uri, aborted) is { } info)
            {
                if (listedSize is { } size && info.Length != size)
                    throw new InvalidDataException($"The object has {info.Length} bytes and is listed with {size}.");
                await count(info.Length);
                response.ContentLength = info.Length;
                response.ContentType = contentType;
                // The object can still go between the two calls.
                if (await storage.DownloadToAsync(uri, response.Body, aborted))
                    return Results.Empty;
            }
        }
        catch (Exception ex) when (ex is not DownloadLimitException && !aborted.IsCancellationRequested)
        {
            return Failed(new FileUnavailableException(ex));
        }
        return Failed(listedSize is null ? new RuleException(404) : new FileUnavailableException());

        IResult Failed(Exception problem)
        {
            if (!response.HasStarted)
                throw problem;
            // Part of the file is on its way: only a broken connection says that the rest is missing.
            Log(http).LogError(problem, "Stopped sending {Uri}", uri);
            http.Abort();
            return Results.Empty;
        }
    }

    private static ILogger Log(HttpContext http) =>
        http.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(StorageDownload));
}
