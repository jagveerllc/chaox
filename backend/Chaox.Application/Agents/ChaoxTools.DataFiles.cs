using System.Text;
using System.Text.Json.Nodes;
using Chaox.Application.DataFiles;
using Chaox.Domain.Simulations;

namespace Chaox.Application.Agents;

/// <summary>
/// The data file tools (C16): <c>put_data_file</c>, <c>get_data_file</c> and <c>delete_data_file</c>, over the same
/// commands and queries as the routes, so an agent gets exactly a person's access, limits and clean-up. The files of
/// <c>get_simulation</c> come with previews of their text.
/// </summary>
public sealed partial class ChaoxTools
{
    /// <summary>The most one <c>put_data_file</c> carries, decoded: 5 MiB.</summary>
    public const int MaxPutDataBytes = 5 * 1024 * 1024;

    /// <summary>What <c>get_data_file</c> returns by default, and at most.</summary>
    public const int DefaultDataFileBytes = 64 * 1024, MaxDataFileBytes = 256 * 1024;

    private async Task<ToolResult> PutDataFileAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var name = DataFileName(args);
        var text = Str(args, "text");
        var base64 = Str(args, "base64");
        if ((text is null) == (base64 is null))
            throw ToolErrorException.InvalidInput("Give the file's content as text or as base64, exactly one of them.");
        byte[] bytes;
        if (text is not null)
        {
            if (Encoding.UTF8.GetByteCount(text) > MaxPutDataBytes)
                throw new ToolErrorException(ToolErrorCodes.TooLarge, $"text is more than {MaxPutDataBytes} bytes of UTF-8; at most {MaxPutDataBytes}.");
            bytes = Encoding.UTF8.GetBytes(text);
        }
        else
        {
            bytes = DecodeBase64(base64!);
        }

