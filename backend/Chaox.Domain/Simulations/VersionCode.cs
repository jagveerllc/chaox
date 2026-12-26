using System;

namespace Chaox.Domain.Simulations;

/// <summary>
/// A version's Python source (<c>sim.py</c>) and the parameters it declares. They are the big part of a version, so reading a
/// simulation leaves them out: <see cref="ISimulationRepository.LoadCodeAsync"/> reads those of one version.
/// </summary>
public sealed class VersionCode
{
    private VersionCode()
    {
        // For EF Core
    }

    internal VersionCode(Guid versionId, string source, string? paramsSchemaJson)
    {
        Id = versionId;
        Source = source;
        ParamsSchemaJson = paramsSchemaJson;
    }

    /// <summary>The version's id.</summary>
    public Guid Id { get; private set; }

    public string Source { get; internal set; } = string.Empty;

    public string? ParamsSchemaJson { get; internal set; }
}
