using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Gallery;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// The gallery on a real PostgreSQL: the list's filters (and <c>list_simulations</c>' over <c>/mcp</c>) translate to SQL.
/// Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class GalleryPostgresTests
{
    [PostgresFact]
    public async Task SameWorkspaceForkFitsTheNameLimitWithoutSplittingASurrogatePair()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var prefix = new string('a', 192);
        var name = prefix + "🦋abcdef";
        var created = await client.CreateSimulationAsync(new { name, sourceCode = "original = 1" });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        (await client.PutAsJsonAsync($"/api/simulations/{id}/readme", new { readme = "# How it flies" })).EnsureSuccessStatusCode();

        var fork = await client.PostAsync($"/api/simulations/{id}/fork", null);
        fork.EnsureSuccessStatusCode();
        var copy = await client.GetFromJsonAsync<JsonElement>(fork.Headers.Location);
        copy.GetProperty("name").GetString().Should().Be(prefix + " (Copy)");
        copy.GetProperty("currentSourceCode").GetString().Should().Be("original = 1");
        copy.GetProperty("readme").GetString().Should().Be("# How it flies");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}")).GetProperty("name").GetString().Should().Be(name);
    }

    [PostgresFact]
    public async Task TheGalleryFilters_RunInSql()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var flock = await GalleryApiTests.PublishedAsync(client, "import numpy as np\nimport networkx as nx\n");
        var queue = await GalleryApiTests.PublishedAsync(client, "import simpy\nimport numpy as np\n", dataFile: "arrivals.csv");
        var plain = await GalleryApiTests.PublishedAsync(client, "import math\n");
        (await client.PutAsJsonAsync($"/api/simulations/{plain}/current", new { sourceCode = "import numpy as np\n" })).EnsureSuccessStatusCode();
        (await GalleryApiTests.PutThumbnailAsync(client, flock, TestPng.Create(16, 10))).EnsureSuccessStatusCode();

        Task<Guid[]> Gallery(string query = "") => client.GetIdsAsync($"/api/simulations{query}");

        (await Gallery()).Should().Equal(plain, queue, flock);
        (await Gallery("?packages=numpy")).Should().Equal(queue, flock);
        (await Gallery("?packages=numpy,networkx")).Should().Equal(flock);
        (await Gallery("?hasDataFiles=true")).Should().Equal(queue);
        (await Gallery("?hasDataFiles=false&packages=numpy")).Should().Equal(flock);
        (await client.GetIdsOneByOneAsync("/api/simulations?packages=numpy")).Should().Equal(queue, flock);
        var first = (await client.GetItemsAsync("/api/simulations?packages=networkx")).EnumerateArray().Single();
        first.GetProperty("packages").EnumerateArray().Select(p => p.GetString()).Should().Equal("numpy", "networkx");
        first.GetProperty("thumbnail").GetProperty("url").GetString().Should().StartWith($"/api/simulations/{flock}/thumbnail?v=");
        first.GetProperty("versionCount").GetInt32().Should().Be(1, "only the locked version is public");
        var mine = (await client.GetItemsAsync(
            $"/api/workspaces/{await client.PersonalSlugAsync()}/simulations?packages=networkx")).EnumerateArray().Single();
        mine.GetProperty("versionCount").GetInt32().Should().Be(2, "workspace cards include the draft");
        mine.GetProperty("publishedVersionCount").GetInt32().Should().Be(1);
        mine.GetProperty("thumbnail").GetProperty("url").GetString().Should().StartWith($"/api/simulations/{flock}/thumbnail?v=");
        (await factory.Database.TextAsync($"SELECT \"ThumbnailSha256\" FROM \"Simulations\" WHERE \"Id\" = '{flock}'")).Should().HaveLength(64);

        // A workspace's list filters the same way, by the version each card shows (a draft by its editable one).
        var draft = await client.CreateSimulationIdAsync("import numpy as np\nimport pandas as pd\n");
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{draft}");
        detail.GetProperty("readme").GetString().Should().BeEmpty("editor hints must never be published as content");
        var newCard = (await client.GetItemsAsync(
            $"/api/workspaces/{await client.PersonalSlugAsync()}/simulations?packages=pandas")).EnumerateArray().Single();
        newCard.GetProperty("publishedVersionCount").GetInt32().Should().Be(0);
        var slug = await client.PersonalSlugAsync();
        Task<Guid[]> Mine(string query) => client.GetIdsAsync($"/api/workspaces/{slug}/simulations{query}");
        (await Mine("?packages=numpy")).Should().Equal(draft, queue, flock);
        (await Mine("?packages=pandas&hasDataFiles=false")).Should().Equal(draft);
        (await Mine("?hasDataFiles=true&limit=1")).Should().Equal(queue);

        // Search, sort, fork counts and authors translate to SQL too.
        var birds = await GalleryApiTests.NamedAsync(client, "Flocking birds", "Boids, 100% of them_");
        (await client.PostAsync($"/api/simulations/{queue}/fork", null)).EnsureSuccessStatusCode();
        (await Gallery("?q=BOIDS%20100%25")).Should().Equal(birds);
        (await Gallery("?q=_")).Should().Equal([birds], "_ is a character, not a wildcard");
        (await Gallery("?q=birds%20whales")).Should().BeEmpty();
        (await Gallery("?sort=forks")).Should().Equal(queue, birds, plain, flock);
        (await client.PutAsJsonAsync($"/api/simulations/{flock}/current", new { sourceCode = "import numpy as np\nimport math\n" }))
            .EnsureSuccessStatusCode();
        (await Gallery("?sort=updated")).First().Should().Be(birds, "the gallery orders by published code");
        (await Mine("?sort=updated")).First().Should().Be(flock, "a workspace's list counts its drafts");
        foreach (var list in new[] { "/api/simulations", $"/api/workspaces/{await client.PersonalSlugAsync()}/simulations" })
            foreach (var sort in new[] { "newest", "updated", "forks" })
                (await client.GetIdsOneByOneAsync($"{list}?sort={sort}")).Should().Equal(await client.GetIdsAsync($"{list}?sort={sort}"), $"{list} by {sort}");
        var card = (await client.GetItemsAsync("/api/simulations?sort=forks")).EnumerateArray().First();
        card.GetProperty("forkCount").GetInt32().Should().Be(1);
        card.GetProperty("author").GetProperty("kind").GetString().Should().Be("person");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{queue}")).GetProperty("forkCount").GetInt32().Should().Be(1);

        // So does the Deleted list, and what is on it leaves the others.
        foreach (var gone in new[] { queue, birds })
            (await client.DeleteAsync($"/api/simulations/{gone}")).EnsureSuccessStatusCode();
        (await client.GetIdsOneByOneAsync($"/api/workspaces/{slug}/simulations/deleted")).Should().Equal(birds, queue);
        (await Gallery("?sort=forks")).Should().Equal(plain, flock);
    }
}