        var simulation = await EditableSimulationAsync(Str(args, "simulation_id")!, caller, cancellationToken);
        using var body = new MemoryStream(bytes, writable: false);
        var written = await sender.Send(new PutDataFileCommand(caller.UserId, simulation.Id, name, bytes.Length, body), cancellationToken);
        var result = new JsonObject
        {
            ["simulation_id"] = simulation.Id.ToString("D"),
            ["version"] = written.Version.VersionNumber,
            ["file"] = DataFileJson(written.File!),
            ["data_files"] = DataFilesJson(written.Version)
        };
        return new ToolResult(result,
            $"Put {name} ({bytes.Length} bytes) into version {written.Version.VersionNumber} of simulation {simulation.Id:D}; the code reads it with cx.data(\"{name}\").");
    }

    private async Task<ToolResult> GetDataFileAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var name = DataFileName(args);
        var simulation = await ReadableSimulationAsync(Str(args, "simulation_id")!, caller, cancellationToken);
        var versions = await ReadableVersionsAsync(simulation, caller, cancellationToken);
        var version = ReadVersion(versions, Int(args, "version"));
        var view = await sender.Send(new GetDataFileQuery(ReaderFor(caller, simulation.WorkspaceId), simulation.Id, name, version.VersionNumber),
            cancellationToken);
        dataObjects.RequireEnabled();
        var file = view.File;
        var maxBytes = Math.Clamp(Int(args, "max_bytes") ?? DefaultDataFileBytes, 1, MaxDataFileBytes);
        var head = await dataObjects.HeadAsync(simulation.Id, file, maxBytes, cancellationToken)
                   ?? throw new ToolErrorException(ToolErrorCodes.Unavailable, $"The file {name} couldn't be read from storage.");

        var result = new JsonObject
        {
            ["name"] = file.Name,
            ["size"] = file.Size,
            ["sha256"] = file.Sha256
        };
        var content = DataText.Text(head);
        if (content is not null)
            result["text"] = content;
        result["truncated"] = file.Size > maxBytes;
        result["download_url"] = signedLinks.Create(
            $"/api/simulations/{simulation.Id:D}/data/{file.Name}?version={view.Version.VersionNumber}&sha256={file.Sha256}");
        // The text read comes in the text content too, as it is, after the summary line.
        var summary = content is null
            ? $"{name}: {file.Size} bytes of binary data (no text); download_url has the whole file for 15 minutes."
            : $"{name}: {file.Size} bytes{(file.Size > maxBytes ? $", the first {maxBytes} in text (truncated)" : string.Empty)}:\n{content}";
        return new ToolResult(result, summary);
    }

    private async Task<ToolResult> DeleteDataFileAsync(JsonObject args, ToolCaller caller, CancellationToken cancellationToken)
    {
        var name = DataFileName(args);
        var simulation = await EditableSimulationAsync(Str(args, "simulation_id")!, caller, cancellationToken);
        var written = await sender.Send(new DeleteDataFileCommand(caller.UserId, simulation.Id, name), cancellationToken);
        var result = new JsonObject
        {
            ["simulation_id"] = simulation.Id.ToString("D"),
            ["version"] = written.Version.VersionNumber,
            ["data_files"] = DataFilesJson(written.Version)
        };
        return new ToolResult(result, $"Deleted {name} from version {written.Version.VersionNumber} of simulation {simulation.Id:D}.");
    }

    /// <summary><c>get_simulation</c>'s <c>data_files</c>: the version's files by name, each text file with its preview.</summary>
    private async Task<JsonArray> DataFilesWithPreviewsAsync(Simulation simulation, SimulationVersion version, CancellationToken cancellationToken)
    {
        var list = new JsonArray();
        foreach (var file in DataFileObjects.Sorted(version))
        {
            var json = DataFileJson(file);
            if (dataObjects.Enabled && await dataObjects.PreviewAsync(simulation.Id, file, cancellationToken) is { } preview)
                json["preview"] = preview;
            list.Add(json);
        }
        return list;
    }

    private static JsonArray DataFilesJson(SimulationVersion version) =>
        new(DataFileObjects.Sorted(version).Select(f => (JsonNode?)DataFileJson(f)).ToArray());

    private static JsonObject DataFileJson(SimulationDataFile file) => new()
    {
        ["name"] = file.Name,
        ["size"] = file.Size,
        ["sha256"] = file.Sha256,
        ["uploaded_at"] = Timestamp(file.UploadedAtUtc)
    };

    /// <summary>The <c>name</c> argument, checked against the C16 rule over the whole text (no trailing line feed).</summary>
    private static string DataFileName(JsonObject args)
    {
        var name = Str(args, "name");
        if (!SimulationDataFile.IsValidName(name))
            throw ToolErrorException.InvalidInput($"name: {DataFileNameRule.Message}");
        return name!;
    }

    /// <summary>Standard, padded base64 (RFC 4648 section 4: no line breaks, no URL alphabet), at most 5 MiB decoded.</summary>
    private static byte[] DecodeBase64(string base64)
    {
        // Every 4 characters make 3 bytes: refuse what is too large before decoding it.
        if (base64.Length / 4 * 3L > MaxPutDataBytes + 2)
            throw new ToolErrorException(ToolErrorCodes.TooLarge, $"base64 decodes to more than {MaxPutDataBytes} bytes; at most {MaxPutDataBytes}.");
        if (base64.Length % 4 != 0 || !IsBase64Alphabet(base64))
            throw ToolErrorException.InvalidInput("base64 isn't standard, padded base64 (A-Z, a-z, 0-9, + and /, = at the end).");
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(base64);
        }
        catch (FormatException)
        {
            throw ToolErrorException.InvalidInput("base64 doesn't decode.");
        }
        if (bytes.Length > MaxPutDataBytes)
            throw new ToolErrorException(ToolErrorCodes.TooLarge, $"base64 decodes to {bytes.Length} bytes; at most {MaxPutDataBytes}.");
        return bytes;
    }

    private static bool IsBase64Alphabet(string text)
    {
        var padding = text.EndsWith("==", StringComparison.Ordinal) ? 2 : text.EndsWith('=') ? 1 : 0;
        for (var i = 0; i < text.Length - padding; i++)
        {
            var c = text[i];
            if (!(c is >= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '+' or '/'))
                return false;
        }
        return true;
    }
}
