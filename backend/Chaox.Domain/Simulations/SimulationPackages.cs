using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace Chaox.Domain.Simulations;

/// <summary>
/// The scientific packages a simulation's source imports, of those Chaox supports (C7): what the gallery filters by
/// and <c>search_examples</c> lists. Read from the source's import statements, so it needs no run: <c>import a, b as
/// c</c> and <c>from a.b import c</c> at the start of a line (indented ones too, as imports inside functions).
/// </summary>
public static partial class SimulationPackages
{
    /// <summary>The packages Chaox supports besides the standard library (C7), in their order.</summary>
    public static readonly IReadOnlyList<string> Supported = ["numpy", "scipy", "pandas", "networkx", "simpy", "mesa"];

    public static bool IsSupported(string name) => Supported.Contains(name, StringComparer.Ordinal);

    /// <summary>The supported packages <paramref name="source"/> imports, in <see cref="Supported"/> order.</summary>
    public static IReadOnlyList<string> FromSource(string? source)
    {
        if (string.IsNullOrEmpty(source))
            return [];
        var imported = ImportPattern().Matches(source.ReplaceLineEndings("\n"))
            .Select(m => m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value)
            .SelectMany(list => list.Split(','))
            .Select(module => module.Trim().Split(' ', '\t')[0].Split('.')[0])
            .ToHashSet(StringComparer.Ordinal);
        return Supported.Where(imported.Contains).ToList();
    }

    /// <summary>How a version stores its packages: their names separated by single spaces (empty for none).</summary>
    public static string Format(IEnumerable<string> packages) => string.Join(' ', packages);

    /// <summary>The names a stored value lists.</summary>
    public static IReadOnlyList<string> Parse(string? stored) =>
        string.IsNullOrEmpty(stored) ? [] : stored.Split(' ', StringSplitOptions.RemoveEmptyEntries);

    /// <summary><c>import a, b as c</c> (group 1) and <c>from a import b</c> (group 2), at the start of a line.</summary>
    [GeneratedRegex(@"^[ \t]*(?:import[ \t]+([\w., \t]+)|from[ \t]+([\w.]+)[ \t]+import)", RegexOptions.Multiline)]
    private static partial Regex ImportPattern();
}
