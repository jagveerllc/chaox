using System.Text.RegularExpressions;

namespace Chaox.Domain.Simulations;

/// <summary>
/// The address of one Python file on GitHub: <c>https://github.com/{owner}/{repository}/blob/{branch}/{path}.py</c>,
/// percent-encoded, with nothing after it. People get it as a link, so no other address is kept.
/// </summary>
public static partial class GitHubLink
{
    public const int MaxLength = 500;

    public static bool IsValid(string link) => link.Length <= MaxLength && Pattern().IsMatch(link);

    // \z, because $ also matches before a last line break.
    [GeneratedRegex(
        @"^https://github\.com/[A-Za-z0-9_-]{1,39}/[A-Za-z0-9._-]{1,100}/blob(?:/[A-Za-z0-9._~!$&'()*+,;=:@%-]+)+/[A-Za-z0-9._~!$&'()*+,;=:@%-]+\.py\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex Pattern();
}
