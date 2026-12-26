using System.Security.Cryptography;
using Chaox.Application.Authorization;
using Chaox.Application.DataFiles;
using Chaox.Application.Simulations.Commands;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Thumbnails;

/// <summary>
/// Sets a simulation's thumbnail from <paramref name="Body"/>, a PNG of exactly <paramref name="ContentLength"/> bytes
/// that the web app drew from one frame of a run (never rendered on the server). Who may set it is decided before the
/// body is read (Editors; non-members 404, Viewers 403), and so is a size over <see cref="ThumbnailPng.MaxBytes"/>
/// (413). The body is read up to the cap, checked (<see cref="ThumbnailPng.Check"/>), stored as
/// <c>simulations/{id}/thumbnail/{sha256}</c> and named on the simulation under its data lock; the thumbnail it
/// replaces is deleted then.
/// </summary>
/// <param name="ExpectedPublic">The visibility the author saw. Everyone sees the thumbnail of a public simulation, so one
/// that became public meanwhile keeps its own (409).</param>
public sealed record PutThumbnailCommand(
    Guid UserId,
    Guid SimulationId,
    long? ContentLength,
    Stream Body,
    bool? ExpectedPublic = null
) : IRequest<string>;

/// <summary>Leaves a simulation without a thumbnail: its cards show a placeholder.</summary>
public sealed record RemoveThumbnailCommand(Guid UserId, Guid SimulationId) : IRequest;

/// <summary>The thumbnail of a simulation that the caller (null when signed out) may read.</summary>
public sealed record GetThumbnailQuery(Guid? UserId, Guid SimulationId) : IRequest<ThumbnailView>;

/// <param name="Sha256">The thumbnail's sha256 (its ETag).</param>
public sealed record ThumbnailView(Guid SimulationId, string Sha256);

public sealed class PutThumbnailCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    ThumbnailObjects objects,
    TimeProvider time,
    ILogger<PutThumbnailCommandHandler> logger
) : IRequestHandler<PutThumbnailCommand, string>
{
    public async Task<string> Handle(PutThumbnailCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        objects.RequireEnabled();
        if (request.ContentLength is not { } length)
            throw new DataUploadLengthRequiredException();
        if (length > ThumbnailPng.MaxBytes)
            throw new ThumbnailTooLargeException();

        var png = await ReadAsync(request.Body, (int)length, cancellationToken);
        ThumbnailPng.Check(png);
        var sha256 = Convert.ToHexStringLower(SHA256.HashData(png));

        return await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            if (request.ExpectedPublic is { } expected && expected != fresh.IsPublic)
                throw new DraftConflictException();
            // The same thumbnail again changes nothing, unless storage lost its object: then this stores it again.
            if (fresh.ThumbnailSha256 == sha256 && await objects.ExistsAsync(fresh.Id, sha256, cancellationToken))
                return sha256;
            // Re-storing the object the simulation already names (storage lost it) needs no save; the save can then
            // fail only for a new thumbnail, whose object nothing names yet.
            var named = fresh.ThumbnailSha256 == sha256;
            await objects.UploadAsync(fresh.Id, sha256, png, cancellationToken);
            if (named)
            {
                logger.LogInformation("Thumbnail of simulation {SimulationId} stored again ({Size} bytes)", fresh.Id, png.Length);
                return sha256;
            }
            var replaced = fresh.SetThumbnail(sha256, time.GetUtcNow().UtcDateTime);
            try
            {
                await simulations.SaveChangesAsync(CancellationToken.None);
            }
            catch
            {
                // Nothing names the new object.
                await objects.DeleteQuietlyAsync(fresh.Id, sha256);
                throw;
            }
            if (replaced is not null && replaced != sha256)
                await objects.DeleteQuietlyAsync(fresh.Id, replaced);
            logger.LogInformation("Thumbnail of simulation {SimulationId} set ({Size} bytes)", fresh.Id, png.Length);
            return sha256;
        }, cancellationToken);
    }

    /// <summary>
    /// Reads exactly <paramref name="expected"/> bytes, never more than one past the cap: a body longer than it said is
    /// refused as soon as the extra byte arrives, and a shorter one when it ends.
    /// </summary>
    private static async Task<byte[]> ReadAsync(Stream body, int expected, CancellationToken cancellationToken)
    {
        var buffer = new byte[expected + 1];
        var size = 0;
        while (true)
        {
            int read;
            try
            {
                read = await body.ReadAsync(buffer.AsMemory(size), cancellationToken);
            }
            catch (Exception ex) when (ex is IOException && !cancellationToken.IsCancellationRequested)
            {
                throw new InvalidDataUploadException($"The upload ended before its {expected:N0} bytes arrived.");
            }
            if (read == 0)
                break;
            size += read;
            if (size > expected)
                throw size > ThumbnailPng.MaxBytes
                    ? new ThumbnailTooLargeException()
                    : new InvalidDataUploadException($"The body is longer than its Content-Length ({expected:N0} bytes).");
        }
        if (size != expected)
            throw new InvalidDataUploadException($"The upload has {size:N0} of its {expected:N0} bytes.");
        return buffer[..size];
    }
}

public sealed class RemoveThumbnailCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    ThumbnailObjects objects
) : IRequestHandler<RemoveThumbnailCommand>
{
    public async Task Handle(RemoveThumbnailCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            if (fresh.RemoveThumbnail() is not { } removed)
                return false;
            await simulations.SaveChangesAsync(cancellationToken);
            await objects.DeleteQuietlyAsync(fresh.Id, removed);
            return true;
        }, cancellationToken);
    }
}

public sealed class GetThumbnailQueryHandler(
    ISimulationRepository simulations,
    IAccessControlService access
) : IRequestHandler<GetThumbnailQuery, ThumbnailView>
{
    public async Task<ThumbnailView> Handle(GetThumbnailQuery request, CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetWithoutVersionsAsync(request.SimulationId, cancellationToken);
        if (simulation?.ThumbnailSha256 is not { } sha256
            || !(await simulations.IsOpenToAsync(simulation.Id, request.UserId, cancellationToken)
                 || await ContentAccess.IsMemberAsync(access, request.UserId, simulation, cancellationToken)))
            throw new RuleException(404, "This simulation has no thumbnail.");
        return new ThumbnailView(simulation.Id, sha256);
    }
}

public sealed class RemoveThumbnailCommandValidator : AbstractValidator<RemoveThumbnailCommand>
{
    public RemoveThumbnailCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty();
    }
}

public sealed class PutThumbnailCommandValidator : AbstractValidator<PutThumbnailCommand>
{
    public PutThumbnailCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.ContentLength).GreaterThanOrEqualTo(0).When(x => x.ContentLength is not null);
    }
}
