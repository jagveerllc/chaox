using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Sweeps;

public sealed class SweepInputsUnavailableException() : ProblemException(
    "sweep-inputs-unverified", 409, "Inputs unavailable",
    "The original source or data manifest cannot be verified. Review the current inputs and start a new sweep.");

/// <summary>
/// An editor's explicit download of a sweep's original code, resolved spec and data files. Never a public or signed
/// results link. The returned stream owns a private temporary file and must be disposed by the caller.
/// </summary>
public sealed record ExportSweepInputsQuery(Guid UserId, Guid SweepId) : IRequest<Stream>;

public sealed class ExportSweepInputsQueryHandler(
    ISweepRepository sweeps,
    ISimulationRepository simulations,
    IAccessControlService access,
    IObjectStorage storage,
    DataFileObjects objects,
    ILogger<ExportSweepInputsQueryHandler> logger
) : IRequestHandler<ExportSweepInputsQuery, Stream>
{
    public async Task<Stream> Handle(ExportSweepInputsQuery request, CancellationToken cancellationToken)
    {
        var (sweep, _) = await SweepAccess.RequireEditableAsync(
            sweeps, simulations, access, request.UserId, request.SweepId, cancellationToken);
        if (!sweep.HasPinnedInputs() || RunCode.Sha256(sweep.Source) != sweep.CodeSha256)
            throw new SweepInputsUnavailableException();
        if (sweep.DataFiles.Count != 0)
            objects.RequireEnabled();

        // Finish verification before writing even the first response byte. Files can be much larger than memory.
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.ReadWrite,
            Share = FileShare.None,
            Options = FileOptions.DeleteOnClose | FileOptions.Asynchronous
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        FileStream? output = null;
        try
        {
            output = new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()), options);
            using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
            {
                var files = sweep.DataFiles.OrderBy(f => f.Name, StringComparer.Ordinal).ToList();
                await TextAsync(archive, "sim.py", sweep.Source, cancellationToken);
                await TextAsync(archive, "spec.json", sweep.SpecJson, cancellationToken);
                await TextAsync(archive, "manifest.json", JsonSerializer.Serialize(new
                {
                    format = 1,
                    sweepId = sweep.Id,
                    codeSha256 = sweep.CodeSha256,
                    specSha256 = RunCode.Sha256(sweep.SpecJson),
                    files = files.Select(f => new { name = f.Name, size = f.Size, sha256 = f.Sha256 })
                }), cancellationToken);
                foreach (var file in files)
                {
                    if (!SimulationDataFile.IsValidName(file.Name) || !SimulationDataFile.IsSha256(file.Sha256))
                        throw new InvalidDataException("Invalid file metadata.");
                    var uri = objects.Uri(sweep.SimulationId!.Value, file.Sha256);
                    if ((await storage.GetInfoAsync(uri, cancellationToken))?.Length != file.Size)
                        throw new InvalidDataException("Missing or incorrect file length.");

                    await using var entry = archive.CreateEntry($"data/{file.Name}", CompressionLevel.NoCompression).Open();
                    using var sha = SHA256.Create();
                    await using var checkedStream = new CryptoStream(entry, sha, CryptoStreamMode.Write, leaveOpen: true);
                    if (!await storage.DownloadToAsync(uri, checkedStream, cancellationToken))
                        throw new InvalidDataException("Missing object.");
                    await checkedStream.FlushFinalBlockAsync(cancellationToken);
                    if (Convert.ToHexStringLower(sha.Hash!) != file.Sha256)
                        throw new InvalidDataException("Incorrect file digest.");
                }
            }
            output.Position = 0;
            return output;
        }
        catch (Exception ex)
        {
            if (output is not null)
                await output.DisposeAsync();
            if (ex is OperationCanceledException)
                throw;
            logger.LogError(ex, "Could not verify and export inputs of sweep {SweepId}", sweep.Id);
            throw new DataFilesUnavailableException("The complete original inputs could not be read and verified. Try again later.", ex);
        }
    }

    private static async Task TextAsync(ZipArchive archive, string name, string text, CancellationToken cancellationToken)
    {
        await using var entry = archive.CreateEntry(name).Open();
        await entry.WriteAsync(Encoding.UTF8.GetBytes(text), cancellationToken);
    }
}
