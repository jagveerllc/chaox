using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Common;

/// <summary>Where the player page (<c>/player/</c>, C9) is, from the <c>App</c> section.</summary>
public sealed class PlayerOptions
{
    public const string SectionName = "App";

    /// <summary>
    /// The origin the player page is served from when it isn't the app's own, for example
    /// <c>https://player.example.net</c>: a host of its own, ideally on a registrable domain of its own, that routes to the
    /// frontend. Simulations then never run under the app's host, as defence in depth on top of the page's sandbox. Empty
    /// (the default): the app's.
    /// </summary>
    public string? PlayerOrigin { get; set; }

    /// <summary>The player page's own origin, or null when it is the app's.</summary>
    public string? OwnOrigin => string.IsNullOrWhiteSpace(PlayerOrigin) ? null : PlayerOrigin.Trim().TrimEnd('/');

    /// <param name="appUrl">Where people open the app.</param>
    public string PageUrl(string appUrl) => (OwnOrigin ?? appUrl) + "/player/";
}

public sealed class PlayerOptionsValidator(AppInstance app) : IValidateOptions<PlayerOptions>
{
    public ValidateOptionsResult Validate(string? name, PlayerOptions options) => options.OwnOrigin switch
    {
        null => ValidateOptionsResult.Success,
        var origin when !Uri.TryCreate(origin, UriKind.Absolute, out var url) || url.Scheme is not ("http" or "https") || url.UserInfo.Length > 0 ||
            !string.Equals(url.GetLeftPart(UriPartial.Authority), origin, StringComparison.OrdinalIgnoreCase) =>
            ValidateOptionsResult.Fail("App:PlayerOrigin must be an http or https URL without a path, such as https://player.example.com."),
        var origin when string.Equals(origin, app.PublicUrl, StringComparison.OrdinalIgnoreCase) => ValidateOptionsResult.Fail(
            "App:PlayerOrigin must be another origin than App:PublicUrl's (leave it empty to serve the player page there)."),
        _ => ValidateOptionsResult.Success
    };
}
