using System;
using System.Collections.Generic;
using System.Linq;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Domain.Simulations;

/// <summary>
/// Aggregate root representing a saved simulation: its Python source in numbered versions, the current one editable.
/// </summary>
public sealed class Simulation
{
    public const int MaxNameLength = 200;
    public const int MaxDescriptionLength = 1000;
    public const int MaxReadmeLength = 100_000;

    /// <summary>The most versions a simulation has, its draft included. Whoever reads it reads their list.</summary>
    public const int MaxVersions = 500;

    /// <summary>How long a deleted simulation can be restored.</summary>
    public const int DaysToRestore = 30;

    private readonly List<SimulationVersion> _versions = new();

    public Guid Id { get; private set; }

    /// <summary>
    /// The workspace that owns this simulation. Every member can see it; what they may change follows their role.
    /// </summary>
    public Guid WorkspaceId { get; private set; }

    /// <summary>
    /// Who created it (User.Id), kept for attribution. Creating it gives no rights of its own.
    /// </summary>
    public Guid CreatedByUserId { get; private set; }

    /// <summary>
    /// Whether this simulation is visible to other users.
    /// </summary>
    public bool IsPublic { get; private set; }

    /// <summary>
    /// Human-friendly name of the simulation.
    /// </summary>
    public string Name { get; private set; } = string.Empty;

    /// <summary>
    /// Optional description providing additional context about the simulation.
    /// </summary>
    public string? Description { get; private set; }

    /// <summary>
    /// Free-form JSON or text representing default run configuration.
    /// </summary>
    public string? DefaultRunSettings { get; private set; }

    /// <summary>
    /// If this simulation was forked from another, this references the source simulation.
    /// </summary>
    public Guid? ForkedFromId { get; private set; }

    /// <summary>The file on GitHub its code comes from (a <see cref="GitHubLink"/>); null when it has none.</summary>
    public string? GitHubUrl { get; private set; }

    /// <summary>
    /// Markdown readme/documentation for the simulation.
    /// </summary>
    public string Readme { get; private set; } = string.Empty;

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>
    /// The lowercase hex sha256 of its thumbnail, a PNG the web app drew from one frame of a run's recording; null when
    /// it has none. The bytes are the object <c>simulations/{id}/thumbnail/{sha256}</c>.
    /// </summary>
    public string? ThumbnailSha256 { get; private set; }

    /// <summary>When the thumbnail was last set.</summary>
    public DateTime? ThumbnailUpdatedAtUtc { get; private set; }

    /// <summary>
    /// When a moderator hid it (Accounts keeps the reports and decides), or null. Only its workspace sees it then, and nothing
    /// else about it changes, so it comes back as it was.
    /// </summary>
    public DateTime? HiddenAtUtc { get; private set; }

    /// <summary>
    /// Null unless someone deleted it: when it is erased with everything it has. Until then it can be restored from its
    /// workspace's Deleted list, and nothing else finds it.
    /// </summary>
    public DateTime? EraseAtUtc { get; private set; }

    public IReadOnlyCollection<SimulationVersion> Versions => _versions.AsReadOnly();

    /// <summary>A private simulation of the person's own, with the code and files of one version of this one.</summary>
    public Simulation Copy(SimulationVersion version, Guid workspaceId, Guid userId, string name)
    {
        var copy = new Simulation(
            workspaceId, userId, name, Description, version.SourceCode, DefaultRunSettings, isPublic: false,
            version.ParamsSchemaJson, version.RuntimeVersion, version.DataFiles);
        copy.UpdateReadme(Readme);
        copy.SetForkedFrom(Id);
        return copy;
    }

    private Simulation()
    {
        // For EF Core
    }

    public Simulation(
        Guid workspaceId,
        Guid createdByUserId,
        string name,
        string? description,
        string initialSourceCode,
        string? defaultRunSettings = null,
        bool isPublic = true,
        string? paramsSchemaJson = null,
        string? runtimeVersion = null,
        IEnumerable<SimulationDataFile>? dataFiles = null)
    {
        if (workspaceId == Guid.Empty)
        {
            throw new ArgumentException("Workspace id is required", nameof(workspaceId));
        }

        if (createdByUserId == Guid.Empty)
        {
            throw new ArgumentException("Creator user id is required", nameof(createdByUserId));
        }

        if (string.IsNullOrWhiteSpace(name))
        {
            throw new RuleException(400, "Name is required");
        }

        if (string.IsNullOrWhiteSpace(initialSourceCode))
        {
            throw new RuleException(400, "Initial source code is required");
        }

        Id = Guid.NewGuid();
        WorkspaceId = workspaceId;
        CreatedByUserId = createdByUserId;
        Name = name;
        Description = description;
        DefaultRunSettings = defaultRunSettings;
        CreatedAtUtc = DateTime.UtcNow;
        IsPublic = isPublic;

        // Version 1
        var initialVersion = new SimulationVersion(Id, versionNumber: 1, initialSourceCode, paramsSchemaJson, runtimeVersion, dataFiles);
        _versions.Add(initialVersion);
    }

