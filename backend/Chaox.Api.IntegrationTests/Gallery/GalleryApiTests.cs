using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

/// <summary>
/// The gallery through the API, with in-memory storage: thumbnails (upload checks, who may set and see them, the headers
/// they are served with, replacing and deleting them) and the public list's filters (packages, data files) with paging.
/// </summary>
public class GalleryApiTests
{
    private static readonly byte[] Thumbnail = TestPng.Create(64, 40);

    internal static Task<HttpResponseMessage> PutThumbnailAsync(HttpClient client, Guid simulation, byte[] png) =>
        client.PutAsync($"/api/simulations/{simulation}/thumbnail",
            new ByteArrayContent(png) { Headers = { ContentType = new MediaTypeHeaderValue("image/png") } });

    private static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    /// <summary>The Cache-Control header's directives, in order (HttpClient reorders them as it parses the header).</summary>
    private static string CacheControl(HttpResponseMessage response) =>
        string.Join(", ", response.Headers.GetValues("Cache-Control").Single().Split(", ").Order(StringComparer.Ordinal));

    [PostgresFact]
    public async Task AThumbnail_IsStored_AndServedAsAnImage_WithCaching()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(isPublic: true);
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("thumbnail").ValueKind
            .Should().Be(JsonValueKind.Null);

        var put = await PutThumbnailAsync(client, simulation, Thumbnail);
        put.StatusCode.Should().Be(HttpStatusCode.OK, await put.Content.ReadAsStringAsync());
        var thumbnail = await put.Content.ReadFromJsonAsync<JsonElement>();
        var sha = Sha(Thumbnail);
        thumbnail.GetProperty("sha256").GetString().Should().Be(sha);
        var url = thumbnail.GetProperty("url").GetString()!;
        url.Should().Be($"/api/simulations/{simulation}/thumbnail?v={sha[..16]}");
        storage.Objects.Keys.Should().Equal($"s3://chaox/simulations/{simulation}/thumbnail/{sha}");
        storage.Objects.Values.Single().ContentType.Should().Be("image/png");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("thumbnail").GetProperty("url")
            .GetString().Should().Be(url);

        // Even a versioned thumbnail is checked again: who may open the simulation can change.
        var served = await factory.CreateClient().GetAsync(url);
        served.StatusCode.Should().Be(HttpStatusCode.OK);
        (await served.Content.ReadAsByteArrayAsync()).Should().Equal(Thumbnail);
        served.Content.Headers.ContentType!.MediaType.Should().Be("image/png");
        served.Headers.GetValues("X-Content-Type-Options").Should().Equal("nosniff");
        served.Headers.GetValues("Content-Security-Policy").Should().Equal("default-src 'none'; sandbox");
        served.Headers.ETag!.Tag.Should().Be($"\"{sha}\"");
        CacheControl(served).Should().Be("no-cache, private", "not the API's default no-store");
        served.Content.Headers.ContentDisposition.Should().BeNull();

        // Unversioned (or naming an older thumbnail): revalidated.
        foreach (var path in new[] { $"/api/simulations/{simulation}/thumbnail", $"/api/simulations/{simulation}/thumbnail?v=0000000000000000" })
        {
            var revalidated = await client.GetAsync(path);
            revalidated.StatusCode.Should().Be(HttpStatusCode.OK);
            CacheControl(revalidated).Should().Be("no-cache, private");
        }
        using var conditional = new HttpRequestMessage(HttpMethod.Get, url);
        conditional.Headers.TryAddWithoutValidation("If-None-Match", $"\"{sha}\"");
        var notModified = await client.SendAsync(conditional);
        notModified.StatusCode.Should().Be(HttpStatusCode.NotModified);
        (await notModified.Content.ReadAsByteArrayAsync()).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ReplacingTheThumbnail_DeletesTheOldOne_AndDeletingTheSimulationDeletesIt()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var other = TestPng.Create(32, 20, red: 0x22);

