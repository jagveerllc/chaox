using System.Globalization;
using Chaox.Api.Endpoints;
using Chaox.Application.Common;
using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;

namespace Chaox.Api.Security;

/// <summary>
/// <see cref="ISignedLinks"/>: <c>{App:PublicUrl}{address}&amp;exp={unix seconds}&amp;sig={signature}</c>. The signature covers the
/// path and the query exactly as they were written, so a link can't be turned into one to anything else.
/// </summary>
public sealed class SignedLinks(AppSecret secret, AppInstance app, TimeProvider time) : ISignedLinks
{
    private const string Purpose = "links";
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(15);

    public string Create(string address)
    {
        var signed = $"{address}{(address.Contains('?') ? '&' : '?')}exp={time.GetUtcNow().Add(Lifetime).ToUnixTimeSeconds()}";
        return $"{app.PublicUrl.TrimEnd('/')}{signed}&sig={secret.Sign(Purpose, signed)}";
    }

    /// <summary>
    /// Whether the request came through a signed link, whose holder may read this one thing. A request without a signature is an
    /// ordinary one. One that is wrong or expired is refused (403 <c>invalid-file-link</c>).
    /// </summary>
    public bool Accept(HttpRequest request)
    {
        if (!request.Query.ContainsKey("sig") && !request.Query.ContainsKey("exp"))
            return false;
        var address = request.Path.ToUriComponent() + request.QueryString.Value;
        var end = address.LastIndexOf("&sig=", StringComparison.Ordinal);
        if (end < 0 || !secret.Verify(Purpose, address[..end], address[(end + "&sig=".Length)..]) ||
            !long.TryParse(request.Query["exp"], NumberStyles.None, CultureInfo.InvariantCulture, out var expires) ||
            expires <= time.GetUtcNow().ToUnixTimeSeconds())
            throw new InvalidLinkException();
        return true;
    }
}
