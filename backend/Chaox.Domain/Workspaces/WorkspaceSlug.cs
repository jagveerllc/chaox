using System.Text.RegularExpressions;

namespace Chaox.Domain.Workspaces;

/// <summary>
/// Workspace slugs, as Accounts makes them: lowercase <c>[a-z0-9-]</c>, 3 to 40 characters, unique across all workspaces.
/// They appear in URLs (<c>/w/{slug}</c>, <c>/api/workspaces/{slug}</c>).
/// </summary>
public static partial class WorkspaceSlug
{
    public const int MinLength = 3;
    public const int MaxLength = 40;

    [GeneratedRegex("^[a-z0-9-]{3,40}$")]
    private static partial Regex ValidPattern();

    public static bool IsValid(string? slug) => slug is not null && ValidPattern().IsMatch(slug);
}
