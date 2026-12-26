using System;
using System.Collections.Generic;
using System.Linq;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Domain.Simulations;

public sealed class SimulationVersion
{
    /// <summary>The most characters of a version's <see cref="Notes"/>.</summary>
    public const int MaxNotesLength = 2000;

    private readonly List<SimulationDataFile> _dataFiles = new();

    public Guid Id { get; private set; }
    public Guid SimulationId { get; private set; }
    public int VersionNumber { get; private set; }

    /// <summary>Its code, once it is read (<see cref="ISimulationRepository.LoadCodeAsync"/>).</summary>
    public VersionCode? Code { get; private set; }

    private VersionCode Loaded => Code ?? throw new InvalidOperationException($"The code of version {Id} wasn't read.");

    /// <summary>The simulation's Python source (<c>sim.py</c>).</summary>
    public string SourceCode
    {
        get => Loaded.Source;
        private set => Loaded.Source = value;
    }

    /// <summary>
    /// The parameters the source declares, as a JSON array of C1 ParamJSON objects (normalized, size-checked). Set by
    /// the client when it saves (from the browser runtime), and overwritten by a server check of this source. Null when
    /// unknown, for example after the source changed without a new schema.
    /// </summary>
    public string? ParamsSchemaJson
    {
        get => Loaded.ParamsSchemaJson;
        private set => Loaded.ParamsSchemaJson = value;
    }

    /// <summary>The <c>chaox</c> runtime version that last read or ran this source (from a save, a check or a run).</summary>
    public string? RuntimeVersion { get; private set; }

    /// <summary>
    /// The supported packages the source imports (<see cref="SimulationPackages"/>), stored as their names separated by
    /// spaces in C7 order, so the gallery can filter by them. Set whenever the source is.
    /// </summary>
    public string Packages { get; private set; } = string.Empty;

    public bool IsLocked { get; private set; }

    /// <summary>Only explicit releases become visible when their simulation is public.</summary>
    public bool IsPublished { get; private set; }

    public void PublishCheckpoint()
    {
        if (!IsLocked || IsPublished)
            throw new InvalidOperationException("Only an unpublished checkpoint can be released.");
        IsPublished = true;
    }

    /// <summary>Takes a published version back: a private checkpoint of the workspace, which can be published again.</summary>
    public void Hide()
    {
        if (!IsLocked)
            throw new InvalidOperationException("Only a published version can be hidden.");
        IsPublished = false;
    }

    /// <summary>
    /// What the person who published this version said about it (what changed), as plain text; null when they said
    /// nothing, and always null on the editable version. Set once, when the version is locked.
    /// </summary>
    public string? Notes { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }
    public DateTime LastUpdatedAtUtc { get; private set; }

    /// <summary>
    /// The version's data files (C16), the manifest its code reads with <c>cx.data(name)</c>; names are unique. Like the
    /// source, they belong to the version: a locked version's files never change.
    /// </summary>
    public IReadOnlyCollection<SimulationDataFile> DataFiles => _dataFiles.AsReadOnly();

    /// <summary>The bytes of all its data files.</summary>
    public long DataBytes => _dataFiles.Sum(f => f.Size);

    private SimulationVersion()
    {
        // For EF Core
    }

    internal SimulationVersion(
        Guid simulationId,
        int versionNumber,
        string sourceCode,
        string? paramsSchemaJson,
        string? runtimeVersion,
        IEnumerable<SimulationDataFile>? dataFiles = null)
    {
        if (string.IsNullOrWhiteSpace(sourceCode))
        {
            throw new RuleException(400, "Source code is required");
        }

        Id = Guid.NewGuid();
        SimulationId = simulationId;
        VersionNumber = versionNumber;
        Code = new VersionCode(Id, sourceCode, paramsSchemaJson);
        Packages = SimulationPackages.Format(SimulationPackages.FromSource(sourceCode));
        RuntimeVersion = runtimeVersion;
        CreatedAtUtc = DateTime.UtcNow;
        LastUpdatedAtUtc = CreatedAtUtc;
        IsLocked = false;
        foreach (var file in dataFiles ?? [])
        {
            if (_dataFiles.Any(f => f.Name == file.Name))
                throw new RuleException(400, $"Two data files are named '{file.Name}'.");
            _dataFiles.Add(file.Copy());
        }
    }

    /// <summary>The data file called <paramref name="name"/> (names are case-sensitive), or null.</summary>
    public SimulationDataFile? DataFile(string name) => _dataFiles.FirstOrDefault(f => f.Name == name);