        (await PutThumbnailAsync(client, simulation, Thumbnail)).EnsureSuccessStatusCode();
        (await PutThumbnailAsync(client, simulation, Thumbnail)).EnsureSuccessStatusCode();
        storage.Objects.Should().HaveCount(1, "the same bytes again change nothing");
        // Storage lost it: the same thumbnail again stores it again.
        storage.Objects.Clear();
        (await client.GetAsync($"/api/simulations/{simulation}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await PutThumbnailAsync(client, simulation, Thumbnail)).EnsureSuccessStatusCode();
        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/thumbnail")).Should().Equal(Thumbnail);
        (await PutThumbnailAsync(client, simulation, other)).EnsureSuccessStatusCode();
        storage.Objects.Keys.Should().Equal($"s3://chaox/simulations/{simulation}/thumbnail/{Sha(other)}");
        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/thumbnail")).Should().Equal(other);

        await client.DeleteForGoodAsync(simulation);
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Should().BeEmpty();
    }

    public static TheoryData<string, byte[], string> Refused => new()
    {
        { "a GIF", "GIF89a"u8.ToArray().Concat(new byte[64]).ToArray(), "invalid-thumbnail" },
        { "HTML", "<!doctype html><script>alert(document.cookie)</script><p>hello there</p>"u8.ToArray(), "invalid-thumbnail" },
        { "too wide", TestPng.Create(1281, 2), "invalid-thumbnail" },
        { "too tall", TestPng.Create(2, 801), "invalid-thumbnail" },
        { "cut off", TestPng.Create(10, 10)[..^12], "invalid-thumbnail" },
        { "over 256 KB", TestPng.Noise(256 * 1024 + 1), "too-large" },
    };

    [PostgresTheory]
    [MemberData(nameof(Refused))]
    public async Task AnythingButASmallPng_IsRefused_WithoutTouchingStorage(string what, byte[] body, string type)
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var put = await PutThumbnailAsync(client, simulation, body);
        put.StatusCode.Should().Be(type == "too-large" ? HttpStatusCode.RequestEntityTooLarge : HttpStatusCode.BadRequest, what);
        (await put.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be(type, what);
        storage.Objects.Should().BeEmpty();
        (await client.GetAsync($"/api/simulations/{simulation}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ThePngAtTheCaps_IsFine_AndABodyWithoutLengthIsNot()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        (await PutThumbnailAsync(client, simulation, TestPng.Create(1280, 800))).StatusCode.Should().Be(HttpStatusCode.OK);
        (await PutThumbnailAsync(client, simulation, TestPng.Noise(256 * 1024))).StatusCode.Should().Be(HttpStatusCode.OK);

        using var chunked = new HttpRequestMessage(HttpMethod.Put, $"/api/simulations/{simulation}/thumbnail")
        {
            Content = new StreamContent(new NoLengthStream(Thumbnail))
        };
        chunked.Headers.TransferEncodingChunked = true;
        (await client.SendAsync(chunked)).StatusCode.Should().Be(HttpStatusCode.LengthRequired);
    }

    [PostgresFact]
    public async Task OnlyEditorsSetIt_AndOnlyReadersSeeIt()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        const string team = "lab";
        var closed = await CreateAsync(alice, team, isPublic: false);
        var open = await CreateAsync(alice, team, isPublic: true);
        (await PutThumbnailAsync(alice, closed, Thumbnail)).EnsureSuccessStatusCode();
        (await PutThumbnailAsync(alice, open, Thumbnail)).EnsureSuccessStatusCode();
        var other = TestPng.Create(8, 8);

        foreach (var outsider in new[] { bob, anonymous })
            (await outsider.GetAsync($"/api/simulations/{open}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound, "nothing is published");
        (await alice.PostAsJsonAsync($"/api/simulations/{open}/versions", new { thumbnail = Sha(Thumbnail) })).EnsureSuccessStatusCode();
        foreach (var reader in new[] { alice, vera, bob, anonymous })
            (await reader.GetAsync($"/api/simulations/{open}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.OK);
        var member = await vera.GetAsync($"/api/simulations/{closed}/thumbnail?v={Sha(Thumbnail)[..16]}");
        member.StatusCode.Should().Be(HttpStatusCode.OK, "a Viewer sees a private simulation's thumbnail");
        CacheControl(member).Should().Be("no-cache, private", "never in a shared cache");
        foreach (var outsider in new[] { bob, anonymous })
            (await outsider.GetAsync($"/api/simulations/{closed}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.GetAsync($"/api/simulations/{Guid.NewGuid()}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Setting it is for Editors: a Viewer gets 403, anyone else 404 (or 401 signed out), public or not.
        foreach (var simulation in new[] { closed, open })
        {
            (await PutThumbnailAsync(vera, simulation, other)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await PutThumbnailAsync(bob, simulation, other)).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await PutThumbnailAsync(anonymous, simulation, other)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
            (await vera.DeleteAsync($"/api/simulations/{simulation}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await bob.DeleteAsync($"/api/simulations/{simulation}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await alice.GetByteArrayAsync($"/api/simulations/{simulation}/thumbnail")).Should().Equal(Thumbnail);
        }

        // Only the key for this team reads its thumbnails. Setting one still needs an interactive sign-in.
        var personal = ApiKeyTests.KeyClient(factory, await ApiKeyTests.MakeKeyAsync(alice, "read"));
        (await personal.GetAsync($"/api/simulations/{closed}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var agent = ApiKeyTests.KeyClient(factory,
            await ApiKeyTests.MakeKeyAsync(alice, ["read", "run", "write"], null, team));
        (await agent.GetAsync($"/api/simulations/{closed}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await PutThumbnailAsync(agent, closed, other)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [PostgresFact]
    public async Task OpeningToEveryone_KeepsOnlyTheThumbnailTheAuthorWasShown()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var url = $"/api/simulations/{await client.CreateSimulationIdAsync()}";
        var id = Guid.Parse(url[^36..]);
        async Task<string?> ThumbnailAsync() =>
            (await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("thumbnail") is { ValueKind: JsonValueKind.Object } thumbnail
                ? thumbnail.GetProperty("sha256").GetString()
                : null;
        async Task VisibilityAsync(object body) =>
            (await client.PutAsJsonAsync($"{url}/visibility", body)).EnsureSuccessStatusCode();
        var other = TestPng.Create(32, 20);

        // Publishing inside the workspace opens it to nobody new.
        (await PutThumbnailAsync(client, id, Thumbnail)).EnsureSuccessStatusCode();
        (await client.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        (await ThumbnailAsync()).Should().Be(Sha(Thumbnail));

        // Nobody looked at it, or at an older one: it may show a draft, so it goes.
        await VisibilityAsync(new { isPublic = true });
        (await ThumbnailAsync()).Should().BeNull();
        storage.Objects.Should().BeEmpty();
        await VisibilityAsync(new { isPublic = false });
        (await PutThumbnailAsync(client, id, other)).EnsureSuccessStatusCode();
        await VisibilityAsync(new { isPublic = true, thumbnail = Sha(Thumbnail) });
        (await ThumbnailAsync()).Should().BeNull();

        // The author saw it: it stays, and later releases keep it.
        await VisibilityAsync(new { isPublic = false });
        (await PutThumbnailAsync(client, id, other)).EnsureSuccessStatusCode();
        await VisibilityAsync(new { isPublic = true, thumbnail = Sha(other) });
        (await client.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        (await ThumbnailAsync()).Should().Be(Sha(other));

        // One made for a private simulation doesn't replace what everyone sees by now.
        var automatic = await client.PutAsync($"{url}/thumbnail?expectedPublic=false",
            new ByteArrayContent(Thumbnail) { Headers = { ContentType = new MediaTypeHeaderValue("image/png") } });
        automatic.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await automatic.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("draft-conflict");
        (await ThumbnailAsync()).Should().Be(Sha(other));

        foreach (var _ in new[] { "removes it", "changes nothing" })
            (await client.DeleteAsync($"{url}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await ThumbnailAsync()).Should().BeNull();
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task WithoutStorage_ThereAreNoThumbnails()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        (await PutThumbnailAsync(client, simulation, Thumbnail)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/simulations/{simulation}/thumbnail")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task TheGallery_FiltersByPackagesAndDataFiles_OfTheLatestPublishedVersion_PageByPage()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var flock = await PublishedAsync(client, "import numpy as np\nimport networkx as nx\n");
        var queue = await PublishedAsync(client, "import simpy\nimport numpy as np\n", dataFile: "arrivals.csv");
        var plain = await PublishedAsync(client, "import math\n");
        var changed = await PublishedAsync(client, "from scipy import integrate\n");
        // The editable version imports numpy now, but the gallery shows (and filters by) the published one.
        (await client.PutAsJsonAsync($"/api/simulations/{changed}/current", new { sourceCode = "import numpy as np\n" })).EnsureSuccessStatusCode();
        var draft = await client.CreateSimulationIdAsync("import numpy as np\n", isPublic: true);
        (await PutThumbnailAsync(client, flock, Thumbnail)).EnsureSuccessStatusCode();

        Task<Guid[]> Gallery(string query = "") => client.GetIdsAsync($"/api/simulations{query}");

        (await Gallery()).Should().Equal([changed, plain, queue, flock], "newest first, and the never-published draft isn't there");
        (await Gallery("?packages=numpy")).Should().Equal(queue, flock);
        (await Gallery("?packages=numpy,networkx")).Should().Equal([flock], "every package named");
        (await Gallery("?packages=numpy&packages=simpy")).Should().Equal(queue);
        (await Gallery("?packages=scipy")).Should().Equal(changed);
        (await Gallery("?packages=pandas")).Should().BeEmpty();
        (await Gallery("?hasDataFiles=true")).Should().Equal(queue);
        (await Gallery("?hasDataFiles=false")).Should().Equal(changed, plain, flock);
        (await Gallery("?packages=numpy&hasDataFiles=false")).Should().Equal(flock);
        (await Gallery("?packages=numpy&limit=1")).Should().Equal(queue);
        (await client.GetIdsOneByOneAsync("/api/simulations?packages=numpy")).Should().Equal(queue, flock);
        (await Gallery()).Should().NotContain(draft);

        var summary = (await client.GetItemsAsync("/api/simulations?packages=numpy")).EnumerateArray().ToList();
        summary[0].GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Equal("numpy", "simpy");
        summary[0].GetProperty("hasDataFiles").GetBoolean().Should().BeTrue();
        summary[0].GetProperty("thumbnail").ValueKind.Should().Be(JsonValueKind.Null);
        summary[1].GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Equal("numpy", "networkx");
        summary[1].GetProperty("hasDataFiles").GetBoolean().Should().BeFalse();
        summary[1].GetProperty("thumbnail").GetProperty("sha256").GetString().Should().Be(Sha(Thumbnail));

        // A workspace's list carries the same fields, for its drafts too (their editable version).
        var mine = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations"))
            .EnumerateArray().Single(s => s.GetProperty("id").GetGuid() == draft);
        mine.GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Equal("numpy");

        foreach (var bad in new[] { "?packages=torch", "?packages=numpy,Numpy", "?hasDataFiles=maybe" })
            (await client.GetAsync($"/api/simulations{bad}")).StatusCode.Should().Be(HttpStatusCode.BadRequest, bad);
    }

    [PostgresFact]
    public async Task AWorkspaceList_FiltersLikeTheGallery_ByTheVersionEachShows()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var flock = await PublishedAsync(client, "import numpy as np\nimport networkx as nx\n");
        var queue = await PublishedAsync(client, "import simpy\nimport numpy as np\n", dataFile: "arrivals.csv");
        // Drafts and private ones are the workspace's too: a draft is filtered by its editable version.
        var draft = await client.CreateSimulationIdAsync("import numpy as np\nimport pandas as pd\n");
        (await DataFilesApiTests.PutAsync(client, draft, "rows.csv", "a\n1\n"u8.ToArray())).EnsureSuccessStatusCode();
        await Task.Delay(5);
        var changed = await PublishedAsync(client, "from scipy import integrate\n");
        (await client.PutAsJsonAsync($"/api/simulations/{changed}/current", new { sourceCode = "import numpy as np\n" })).EnsureSuccessStatusCode();

        Task<Guid[]> Mine(string query = "") => client.GetIdsAsync($"/api/workspaces/{slug}/simulations{query}");

        (await Mine()).Should().Equal(changed, draft, queue, flock);
        (await Mine("?packages=numpy")).Should().Equal(draft, queue, flock);
        (await Mine("?packages=numpy,pandas")).Should().Equal(draft);
        (await Mine("?packages=numpy&packages=simpy")).Should().Equal(queue);
        (await Mine("?packages=scipy")).Should().Equal([changed], "its published version, not its draft");
        (await Mine("?hasDataFiles=true")).Should().Equal(draft, queue);
        (await Mine("?hasDataFiles=false&packages=numpy")).Should().Equal(flock);
        (await client.GetIdsOneByOneAsync($"/api/workspaces/{slug}/simulations?packages=numpy")).Should().Equal(draft, queue, flock);
        (await Mine("?packages=mesa")).Should().BeEmpty();

        var time = (await client.GetFromJsonAsync<JsonElement>($"/api/workspaces/{slug}/simulations?limit=1")).GetProperty("nextCursor").GetString();
        foreach (var bad in new[]
                 {
                     "?packages=torch", "?packages=numpy,Numpy", "?hasDataFiles=maybe", "?cursor=x",
                     $"?sort=forks&cursor={time}", $"?sort=updated&cursor={time}"
                 })
            (await client.GetAsync($"/api/workspaces/{slug}/simulations{bad}")).StatusCode.Should().Be(HttpStatusCode.BadRequest, bad);
    }

    [PostgresFact]
    public async Task TheGallery_IsSearchedByNameAndDescription_AndSorted()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var flock = await NamedAsync(client, "Flocking birds", "Boids that align, cohere and separate.");
        var queue = await NamedAsync(client, "Bank queue", "Tellers and customers, with SimPy.");
        var epidemic = await NamedAsync(client, "Epidemic", "An SIR model of a flock of sheep.");
        // The flock is forked twice and its code changes after the others': most forked, and most recently updated.
        (await client.PostAsync($"/api/simulations/{flock}/fork", null)).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{flock}/fork", null)).EnsureSuccessStatusCode();
        (await client.PutAsJsonAsync($"/api/simulations/{flock}/current", new { sourceCode = "import math\n" })).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{flock}/versions", null)).EnsureSuccessStatusCode();
        // A draft's saves don't move a card up the gallery: only published code is shown there.
        await Task.Delay(5);
        (await client.PutAsJsonAsync($"/api/simulations/{queue}/current", new { sourceCode = "import random\n" })).EnsureSuccessStatusCode();

        Task<Guid[]> Gallery(string query = "") => client.GetIdsAsync($"/api/simulations{query}");

        (await Gallery()).Should().Equal(epidemic, queue, flock);
        (await Gallery("?q=flock")).Should().Equal([epidemic, flock], "the name, or the description");
        (await Gallery("?q=FLOCK%20sheep")).Should().Equal([epidemic], "every word, in any case");
        (await Gallery("?q=%20%20")).Should().Equal(epidemic, queue, flock);
        (await Gallery("?q=whales")).Should().BeEmpty();
        (await Gallery("?q=a%25")).Should().BeEmpty("% is a character, not a wildcard");
        (await Gallery("?sort=forks")).Should().Equal(flock, epidemic, queue);
        (await Gallery("?sort=FORKS&q=flock")).Should().Equal(flock, epidemic);
        (await Gallery("?sort=updated")).Should().Equal(flock, epidemic, queue);
        foreach (var sort in new[] { "newest", "updated", "forks" })
            (await client.GetIdsOneByOneAsync($"/api/simulations?sort={sort}")).Should().Equal(await Gallery($"?sort={sort}"));

        var card = (await client.GetItemsAsync("/api/simulations?sort=forks")).EnumerateArray().First();
        card.GetProperty("description").GetString().Should().Be("Boids that align, cohere and separate.");
        card.GetProperty("forkCount").GetInt32().Should().Be(2);
        card.GetProperty("updatedAtUtc").GetDateTime().Should().BeAfter(card.GetProperty("createdAtUtc").GetDateTime());
        var author = card.GetProperty("author");
        author.GetProperty("kind").GetString().Should().Be("person");
        author.GetProperty("handle").GetString().Should().Be(await client.PersonalSlugAsync());

        // A workspace's own list counts its drafts' saves, and searches its private simulations too.
        var slug = await client.PersonalSlugAsync();
        Task<Guid[]> Mine(string query) => client.GetIdsAsync($"/api/workspaces/{slug}/simulations{query}");
        (await Mine("?sort=updated&q=bank")).Should().Equal(queue);
        (await Mine("?sort=updated")).First().Should().Be(queue, "its draft was saved last");
        (await Mine("?sort=forks")).First().Should().Be(flock);

        foreach (var bad in new[] { "?sort=popular", $"?q={new string('a', 201)}" })
        {
            (await client.GetAsync($"/api/simulations{bad}")).StatusCode.Should().Be(HttpStatusCode.BadRequest, bad);
            (await client.GetAsync($"/api/workspaces/{slug}/simulations{bad}")).StatusCode.Should().Be(HttpStatusCode.BadRequest, bad);
        }
    }

    [PostgresFact]
    public async Task ASimulationsPage_NamesItsAuthor_ItsForks_AndWhatItWasForkedFrom()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var source = await NamedAsync(client, "Original", "The first one.");
        var fork = (await (await client.PostAsync($"/api/simulations/{source}/fork", null)).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("id").GetGuid();

        var original = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{source}");
        original.GetProperty("forkCount").GetInt32().Should().Be(1);
        original.GetProperty("forkedFrom").ValueKind.Should().Be(JsonValueKind.Null);
        original.GetProperty("author").GetProperty("handle").GetString().Should().Be(await client.PersonalSlugAsync());
        original.GetProperty("author").GetProperty("name").ValueKind.Should().Be(JsonValueKind.Null, "the name they signed up with is nobody's business");

        var copy = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{fork}");
        copy.GetProperty("forkCount").GetInt32().Should().Be(0);
        copy.GetProperty("forkedFrom").GetProperty("id").GetGuid().Should().Be(source);
        copy.GetProperty("forkedFrom").GetProperty("name").GetString().Should().Be("Original");

        // Once the original is gone, the copy says nothing of it.
        (await client.DeleteAsync($"/api/simulations/{source}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{fork}")).GetProperty("forkedFrom").ValueKind
            .Should().Be(JsonValueKind.Null);
    }

    /// <summary>A public simulation with this name and description and one published version.</summary>
    internal static async Task<Guid> NamedAsync(HttpClient client, string name, string description)
    {
        var created = await client.CreateSimulationAsync(new { name, description, sourceCode = "import math\n", isPublic = true });
        created.EnsureSuccessStatusCode();
        var simulation = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        await Task.Delay(5);
        return simulation;
    }

    [PostgresFact]
    public async Task AnAuthorsPublicSimulations_AreTheGalleryFilteredByTheirProfile()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var queue = await PublishedAsync(client, "import simpy\nimport numpy as np\n", dataFile: "arrivals.csv");
        var plain = await PublishedAsync(client, "import math\n");
        await client.CreateSimulationIdAsync("import numpy as np\n"); // private: not listed
        await client.CreateSimulationIdAsync("hidden-draft", isPublic: true);
        (await PutThumbnailAsync(client, queue, Thumbnail)).EnsureSuccessStatusCode();
        await PublishedAsync(factory.SignedIn("user|bob"), "import math\n");
        var author = TestProfiles.IdOf(await client.PersonalSlugAsync());

        var listed = (await factory.Anonymous().GetItemsAsync($"/api/simulations?author={author}")).EnumerateArray().ToList();

        listed.Select(s => s.GetProperty("id").GetGuid()).Should().Equal(plain, queue);
        listed[1].GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Equal("numpy", "simpy");
        listed[1].GetProperty("hasDataFiles").GetBoolean().Should().BeTrue();
        listed[1].GetProperty("thumbnail").GetProperty("sha256").GetString().Should().Be(Sha(Thumbnail));
        listed[0].GetProperty("packages").GetArrayLength().Should().Be(0);
        listed[0].GetProperty("hasDataFiles").GetBoolean().Should().BeFalse();
        listed[0].GetProperty("thumbnail").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [PostgresFact]
    public async Task TheExamplesANewSimulationStartsFrom_AreThereForAnyone_WithTheirCode()
    {
        await using var factory = new ChaoxApiFactory();

        var examples = (await factory.Anonymous().GetFromJsonAsync<JsonElement>("/api/simulations/examples")).EnumerateArray().ToList();

        var boids = examples.Single(e => e.GetProperty("id").GetString() == "boids");
        boids.GetProperty("title").GetString().Should().Be("Boids flocking");
        boids.GetProperty("description").GetString().Should().NotContain("\n");
        boids.GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Contain("numpy");
        boids.GetProperty("code").GetString().Should().Contain("def step(sim, dt)");
    }

    /// <summary>A public simulation with one published version of <paramref name="source"/> (and a data file).</summary>
    internal static async Task<Guid> PublishedAsync(HttpClient client, string source, string? dataFile = null)
    {
        var simulation = await client.CreateSimulationIdAsync(source, isPublic: true);
        if (dataFile is not null)
            (await DataFilesApiTests.PutAsync(client, simulation, dataFile, "t,n\n0,1\n"u8.ToArray())).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        // Creation times are the list's order.
        await Task.Delay(5);
        return simulation;
    }

    private static async Task<Guid> CreateAsync(HttpClient client, string slug, bool isPublic) =>
        (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name = "Gallery", isPublic }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

    /// <summary>A body without a length, so the request is chunked.</summary>
    private sealed class NoLengthStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }
}
