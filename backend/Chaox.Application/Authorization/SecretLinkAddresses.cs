using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;

namespace Chaox.Application.Authorization;

/// <summary>
/// The address of a secret link: <c>{App:PublicUrl}/shared#{id}.{signature}</c>. What opens it is in the fragment, so it
/// reaches no log and no other site. The page sends it with its requests in a header. The address that hands a simulation out
/// to a class (<c>/class#…</c>) is made in the same way.
/// </summary>
public sealed class SecretLinkAddresses(AppSecret secret, AppInstance app)
{
    public const string Header = "X-Chaox-Link";
    private const string Purpose = "secret-links";

    public string Of(Guid id) => $"{app.PublicUrl.TrimEnd('/')}/shared#{KeyOf(id)}";

    /// <summary>Where a class takes its copies.</summary>
    public string OfClass(Guid id) => $"{app.PublicUrl.TrimEnd('/')}/class#{KeyOf(id)}";

    /// <summary>The address of its comments, within the app.</summary>
    public string CommentsOf(Guid id) => $"/shared?comments=1#{KeyOf(id)}";

    /// <summary>The link or class that a request's <see cref="Header"/> names; null without one, or when it isn't one of ours.</summary>
    public Guid? Read(string? header) =>
        header?.Split('.') is [var id, var signature] && secret.Verify(Purpose, id, signature) ? Guid.ParseExact(id, "N") : null;

    private string KeyOf(Guid id) => $"{id:N}.{secret.Sign(Purpose, id.ToString("N"))}";
}