    /// <summary>
    /// Adds a data file, or replaces the one with the same name.
    /// </summary>
    /// <returns>The sha256 of the bytes it replaced, or null for a new name.</returns>
    public string? PutDataFile(string name, long size, string sha256, DateTime uploadedAtUtc)
    {
        EnsureEditable();
        string? replaced = null;
        if (DataFile(name) is { } existing)
        {
            replaced = existing.Sha256;
            existing.Replace(size, sha256, uploadedAtUtc);
        }
        else
        {
            _dataFiles.Add(new SimulationDataFile(name, size, sha256, uploadedAtUtc));
        }
        // Code can derive its parameter names, bounds and defaults from files at load time.
        // Re-uploading identical bytes changes no inputs and can keep the checked schema.
        if (replaced != sha256)
            ParamsSchemaJson = null;
        LastUpdatedAtUtc = uploadedAtUtc;
        return replaced;
    }

    /// <summary>Removes a data file.</summary>
    /// <returns>The file removed, or null when the version has none of that name.</returns>
    public SimulationDataFile? RemoveDataFile(string name, DateTime nowUtc)
    {
        EnsureEditable();
        if (DataFile(name) is not { } file)
            return null;
        _dataFiles.Remove(file);
        ParamsSchemaJson = null;
        LastUpdatedAtUtc = nowUtc;
        return file;
    }

    private void EnsureEditable()
    {
        if (IsLocked)
            throw new InvalidOperationException("Cannot change the data files of a locked simulation version.");
    }

    /// <summary>
    /// Saves new source. The parameter schema and runtime version given with it replace the stored ones; when none is
    /// given, they are kept if the source didn't change and cleared if it did (they described the old source).
    /// </summary>
    public void UpdateSource(string sourceCode, string? paramsSchemaJson = null, string? runtimeVersion = null)
    {
        if (IsLocked)
        {
            throw new InvalidOperationException("Cannot update a locked simulation version.");
        }

        if (string.IsNullOrWhiteSpace(sourceCode))
        {
            throw new RuleException(400, "Source code is required");
        }

        if (paramsSchemaJson is not null)
        {
            ParamsSchemaJson = paramsSchemaJson;
            RuntimeVersion = runtimeVersion ?? RuntimeVersion;
        }
        else if (!string.Equals(SourceCode, sourceCode, StringComparison.Ordinal))
        {
            ParamsSchemaJson = null;
            RuntimeVersion = runtimeVersion;
        }
        else if (runtimeVersion is not null)
        {
            RuntimeVersion = runtimeVersion;
        }

        SourceCode = sourceCode;
        Packages = SimulationPackages.Format(SimulationPackages.FromSource(sourceCode));
        LastUpdatedAtUtc = DateTime.UtcNow;
    }

    /// <summary>
    /// Records what the server runtime found in this version's source: a check's parameter schema (when it has one)
    /// and the runtime version. Allowed on locked versions too: it describes the source, it doesn't change it.
    /// </summary>
    public void RecordRuntimeResult(string? paramsSchemaJson, string? runtimeVersion)
    {
        if (paramsSchemaJson is not null)
            ParamsSchemaJson = paramsSchemaJson;
        if (runtimeVersion is not null)
            RuntimeVersion = runtimeVersion;
    }

    /// <summary>Freezes a checkpoint or publishes the version, with the publisher's notes on it (<see cref="NormalizeNotes"/>).</summary>
    public void Lock(string? notes = null, bool publish = true)
    {
        if (IsLocked)
            throw new InvalidOperationException("This simulation version is already locked.");
        Notes = NormalizeNotes(notes);
        IsLocked = true;
        IsPublished = publish;
    }

    /// <summary>
    /// Notes as stored: line endings as <c>\n</c>, other control characters (but tabs) removed, without whitespace
    /// around them, and null when nothing is left. More than <see cref="MaxNotesLength"/> characters is refused.
    /// </summary>
    public static string? NormalizeNotes(string? notes)
    {
        var normalized = Clean(notes);
        if (normalized is { Length: > MaxNotesLength })
            throw new RuleException(400, $"Version notes may be at most {MaxNotesLength} characters.");
        return normalized;
    }

    /// <summary>Whether <paramref name="notes"/> are at most <see cref="MaxNotesLength"/> characters as stored.</summary>
    public static bool NotesFit(string? notes) => (Clean(notes)?.Length ?? 0) <= MaxNotesLength;

    private static string? Clean(string? notes)
    {
        if (notes is null)
            return null;
        var lines = notes.Replace("\r\n", "\n").Replace('\r', '\n');
        var cleaned = new string(lines.Where(c => c is '\n' or '\t' || !char.IsControl(c)).ToArray()).Trim();
        return cleaned.Length == 0 ? null : cleaned;
    }
}