    public SimulationVersion GetCurrentVersion()
    {
        var editable = _versions.SingleOrDefault(v => !v.IsLocked);
        if (editable is null)
        {
            throw new InvalidOperationException("Simulation has no editable version.");
        }

        return editable;
    }

    /// <summary>Saves the current version's source (see <see cref="SimulationVersion.UpdateSource"/>).</summary>
    public void UpdateCurrentVersionSource(string sourceCode, string? paramsSchemaJson = null, string? runtimeVersion = null)
    {
        var current = GetCurrentVersion();
        current.UpdateSource(sourceCode, paramsSchemaJson, runtimeVersion);
    }

    public void SetVisibility(bool isPublic)
    {
        IsPublic = isPublic;
    }

    /// <summary>Hides it from everyone outside its workspace, or with null shows it again.</summary>
    public void Hide(DateTime? atUtc) => HiddenAtUtc = atUtc;

    /// <summary>Moves it to the Deleted list.</summary>
    public void Delete(DateTime nowUtc) => EraseAtUtc = nowUtc.AddDays(DaysToRestore);

    /// <summary>Whether it is in the Deleted list.</summary>
    public bool CanBeRestored(DateTime nowUtc) => EraseAtUtc > nowUtc;

    /// <summary>Takes it out of the Deleted list, to be erased now.</summary>
    public void DeleteForGood(DateTime nowUtc) => EraseAtUtc = nowUtc;

    /// <summary>Brings it back as it was.</summary>
    public void Restore() => EraseAtUtc = null;

    /// <summary>
    /// Sets the source simulation this was forked from.
    /// </summary>
    public void SetForkedFrom(Guid sourceSimulationId)
    {
        ForkedFromId = sourceSimulationId;
    }

    /// <summary>
    /// Update simulation metadata (name, description).
    /// </summary>
    public void UpdateInfo(string name, string? description)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            throw new RuleException(400, "Name is required");
        }

        Name = name;
        Description = description;
    }

    /// <summary>Remembers the file on GitHub its code comes from; null forgets it.</summary>
    public void LinkToGitHub(string? url)
    {
        if (url is not null && !GitHubLink.IsValid(url))
            throw new ArgumentException("The address must be a Python file's on GitHub.", nameof(url));
        GitHubUrl = url;
    }

    /// <summary>
    /// Update the simulation readme.
    /// </summary>
    public void UpdateReadme(string readme)
    {
        Readme = readme ?? string.Empty;
    }

    /// <summary>Sets the thumbnail to the PNG whose sha256 is <paramref name="sha256"/>.</summary>
    /// <returns>The sha256 of the thumbnail it replaced, or null when it had none.</returns>
    public string? SetThumbnail(string sha256, DateTime nowUtc)
    {
        if (!SimulationDataFile.IsSha256(sha256))
            throw new ArgumentException("The sha256 must be 64 lowercase hex digits.", nameof(sha256));
        var previous = ThumbnailSha256;
        ThumbnailSha256 = sha256;
        ThumbnailUpdatedAtUtc = nowUtc;
        return previous;
    }

    /// <summary>Leaves the simulation without a thumbnail.</summary>
    /// <returns>The sha256 of the thumbnail it had, or null when it had none.</returns>
    public string? RemoveThumbnail()
    {
        var previous = ThumbnailSha256;
        ThumbnailSha256 = null;
        ThumbnailUpdatedAtUtc = null;
        return previous;
    }

    /// <summary>
    /// Whether any version has a data file with these bytes (<paramref name="sha256"/>): the simulation's object
    /// <c>data/{sha256}</c> is still needed.
    /// </summary>
    public bool ReferencesDataObject(string sha256) =>
        _versions.Any(v => v.DataFiles.Any(f => f.Sha256 == sha256));

    /// <summary>
    /// Publishes the current version: locks it against further edits, with <paramref name="notes"/> (what changed in
    /// it, optional), and starts the next version from its source code (and its data files).
    /// </summary>
    public SimulationVersion CreateNewVersionFromCurrent(string? notes = null, bool publish = true)
    {
        if (_versions.Count >= MaxVersions)
            throw new RuleException(409, $"A simulation can have {MaxVersions} versions. Make a copy of it and go on there.");
        var current = GetCurrentVersion();
        current.Lock(notes, publish);

        var newVersion = new SimulationVersion(
            Id, _versions.Max(v => v.VersionNumber) + 1, current.SourceCode, current.ParamsSchemaJson, current.RuntimeVersion, current.DataFiles);
        _versions.Add(newVersion);

        return newVersion;
    }
}

