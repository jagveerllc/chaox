using System.Net;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Chaox.Application.Authorization;
using Chaox.Application.Simulations.Queries;
using Chaox.Application.Simulations.Thumbnails;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Formats;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Profiles;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>
/// What other sites and search engines read of the public simulations: the head of a simulation's page (title, text and
/// picture), which the web app's nginx includes into the app shell of <c>/simulations/{id}</c> and <c>/embed/{id}</c>,
/// <c>/robots.txt</c>, <c>/sitemap.xml</c>, and oEmbed (<c>GET /api/oembed</c>), which Notion, WordPress, Ghost, Discourse
/// and others ask for to embed a pasted link. All are anonymous and tell nothing about a simulation that a visitor can't
/// open. Absolute URLs use <c>App:PublicUrl</c>.
/// </summary>
public static partial class PageEndpoints
{
    /// <summary>The embed's size when the consumer sets no maximum.</summary>
    public const int DefaultWidth = 800;
    public const int DefaultHeight = 560;

    /// <summary>Every page but a person's own and those that a secret link opens.</summary>
    private const string Robots =
        """
        User-agent: *
        Disallow: /class
        Disallow: /connect
        Disallow: /github
        Disallow: /notifications
        Disallow: /settings/
        Disallow: /shared
        Disallow: /signin
        Disallow: /w/

        """;

    internal static async ValueTask<KeyValuePair<string, string>> Visibility(HttpContext http, CancellationToken ct) =>
        new("visibility", await http.RequestServices.GetRequiredService<IVisibilityVersion>().ReadAsync(ct));

