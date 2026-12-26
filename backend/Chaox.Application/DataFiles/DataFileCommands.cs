using System.Security.Cryptography;
using Chaox.Application.Authorization;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.DataFiles;

/// <summary>
/// Creates or replaces a data file of the simulation's editable version (C16) from <paramref name="Body"/>, which holds
/// exactly <paramref name="ContentLength"/> bytes. Who may write is decided before the body is read (Editors; non-members
/// 404, Viewers 403), and so is a size over <c>Data:MaxFileBytes</c> (413) or a file that can't fit the version's
/// limits or its workspace's storage (402). The body is then spooled to a temporary file while it is hashed, never past the cap, and stored under
/// the simulation's data lock, where the limits are checked again against the version as it is then.
/// </summary>
public sealed record PutDataFileCommand(
    Guid UserId,
    Guid SimulationId,
    string Name,
    long? ContentLength,
    Stream Body
) : IRequest<DataFileWrite>;

/// <summary>Deletes a data file of the simulation's editable version (C16); its object goes once no version lists it.</summary>
public sealed record DeleteDataFileCommand(Guid UserId, Guid SimulationId, string Name) : IRequest<DataFileWrite>;

/// <summary>What a write left: the version (its files as saved), and the file written (null for a delete).</summary>
public sealed record DataFileWrite(Guid SimulationId, SimulationVersion Version, SimulationDataFile? File);

public sealed class PutDataFileCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    DataFileObjects objects,
    WorkspaceStorage room,
    TimeProvider time,
    ILogger<PutDataFileCommandHandler> logger
) : IRequestHandler<PutDataFileCommand, DataFileWrite>
{
    public async Task<DataFileWrite> Handle(PutDataFileCommand request, CancellationToken cancellationToken)
    {
        var membership = await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        var simulation = membership.Simulation;
        objects.RequireEnabled();
        var limits = objects.Limits;
        if (request.ContentLength is not { } length)
            throw new DataUploadLengthRequiredException();
        if (length > limits.MaxFileBytes)
            throw new DataFileTooLargeException(limits.MaxFileBytes);
        // Before the body is read: a file that can't fit as things stand isn't worth receiving.
        DataFileLimits.Require(simulation.GetCurrentVersion(), request.Name, length, limits);
        await room.RequireRoomAsync(membership.Workspace, length, cancellationToken);

        await using var spooled = await DataUpload.SpoolAsync(request.Body, length, limits.MaxFileBytes, cancellationToken);
        return await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            var version = fresh.GetCurrentVersion();
            DataFileLimits.Require(version, request.Name, spooled.Size, limits);

            // A sweep-only reference may be awaiting a deletion retry after partial cleanup. Restore its bytes
            // if uploaded again. Never remove a sweep's bytes on a failed save of a new version.
            var stored = !fresh.ReferencesDataObject(spooled.Sha256);
            var newObject = stored && !await objects.IsReferencedAsync(fresh, spooled.Sha256, cancellationToken);
            if (stored)
            {
                spooled.Content.Position = 0;
                await objects.UploadAsync(fresh.Id, spooled.Sha256, spooled.Content, cancellationToken);
            }
            var replaced = version.PutDataFile(request.Name, spooled.Size, spooled.Sha256, time.GetUtcNow().UtcDateTime);
            try
            {
                await simulations.SaveChangesAsync(CancellationToken.None);
            }
            catch
            {
                // The object was stored because no version or sweep listed these bytes, and the save didn't change that.
                if (newObject)
                    await objects.DeleteObjectAsync(fresh.Id, spooled.Sha256);
                throw;
            }
            if (replaced is not null && replaced != spooled.Sha256)
                await objects.DeleteIfUnreferencedAsync(fresh, replaced, CancellationToken.None);

            logger.LogInformation("Data file {Name} ({Size} bytes) of simulation {SimulationId} version {Version} {Action}",
                request.Name, spooled.Size, fresh.Id, version.VersionNumber, replaced is null ? "added" : "replaced");
            return new DataFileWrite(fresh.Id, version, version.DataFile(request.Name));
        }, cancellationToken);
    }
}

