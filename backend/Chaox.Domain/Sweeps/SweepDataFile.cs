using System.Security.Cryptography;
using System.Text;
using Chaox.Domain.Simulations;

namespace Chaox.Domain.Sweeps;

/// <summary>
/// One immutable file in a sweep's snapshot. No object key is accepted from callers. The simulation ID and hash
/// determine its key. The worker checks the length and digest before running any code.
/// </summary>
public sealed class SweepDataFile
{
    public string Name { get; private set; } = string.Empty;
    public long Size { get; private set; }
    public string Sha256 { get; private set; } = string.Empty;

    private SweepDataFile() { } // EF Core

    internal SweepDataFile(SimulationDataFile file)
    {
        Name = file.Name;
        Size = file.Size;
        Sha256 = file.Sha256;
    }

    // C16 names and hashes cannot contain ':' or LF. Sorting by ordinal name keeps the digest independent of
    // database collation, row order and host culture. Detect lost manifest rows, including loss of the last row.
    internal static string Digest(IEnumerable<SweepDataFile> files)
    {
        var manifest = string.Concat(files.OrderBy(f => f.Name, StringComparer.Ordinal)
            .Select(f => FormattableString.Invariant($"{f.Name}:{f.Size}:{f.Sha256}\n")));
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(manifest)));
    }
}