    public static void MapPages(this WebApplication app)
    {
        var name = app.Services.GetRequiredService<InstanceConfiguration>().Instance.Name ?? "Chaox";
        var api = app.MapGroup("/api").WithTags("Pages");
        api.MapGet("/pages/simulations/{id:guid}", (Guid id, HttpContext http, ISender sender, AppInstance site, CancellationToken ct) =>
                GetHeadAsync(id, name, http, sender, site, ct))
            .WithName("GetSimulationHead")
            .WithSummary("The head of a public simulation's page: its title, text, picture and oEmbed link, as HTML elements.")
            .WithDescription("text/html: <title>, <meta> and <link> elements only, every value escaped. 404 when the simulation isn't public (or doesn't exist). The web app's nginx includes it into the app shell of /simulations/{id} and /embed/{id}.")
            .Produces(StatusCodes.Status200OK, contentType: "text/html")
            .Produces(StatusCodes.Status404NotFound);

        app.MapGet("/robots.txt", (AppInstance site) => Results.Text($"{Robots}\nSitemap: {site.PublicUrl}/sitemap.xml\n"))
            .ExcludeFromDescription();
        // Reading every simulation for each request would be the most expensive thing a stranger can ask for.
        // So there is one answer for everybody, whatever they add to the address, and it goes on when who asked first leaves.
        app.MapGet("/sitemap.xml", async (ISender sender) =>
                Results.Text(await sender.Send(new GetSitemapQuery(), CancellationToken.None), "application/xml", Encoding.UTF8))
            .CacheOutput(policy => policy.VaryByValue(Visibility).Expire(TimeSpan.FromMinutes(10)).SetVaryByQuery([]).SetVaryByHost(false))
            .ExcludeFromDescription();

        api.MapGet("/oembed", (string? url, string? format, int? maxwidth, int? maxheight, HttpContext http, ISender sender,
                AppInstance site, CancellationToken ct) => GetOEmbedAsync(url, format, maxwidth, maxheight, name, http, sender, site, ct))
            .WithName("GetOEmbed")
            .WithSummary("oEmbed (https://oembed.com) for links to public simulations: a rich type with the embed's <iframe>.")
            .WithDescription("url is a link to /simulations/{id} or /embed/{id} on App:PublicUrl's host (version=, p.<name>= and seed= values are kept); maxwidth and maxheight bound the iframe. 404 when the link isn't to a public simulation with a published version, 501 for a format other than json.")
            .Produces<OEmbedResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound)
            .Produces(StatusCodes.Status501NotImplemented);
    }

    private static async Task<IResult> GetHeadAsync(
        Guid id,
        string name,
        HttpContext http,
        ISender sender,
        AppInstance site,
        CancellationToken cancellationToken)
    {
        var preview = await sender.Send(new GetSimulationPreviewQuery(id), cancellationToken);
        if (preview is null)
            return Results.NotFound();
        // Elements for another page, never a page of their own.
        http.Response.Headers.CacheControl = "no-store";
        http.Response.Headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        return Results.Text(Head(preview, name, site.PublicUrl), "text/html", Encoding.UTF8);
    }

    private static async Task<IResult> GetOEmbedAsync(
        string? url,
        string? format,
        int? maxwidth,
        int? maxheight,
        string name,
        HttpContext http,
        ISender sender,
        AppInstance site,
        CancellationToken cancellationToken)
    {
        if (format is not null && !string.Equals(format, "json", StringComparison.OrdinalIgnoreCase))
            return Results.StatusCode(StatusCodes.Status501NotImplemented);
        var publicUrl = site.PublicUrl;
        if (Link(url, publicUrl) is not { } link)
            return Results.NotFound();
        var preview = await sender.Send(new GetSimulationPreviewQuery(link.Id, link.Version), cancellationToken);
        if (preview is null)
            return Results.NotFound();

        var width = Bound(DefaultWidth, maxwidth);
        var height = Bound(DefaultHeight, maxheight);
        var src = $"{publicUrl}/embed/{preview.Id:D}{link.Query}";
        var iframe =
            $"<iframe src=\"{Attribute(src)}\" title=\"{Attribute(preview.Name)}\" width=\"{width}\" height=\"{height}\" " +
            "style=\"border:0;max-width:100%\" loading=\"lazy\" allow=\"fullscreen; clipboard-write\"></iframe>";
        http.Response.Headers.CacheControl = "no-store";
        return Results.Json(new OEmbedResponse(
            Version: "1.0",
            Type: "rich",
            Title: preview.Name,
            AuthorName: preview.Author is { } author ? NameOf(author) : null,
            AuthorUrl: preview.Author is { } by ? $"{publicUrl}/u/{by.Handle}" : null,
            ProviderName: name,
            ProviderUrl: publicUrl + "/",
            CacheAge: 0,
            Html: iframe,
            Width: width,
            Height: height));
    }

    /// <summary>The oEmbed answer (rich type), with the specification's snake_case names.</summary>
    public sealed record OEmbedResponse(
        [property: JsonPropertyName("version")] string Version,
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("title")] string Title,
        [property: JsonPropertyName("author_name"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? AuthorName,
        [property: JsonPropertyName("author_url"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? AuthorUrl,
        [property: JsonPropertyName("provider_name")] string ProviderName,
        [property: JsonPropertyName("provider_url")] string ProviderUrl,
        [property: JsonPropertyName("cache_age")] int CacheAge,
        [property: JsonPropertyName("html")] string Html,
        [property: JsonPropertyName("width")] int Width,
        [property: JsonPropertyName("height")] int Height);

    private static string Head(SimulationPreview preview, string app, string publicUrl)
    {
        var address = $"{publicUrl}/simulations/{preview.Id:D}";
        var description = !string.IsNullOrWhiteSpace(preview.Description) ? preview.Description
            : preview.Author is { } author ? $"A simulation by {NameOf(author)}, in plain Python. Run it in your browser."
            : "A simulation in plain Python. Run it in your browser.";
        var page = new PublicPage(preview.Name, description, address)
        {
            Image = preview.ThumbnailSha256 is { } sha256 ? publicUrl + ThumbnailUrls.Path(preview.Id, sha256) : null,
            ImageText = $"One frame of the simulation {preview.Name}"
        };
        var oembed = $"{publicUrl}/api/oembed?url={Uri.EscapeDataString(address)}&format=json";
        return page.HeadTags(app) +
            $"<link rel=\"alternate\" type=\"application/json+oembed\" href=\"{Attribute(oembed)}\" title=\"{Attribute(preview.Name)}\">\n";
    }

    private static string NameOf(ProfileSummary author) => author.Name ?? "@" + author.Handle;

    /// <summary>Text for an HTML attribute value in double quotes.</summary>
    private static string Attribute(string text) => WebUtility.HtmlEncode(text);

    private static int Bound(int size, int? max) => max is > 0 ? Math.Min(size, max.Value) : size;

    /// <summary>
    /// The simulation a link names, with the values it presets (<c>p.&lt;name&gt;=</c> and <c>seed=</c>, as a query
    /// string with its <c>?</c>, or empty): a link to <c>/simulations/{id}</c> or <c>/embed/{id}</c> on
    /// <paramref name="publicUrl"/>'s host and port. Null for anything else.
    /// </summary>
    internal static (Guid Id, string Query, int? Version)? Link(string? url, string publicUrl)
    {
        if (string.IsNullOrWhiteSpace(url) || url.Length > 4096
            || !Uri.TryCreate(url, UriKind.Absolute, out var link)
            || link.Scheme is not ("http" or "https")
            || !Uri.TryCreate(publicUrl, UriKind.Absolute, out var site)
            || !string.Equals(link.IdnHost, site.IdnHost, StringComparison.OrdinalIgnoreCase)
            || link.Port != site.Port && !(link.IsDefaultPort && site.IsDefaultPort))
            return null;
        var match = SimulationPath().Match(link.AbsolutePath);
        if (!match.Success || !Guid.TryParse(match.Groups["id"].Value, out var id))
            return null;

        var kept = new List<string>();
        int? pinned = null;
        foreach (var pair in link.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            string key;
            try
            {
                key = Uri.UnescapeDataString(pair.Split('=', 2)[0].Replace('+', ' '));
            }
            catch (UriFormatException)
            {
                return null;
            }
            if (key == "version")
            {
                if (pinned.HasValue || !pair.Contains('=') || !int.TryParse(pair.Split('=', 2)[1],
                        System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var n) || n <= 0)
                    return null;
                // Never drop the version pin when limiting the number of parameter presets.
                pinned = n;
                kept.Insert(0, $"version={n}");
            }
            else if (key == "seed" || key.StartsWith("p.", StringComparison.Ordinal))
                kept.Add(pair);
        }
        return (id, kept.Count == 0 ? string.Empty : "?" + string.Join('&', kept.Take(50)), pinned);
    }

    [GeneratedRegex(@"^/(?:simulations|embed)/(?<id>[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/?$")]
    private static partial Regex SimulationPath();
}
