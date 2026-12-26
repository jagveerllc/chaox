using System;
using System.Text.RegularExpressions;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Domain.Simulations;

/// <summary>
/// One data file of a simulation version (C16): a name the code reads it by (<c>cx.data(name)</c>), its size and the
/// lowercase hex sha256 of its bytes. The bytes are a content-addressed object of the simulation
/// (<c>simulations/{simulationId}/data/{sha256}</c>), shared by every version that has the same content.
/// </summary>
public sealed partial class SimulationDataFile
{
    /// <summary>The longest a name may be.</summary>
    public const int MaxNameLength = 100;

    /// <summary>A lowercase hex sha256.</summary>
    public const int Sha256Length = 64;

    public string Name { get; private set; } = string.Empty;

    public long Size { get; private set; }

    public string Sha256 { get; private set; } = string.Empty;

    public DateTime UploadedAtUtc { get; private set; }

    private SimulationDataFile()
    {
        // For EF Core
    }

    public SimulationDataFile(string name, long size, string sha256, DateTime uploadedAtUtc)
    {
        if (!IsValidName(name))
            throw new RuleException(400, $"'{name}' is not a valid data file name.");
        if (size < 0)
            throw new ArgumentOutOfRangeException(nameof(size), size, "A file's size can't be negative.");
        if (!IsSha256(sha256))
            throw new ArgumentException("The sha256 must be 64 lowercase hex digits.", nameof(sha256));

        Name = name;
        Size = size;
        Sha256 = sha256;
        UploadedAtUtc = uploadedAtUtc;
    }

    /// <summary>A copy for another version (the same name, bytes and upload time).</summary>
    public SimulationDataFile Copy() => new(Name, Size, Sha256, UploadedAtUtc);

    /// <summary>New bytes under the same name.</summary>
    internal void Replace(long size, string sha256, DateTime uploadedAtUtc)
    {
        var replaced = new SimulationDataFile(Name, size, sha256, uploadedAtUtc);
        Size = replaced.Size;
        Sha256 = replaced.Sha256;
        UploadedAtUtc = replaced.UploadedAtUtc;
    }

    /// <summary>
    /// The C16 name rule: <c>^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$</c> over the whole string (a trailing line feed is no
    /// exception), not ending in <c>.</c>. Names are case-sensitive and
    /// flat (no directories), so they can't name anything but a file in the data directory.
    /// </summary>
    public static bool IsValidName(string? name) =>
        name is { Length: > 0 and <= MaxNameLength } && NamePattern().IsMatch(name) && !name.EndsWith('.');

    public static bool IsSha256(string? value) => value is { Length: Sha256Length } && Sha256Pattern().IsMatch(value);

    [GeneratedRegex("^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\\z", RegexOptions.CultureInvariant)]
    private static partial Regex NamePattern();

    [GeneratedRegex("^[0-9a-f]{64}\\z", RegexOptions.CultureInvariant)]
    private static partial Regex Sha256Pattern();
}
