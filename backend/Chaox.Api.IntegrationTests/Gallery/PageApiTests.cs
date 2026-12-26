using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Xml.Linq;
using Chaox.Api.Endpoints;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

/// <summary>
/// The heads of public pages (<c>GET /api/pages/simulations/{id}</c>, which nginx puts in the app shell), robots.txt, the
/// sitemap and oEmbed (<c>GET /api/oembed</c>): anonymous, escaped, and silent about simulations that aren't public.
/// </summary>
public class PageApiTests
{
    // The factory's App:PublicUrl is the default one.
    private const string Site = "http://localhost:8080";

    [PostgresFact]
    public async Task APublicSimulation_UnfurlsWithItsMetadataAndThumbnail()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(storage: storage);
        var alice = OidcTestTokens.Client(factory, OidcTestTokens.Token("user|alice", name: "Alice <3"));
        var anonymous = factory.Anonymous();
        var simulation = await GalleryApiTests.NamedAsync(alice, "Birds \"&\" <bees>", "Boids:\n  align,\tcohere\r\nand <b>separate</b>.");
        var thumbnail = TestPng.Create(64, 40);
        var put = await GalleryApiTests.PutThumbnailAsync(alice, simulation, thumbnail);
        var image = (await put.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("url").GetString();
        (await anonymous.GetByteArrayAsync(image)).Should().Equal(thumbnail);

        var response = await anonymous.GetAsync($"/api/pages/simulations/{simulation}");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Content.Headers.ContentType!.MediaType.Should().Be("text/html");
        response.Headers.CacheControl!.NoStore.Should().BeTrue();
        response.Headers.GetValues("Content-Security-Policy").Should().Equal("default-src 'none'; sandbox");
        var html = await response.Content.ReadAsStringAsync();
        html.Split('\n', StringSplitOptions.RemoveEmptyEntries).Should().Equal(
            "<title>Birds &quot;&amp;&quot; &lt;bees&gt; · Chaox</title>",
            $"<link rel=\"canonical\" href=\"{Site}/simulations/{simulation}\">",
            "<meta name=\"description\" content=\"Boids: align, cohere and &lt;b&gt;separate&lt;/b&gt;.\">",
            "<meta property=\"og:site_name\" content=\"Chaox\">",
            "<meta property=\"og:type\" content=\"website\">",
            "<meta property=\"og:title\" content=\"Birds &quot;&amp;&quot; &lt;bees&gt;\">",
            "<meta property=\"og:description\" content=\"Boids: align, cohere and &lt;b&gt;separate&lt;/b&gt;.\">",
            $"<meta property=\"og:url\" content=\"{Site}/simulations/{simulation}\">",
            $"<meta property=\"og:image\" content=\"{Site}{image}\">",
            "<meta property=\"og:image:alt\" content=\"One frame of the simulation Birds &quot;&amp;&quot; &lt;bees&gt;\">",
            "<meta name=\"twitter:card\" content=\"summary_large_image\">",
            $"<link rel=\"alternate\" type=\"application/json+oembed\" href=\"{Site}/api/oembed?url=http%3A%2F%2Flocalhost%3A8080%2Fsimulations%2F{simulation}&amp;format=json\" title=\"Birds &quot;&amp;&quot; &lt;bees&gt;\">");

        // Nothing for a private simulation, or one that doesn't exist: the same 404 either way.
        var closed = await alice.CreateSimulationIdAsync();
        foreach (var reader in new[] { anonymous, alice })
        {
            (await reader.GetAsync($"/api/pages/simulations/{closed}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetAsync($"/api/oembed?url={Site}/simulations/{closed}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        (await anonymous.GetAsync($"/api/pages/simulations/{Guid.NewGuid()}")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        // oEmbed, for anyone too.
        var oembed = await anonymous.GetAsync($"/api/oembed?url={Uri.EscapeDataString($"{Site}/simulations/{simulation}")}&format=json");
        oembed.StatusCode.Should().Be(HttpStatusCode.OK);
        var answer = await oembed.Content.ReadFromJsonAsync<JsonElement>();
        answer.GetProperty("author_name").GetString().Should().Be("@alice");
        answer.GetProperty("author_url").GetString().Should().Be($"{Site}/u/alice");
    }

    [PostgresFact]
    public async Task AnUnpublishedSimulationHasNoPreview_AndPublicDescriptionsAreBounded()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var draft = await client.CreateSimulationIdAsync(isPublic: true);
        var long_ = await GalleryApiTests.NamedAsync(client, "Long", new string('a', 298) + "😀 and more");

        (await client.GetAsync($"/api/pages/simulations/{draft}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/oembed?url={Site}/simulations/{draft}")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        var preview = (await client.GetStringAsync($"/api/pages/simulations/{long_}")).Split('\n');
        preview.Should().Contain("<meta name=\"twitter:card\" content=\"summary\">").And.NotContain(line => line.Contains("og:image"));

        // At most 300 characters, never half an emoji.
        var description = preview.Single(line => line.Contains("og:description"));
        description.Should().Be($"<meta property=\"og:description\" content=\"{new string('a', 298)}…\">");
    }

    [PostgresFact]
    public async Task SearchEngines_FindEveryPublicSimulation_AndNoOther()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        await client.CreateSimulationIdAsync();
        var hidden = await GalleryApiTests.NamedAsync(client, "Hidden", "Two bodies.");
        await factory.DecideAsync("simulation", hidden, hidden: true);
        var first = await GalleryApiTests.NamedAsync(client, "First", "Two bodies.");
        var second = await GalleryApiTests.NamedAsync(client, "Second", "Three bodies.");
        var anonymous = factory.Anonymous();

        var sitemap = await anonymous.GetAsync("/sitemap.xml");
        sitemap.Content.Headers.ContentType!.MediaType.Should().Be("application/xml");
        XDocument.Parse(await sitemap.Content.ReadAsStringAsync()).Descendants().Where(e => e.Name.LocalName == "loc").Select(e => e.Value)
            .Should().Equal($"{Site}/simulations/{second}", $"{Site}/simulations/{first}");
        (await anonymous.GetStringAsync("/robots.txt")).Should().StartWith("User-agent: *\nDisallow: /class\n")
            .And.EndWith($"\n\nSitemap: {Site}/sitemap.xml\n").And.NotContain("Disallow: /simulations").And.NotContain("Disallow: /\n");
    }

    [PostgresFact]
    public async Task OEmbed_OnlyAnswersForPublishedVersionsAcrossPrivateCheckpoints()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync(McpTools.Source, isPublic: false);
        var url = $"/api/simulations/{id}";

        // Publish v1, keep v2 as a private checkpoint and publish v3. The editable draft is now v4.
        (await client.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        await (await McpRpc.WithKeyAsync(client)).StructuredAsync("save_simulation", new
        {
            simulation_id = id.ToString(), name = "Walk", code = McpTools.Source + "\n# v3", new_version = true
        });
        (await client.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();

        string Preview(int version) => "/api/oembed?url=" + Uri.EscapeDataString($"{Site}/simulations/{id}?version={version}");
        (await client.GetAsync(Preview(3))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.PutAsJsonAsync($"{url}/visibility", new { isPublic = true })).EnsureSuccessStatusCode();

        (await client.GetAsync(Preview(1))).StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.GetAsync(Preview(2))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var third = await client.GetFromJsonAsync<JsonElement>(Preview(3));
        third.GetProperty("html").GetString().Should().Contain($"embed/{id}?version=3");
        (await client.GetAsync(Preview(4))).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task OEmbed_AnswersForLinksToTheSite_WithTheEmbedsIframe_AndItsPresets()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await GalleryApiTests.NamedAsync(client, "Kepler <orbits>", "Two bodies.");

        async Task<JsonElement> OEmbed(string query)
        {
            var response = await client.GetAsync($"/api/oembed?{query}");
            response.StatusCode.Should().Be(HttpStatusCode.OK, query);
            response.Headers.CacheControl!.NoStore.Should().BeTrue();
            return await response.Content.ReadFromJsonAsync<JsonElement>();
        }
        string Url(string link) => "url=" + Uri.EscapeDataString(link);

        var answer = await OEmbed(Url($"{Site}/simulations/{simulation}?p.speed=2&utm_source=x&seed=7&p.g%20x=1"));
        answer.EnumerateObject().Select(p => p.Name).Should().Equal(
            "version", "type", "title", "author_name", "author_url", "provider_name", "provider_url", "cache_age", "html", "width", "height");
        answer.GetProperty("version").GetString().Should().Be("1.0");
        answer.GetProperty("type").GetString().Should().Be("rich");
        answer.GetProperty("title").GetString().Should().Be("Kepler <orbits>");
        answer.GetProperty("provider_name").GetString().Should().Be("Chaox");
        answer.GetProperty("provider_url").GetString().Should().Be($"{Site}/");
        answer.GetProperty("cache_age").GetInt32().Should().Be(0);
        answer.GetProperty("width").GetInt32().Should().Be(PageEndpoints.DefaultWidth);
        answer.GetProperty("height").GetInt32().Should().Be(PageEndpoints.DefaultHeight);
        answer.GetProperty("html").GetString().Should().Be(
            $"<iframe src=\"{Site}/embed/{simulation}?p.speed=2&amp;seed=7&amp;p.g%20x=1\" title=\"Kepler &lt;orbits&gt;\" " +
            "width=\"800\" height=\"560\" style=\"border:0;max-width:100%\" loading=\"lazy\" allow=\"fullscreen; clipboard-write\"></iframe>",
            "only the values the embed presets are kept, every one escaped");

        var pinned = await OEmbed(Url($"{Site}/simulations/{simulation}?p.n=1&version=1"));
        pinned.GetProperty("html").GetString().Should().Contain($"embed/{simulation}?version=1&amp;p.n=1");

        // An /embed/ link, with a slash at the end, bounded by the consumer's maximum size.
        var bounded = await OEmbed($"{Url($"{Site}/embed/{simulation}/")}&maxwidth=400&maxheight=9999&format=JSON");
        bounded.GetProperty("width").GetInt32().Should().Be(400);
        bounded.GetProperty("height").GetInt32().Should().Be(PageEndpoints.DefaultHeight);
        bounded.GetProperty("html").GetString().Should().StartWith($"<iframe src=\"{Site}/embed/{simulation}\" ");

        (await client.GetAsync($"/api/oembed?{Url($"{Site}/simulations/{simulation}")}&format=xml")).StatusCode
            .Should().Be(HttpStatusCode.NotImplemented);
        foreach (var other in new[]
                 {
                     "", "url=", Url("not a link"), Url($"https://elsewhere.example/simulations/{simulation}"),
                     Url($"http://localhost:8081/simulations/{simulation}"), Url($"ftp://localhost:8080/simulations/{simulation}"),
                     Url($"{Site}/simulations/{simulation}/runs"), Url($"{Site}/w/me/simulations/{simulation}"),
                     Url($"{Site}/simulations/{simulation}?version=2"), Url($"{Site}/simulations/{simulation}?version=0"),
                     Url($"{Site}/simulations/{simulation}?version=1&version=2"),
                     Url($"{Site}/simulations/{Guid.NewGuid()}"), Url($"{Site}/simulations/not-a-guid"),
                 })
        {
            (await client.GetAsync($"/api/oembed?{other}")).StatusCode.Should().Be(HttpStatusCode.NotFound, other);
        }
    }

    [PostgresTheory]
    [InlineData("https://chaox.example.com", "https://chaox.example.com/simulations/{0}", true)]
    [InlineData("https://chaox.example.com", "https://CHAOX.example.com:443/embed/{0}", true)]
    [InlineData("https://chaox.example.com", "http://chaox.example.com/simulations/{0}", true)]
    [InlineData("https://chaox.example.com/", "https://chaox.example.com:8443/simulations/{0}", false)]
    [InlineData("http://localhost:4200", "http://localhost:4200/simulations/{0}?seed=1#x", true)]
    [InlineData("http://localhost:4200", "http://localhost/simulations/{0}", false)]
    [InlineData("https://chaox.example.com", "https://chaox.example.com.evil.example/simulations/{0}", false)]
    [InlineData("https://chaox.example.com", "https://user@chaox.example.com/simulations/{0}", true)]
    [InlineData("https://chaox.example.com", "https://chaox.example.com/simulations/{0}/../{0}", true)]
    [InlineData("https://chaox.example.com", "https://chaox.example.com/api/simulations/{0}", false)]
    public void ALink_NamesASimulationOnlyOnTheSitesHost(string publicUrl, string link, bool names)
    {
        var id = Guid.NewGuid();
        var found = PageEndpoints.Link(string.Format(link, id), publicUrl);
        if (names)
            found.Should().NotBeNull().And.Be((id, link.Contains("seed=1") ? "?seed=1" : string.Empty, (int?)null));
        else
            found.Should().BeNull();
    }
}