public sealed class DeleteDataFileCommandHandler(
    ISimulationRepository simulations,
    IAccessControlService access,
    DataFileObjects objects,
    TimeProvider time,
    ILogger<DeleteDataFileCommandHandler> logger
) : IRequestHandler<DeleteDataFileCommand, DataFileWrite>
{
    public async Task<DataFileWrite> Handle(DeleteDataFileCommand request, CancellationToken cancellationToken)
    {
        await ContentAccess.RequireSimulationAsync(
            simulations, access, request.UserId, request.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        objects.RequireEnabled();
        return await simulations.ExecuteDataLockedAsync(request.SimulationId, async fresh =>
        {
            var version = fresh.GetCurrentVersion();
            var removed = version.RemoveDataFile(request.Name, time.GetUtcNow().UtcDateTime)
                          ?? throw new RuleException(404, $"The current version has no data file '{request.Name}'.");
            await simulations.SaveChangesAsync(CancellationToken.None);
            await objects.DeleteIfUnreferencedAsync(fresh, removed.Sha256, CancellationToken.None);
            logger.LogInformation("Data file {Name} of simulation {SimulationId} version {Version} deleted",
                request.Name, fresh.Id, version.VersionNumber);
            return new DataFileWrite(fresh.Id, version, null);
        }, cancellationToken);
    }
}

/// <summary>A version's limits on its data files (<c>Data:MaxFiles</c>, <c>Data:MaxTotalBytes</c>).</summary>
public static class DataFileLimits
{
    /// <summary>Refuses (409 <c>limit-reached</c>) a file of <paramref name="size"/> bytes put as <paramref name="name"/>.</summary>
    public static void Require(SimulationVersion version, string name, long size, DataFilesOptions limits)
    {
        var existing = version.DataFile(name);
        if (existing is null && version.DataFiles.Count >= limits.MaxFiles)
            throw new DataFilesLimitException("max_data_files", limits.MaxFiles,
                $"A version may have at most {limits.MaxFiles} data files; delete one first.");
        var total = version.DataBytes - (existing?.Size ?? 0) + size;
        if (total > limits.MaxTotalBytes)
            throw new DataFilesLimitException("max_data_bytes", limits.MaxTotalBytes,
                $"A version's data files may have at most {limits.MaxTotalBytes:N0} bytes together; this file would make {total:N0}.");
    }
}

/// <summary>An upload's bytes in a temporary file (deleted when disposed), with their sha256.</summary>
public sealed class SpooledUpload(FileStream content, long size, string sha256) : IAsyncDisposable
{
    public FileStream Content { get; } = content;
    public long Size { get; } = size;
    public string Sha256 { get; } = sha256;

    public ValueTask DisposeAsync() => Content.DisposeAsync();
}

public static class DataUpload
{
    /// <summary>
    /// Copies exactly <paramref name="expected"/> bytes of <paramref name="body"/> into a temporary file, hashing them,
    /// and never reads more than <paramref name="maxBytes"/> + 1: a body longer than it said, or over the cap, is refused
    /// as soon as the extra byte arrives (whatever <c>Content-Length</c> claimed), and a shorter one when it ends.
    /// </summary>
    public static async Task<SpooledUpload> SpoolAsync(Stream body, long expected, long maxBytes, CancellationToken cancellationToken)
    {
        var path = Path.Combine(Path.GetTempPath(), "chaox-data-" + Guid.NewGuid().ToString("N"));
        var file = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 64 * 1024,
            FileOptions.DeleteOnClose | FileOptions.Asynchronous);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[64 * 1024];
            long size = 0;
            while (true)
            {
                int read;
                try
                {
                    read = await body.ReadAsync(buffer, cancellationToken);
                }
                catch (Exception ex) when (ex is IOException && !cancellationToken.IsCancellationRequested)
                {
                    throw new InvalidDataUploadException($"The upload ended before its {expected:N0} bytes arrived.");
                }
                if (read == 0)
                    break;
                size += read;
                if (size > maxBytes)
                    throw new DataFileTooLargeException(maxBytes);
                if (size > expected)
                    throw new InvalidDataUploadException($"The body is longer than its Content-Length ({expected:N0} bytes).");
                hash.AppendData(buffer, 0, read);
                await file.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
            }
            if (size != expected)
                throw new InvalidDataUploadException($"The upload has {size:N0} of its {expected:N0} bytes.");
            await file.FlushAsync(cancellationToken);
            file.Position = 0;
            return new SpooledUpload(file, size, Convert.ToHexStringLower(hash.GetHashAndReset()));
        }
        catch
        {
            await file.DisposeAsync();
            throw;
        }
    }
}

public sealed class PutDataFileCommandValidator : AbstractValidator<PutDataFileCommand>
{
    public PutDataFileCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.Name).Must(SimulationDataFile.IsValidName).WithMessage(DataFileNameRule.Message);
        RuleFor(x => x.ContentLength).GreaterThanOrEqualTo(0).When(x => x.ContentLength is not null);
    }
}

public sealed class DeleteDataFileCommandValidator : AbstractValidator<DeleteDataFileCommand>
{
    public DeleteDataFileCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.Name).Must(SimulationDataFile.IsValidName).WithMessage(DataFileNameRule.Message);
    }
}

public static class DataFileNameRule
{
    public const string Message =
        "A data file name is 1 to 100 letters, digits, '.', '_' and '-', starting with a letter or digit and not ending in '.' (no directories).";
}
