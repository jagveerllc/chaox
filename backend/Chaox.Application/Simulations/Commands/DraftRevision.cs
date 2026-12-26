using Chaox.Application.Common;
using Chaox.Application.Runs;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Optimistic checks on the draft the author actually saw. The opaque token covers both code and identity:
/// a publication that creates an identical new draft must also invalidate it. Schema refreshes do not.
/// Publication can additionally guard the complete file manifest shown in its preview.
/// </summary>
public static class DraftRevision
{
    public static string Of(SimulationVersion draft) => RunCode.Sha256($"{draft.Id:D}\n{draft.SourceCode}");

    /// <summary>Fingerprint for reviewed compute. Includes file names and hashes without exposing either.</summary>
    public static string InputsOf(SimulationVersion version) => RunCode.Sha256(System.Text.Json.JsonSerializer.Serialize(new
    {
        Revision = Of(version), version.IsLocked, version.ParamsSchemaJson,
        Files = FilesOf(version).OrderBy(pair => pair.Key, StringComparer.Ordinal)
    }));

    public static Dictionary<string, string> FilesOf(SimulationVersion draft) =>
        draft.DataFiles.ToDictionary(f => f.Name, f => f.Sha256, StringComparer.Ordinal);

    public static bool MatchesFiles(SimulationVersion draft, IReadOnlyDictionary<string, string> files) =>
        files.Count == draft.DataFiles.Count &&
        draft.DataFiles.All(f => files.TryGetValue(f.Name, out var sha) && sha == f.Sha256);

    /// <summary>Call only on a fresh read inside the simulation data lock.</summary>
    public static void Require(SimulationVersion draft, string? revision, IReadOnlyDictionary<string, string>? files = null)
    {
        if (revision is not null && !string.Equals(revision, Of(draft), StringComparison.Ordinal))
            throw new DraftConflictException();
        if (files is not null && !MatchesFiles(draft, files))
            throw new DraftConflictException();
    }
}

public sealed class DraftConflictException() : ProblemException(
    "draft-conflict", 409, "Draft changed",
    "The draft changed while you were editing. Keep a copy of your edits and review the latest version before trying again.");
