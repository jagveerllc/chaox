using System.Globalization;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Api.Security;
using Chaox.Application.DataFiles;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Users;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Endpoints;

/// <summary>
/// A simulation version's data files (C16, docs/CONTRACTS.md "Data files"): listed and downloaded by whoever may read
/// the simulation (anyone for a public one, or a signed link), uploaded and deleted by its Editors in the editable
/// version. Downloads are user data: an attachment of <c>application/octet-stream</c> with a sandboxing CSP, an
/// <c>ETag</c> of the file's sha256 and <c>304</c> on <c>If-None-Match</c>.
/// </summary>
public static class DataFilesEndpoints
{
    public static IEndpointRouteBuilder MapDataFilesEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/simulations/{simulationId:guid}/data").WithTags("Data files").WelcomeVisitors();

        group.MapGet("", ListAsync)
            .AllowKeys(AgentScopes.Read)
            .WithName("ListDataFiles")
            .WithSummary("A version's data files (version=N; default the latest readable version) and the server's limits.")
            .Produces<DataFilesResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        group.MapPut("/{name}", PutAsync)
            .RequireAuthorization()
            .Limit("uploads", perMinute: 60, atOnce: 4)
            .WithName("PutDataFile")
            .WithSummary("Create or replace a data file of the editable version: the raw body (any Content-Type), with Content-Length.")
            .WithDescription("413 too-large over Data:MaxFileBytes; 409 data-files-limit for Data:MaxFiles or Data:MaxTotalBytes; 411 without Content-Length.")
            // Any Content-Type (a browser sends the file's own): the bytes are stored as they are. No Accepts metadata,
            // which would make routing answer 415 to every other type.
            .Produces<DataFileResponse>(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge);

        // Whole files that anyone may fetch: enough for a room full of people behind one address, too few to host files with.
        group.MapGet("/{name}", GetAsync)
            .Limit("downloads", 120)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetDataFile")
            .WithSummary("A data file's bytes (version=N; default the latest readable version). With sha256, exp and sig (a signed link) to anyone holding it.")
            .Produces(StatusCodes.Status200OK, contentType: "application/octet-stream")
            .Produces(StatusCodes.Status304NotModified)
            .Produces(StatusCodes.Status404NotFound);

        group.MapDelete("/{name}", DeleteAsync)
            .RequireAuthorization()
            .WithName("DeleteDataFile")
            .WithSummary("Delete a data file of the editable version.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound);

        return app;
    }

    private static async Task<IResult> ListAsync(
        Guid simulationId,
        [FromQuery] int? version,
        Caller? caller,
        ISender sender,
        DataFileObjects objects,
        CancellationToken cancellationToken)
    {
        var view = await sender.Send(new GetDataFilesQuery(caller?.Id, simulationId, version), cancellationToken);
        return Results.Ok(new DataFilesResponse(
            view.Version.VersionNumber,
            view.Files.Select(DataFileResponse.From).ToList(),
            DataFileLimitsResponse.From(objects.Limits)));
    }

    private static async Task<IResult> PutAsync(
        Guid simulationId,
        string name,
        HttpContext http,
        Caller caller,
        ISender sender,
        IOptions<DataFilesOptions> options,
        CancellationToken cancellationToken)
    {
        // One byte over the file cap reaches the command, which refuses it as too large: Kestrel's own limit would end the
        // read with a less useful error.
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = options.Value.MaxFileBytes + 1;
        var written = await sender.Send(
            new PutDataFileCommand(caller.Id, simulationId, name, http.Request.ContentLength, http.Request.Body), cancellationToken);
        return Results.Ok(DataFileResponse.From(written.File!));
    }

    private static async Task<IResult> DeleteAsync(
        Guid simulationId, string name, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new DeleteDataFileCommand(caller.Id, simulationId, name), cancellationToken);
        return Results.NoContent();
    }

    /// <summary>
    /// Streams one data file from storage. A signed link (<see cref="SignedLinks"/>) names the version and the content, and is
    /// served to whoever holds it, with <c>Access-Control-Allow-Origin: *</c>.
    /// </summary>
    private static async Task<IResult> GetAsync(
        Guid simulationId,
        string name,
        [FromQuery] int? version,
        HttpContext http,
        Caller? caller,
        ISender sender,
        SignedLinks links,
        IObjectStorage storage,
        DataFileObjects objects,
        FileDownloads downloads,
        CancellationToken cancellationToken)
    {
        if (!SimulationDataFile.IsValidName(name))
            return Results.NotFound();
        var signed = links.Accept(http.Request);
        var view = await sender.Send(new GetDataFileQuery(signed ? null : caller?.Id, simulationId, name, version, signed), cancellationToken);
        if (!objects.Enabled)
            return Results.NotFound();
        var file = view.File;
        // A still-valid capability must never serve a replacement in a mutable draft, even with the same name.
        if (signed && file.Sha256 != http.Request.Query["sha256"].ToString())
            return Results.NotFound();

        var headers = http.Response.Headers;
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.ContentDisposition = $"attachment; filename=\"{file.Name}\"";
        headers.ETag = $"\"{file.Sha256}\"";
        // Recheck access before the browser can reuse even a locked file after visibility changes or sign-out.
        headers.CacheControl = "private, no-cache";
        if (signed)
        {
            headers.AccessControlAllowOrigin = "*";
        }
        if (Matches(http.Request.Headers.IfNoneMatch, file.Sha256))
            return Results.StatusCode(StatusCodes.Status304NotModified);

        var uri = objects.Uri(simulationId, file.Sha256);
        return await StorageDownload.SendAsync(http, storage, uri, "application/octet-stream",
            bytes => downloads.CountAsync(view.Simulation.WorkspaceId, signed ? null : caller?.Id, bytes, cancellationToken), file.Size);
    }

    /// <summary>Whether <c>If-None-Match</c> names this file's ETag (or is <c>*</c>); weak tags compare by their value.</summary>
    internal static bool Matches(Microsoft.Extensions.Primitives.StringValues ifNoneMatch, string sha256)
    {
        foreach (var header in ifNoneMatch)
        {
            foreach (var part in (header ?? string.Empty).Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            {
                var tag = part.StartsWith("W/", StringComparison.Ordinal) ? part[2..] : part;
                if (tag == "*" || tag == $"\"{sha256}\"")
                    return true;
            }
        }
        return false;
    }
}

/// <summary>A data file (C16 DataFile), as the routes and version JSON give it.</summary>
public sealed record DataFileResponse(string Name, long Size, string Sha256, DateTime UploadedAtUtc)
{
    public static DataFileResponse From(SimulationDataFile file) =>
        new(file.Name, file.Size, file.Sha256, DateTime.SpecifyKind(file.UploadedAtUtc, DateTimeKind.Utc));

    public static IReadOnlyList<DataFileResponse> Of(SimulationVersion version) =>
        DataFileObjects.Sorted(version).Select(From).ToList();
}

/// <summary>The server's limits on a version's data files (<c>Data:*</c>).</summary>
public sealed record DataFileLimitsResponse(long MaxFileBytes, int MaxFiles, long MaxTotalBytes)
{
    public static DataFileLimitsResponse From(DataFilesOptions options) => new(options.MaxFileBytes, options.MaxFiles, options.MaxTotalBytes);
}

/// <summary><c>GET /api/simulations/{id}/data</c>: the version's number, its files by name, and the limits.</summary>
public sealed record DataFilesResponse(int Version, IReadOnlyList<DataFileResponse> Files, DataFileLimitsResponse Limits);
