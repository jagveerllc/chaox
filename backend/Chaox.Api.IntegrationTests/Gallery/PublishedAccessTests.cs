using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

public class PublishedAccessTests
{
    [PostgresFact]
    public async Task PublicReadsAndForksUseOnlyReleasedCodeAndTheCorrespondingFiles()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var editor = factory.SignedIn("user|editor");
        var reader = factory.SignedIn("user|reader");
        var anonymous = factory.Anonymous();
        var simulation = await editor.CreateSimulationIdAsync("first=1", isPublic: true);
        var url = $"/api/simulations/{simulation}";
        (await anonymous.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await reader.PostAsync($"{url}/fork", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);

        async Task SaveAsync(string source, string file)
        {
            (await editor.PutAsJsonAsync($"{url}/current", new { sourceCode = source, runtimeVersion = source })).EnsureSuccessStatusCode();
            (await DataFilesApiTests.PutAsync(editor, simulation, file, "text"u8.ToArray())).EnsureSuccessStatusCode();
        }
        (await DataFilesApiTests.PutAsync(editor, simulation, "one.csv", "one"u8.ToArray())).EnsureSuccessStatusCode();
        (await editor.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        await SaveAsync("second", "two.csv");
        (await editor.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        await SaveAsync("private", "draft.csv");
        var draft = await editor.GetFromJsonAsync<JsonElement>(url);
        var draftId = draft.GetProperty("currentVersionId").GetGuid();
        var releaseId = draft.GetProperty("versions")[1].GetProperty("id").GetGuid();

        foreach (var outsider in new[] { anonymous, reader })
        {
            var view = await outsider.GetFromJsonAsync<JsonElement>(url);
            view.GetProperty("currentVersionId").GetGuid().Should().Be(releaseId);
            view.GetProperty("currentSourceCode").GetString().Should().Be("second");
            view.GetProperty("currentRuntimeVersion").GetString().Should().Be("second");
            view.GetProperty("versions").GetArrayLength().Should().Be(2);
            view.GetRawText().Should().NotContain("private").And.NotContain("draft.csv").And.NotContain(draftId.ToString());
            (await outsider.GetAsync($"{url}/versions/{draftId}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await outsider.GetAsync($"{url}/versions/{releaseId}")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await outsider.GetAsync($"{url}/data/draft.csv?version=3")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        foreach (var caller in new[] { editor, reader })
        {
            foreach (var version in new[] { -1, 0, 3, 99 })
                (await caller.PostAsJsonAsync($"{url}/fork", new { version })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        var fork = await reader.PostAsJsonAsync($"{url}/fork", new { version = 1 });
        fork.StatusCode.Should().Be(HttpStatusCode.Created);
        var forkId = (await fork.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var copy = await reader.GetFromJsonAsync<JsonElement>($"/api/simulations/{forkId}");
        copy.GetProperty("currentSourceCode").GetString().Should().Be("first=1");
        copy.GetProperty("isPublic").GetBoolean().Should().BeFalse();
        copy.GetProperty("versions")[0].GetProperty("dataFiles").GetArrayLength().Should().Be(1);
        (await reader.GetByteArrayAsync($"/api/simulations/{forkId}/data/one.csv")).Should().Equal("one"u8.ToArray());
    }

    [PostgresFact]
    public async Task SaveAndPublishGuardThePreviewedDraftIncludingItsFilesAndAudience()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync("original", isPublic: true);
        var url = $"/api/simulations/{simulation}";
        var initial = await client.GetFromJsonAsync<JsonElement>(url);
        var revision = initial.GetProperty("draftRevision").GetString();
        async Task Conflict(Task<HttpResponseMessage> request)
        {
            var result = await request;
            result.StatusCode.Should().Be(HttpStatusCode.Conflict);
            (await result.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("draft-conflict");
        }
        var save = await client.PutAsJsonAsync($"{url}/current", new { sourceCode = "changed", expectedRevision = revision });
        save.StatusCode.Should().Be(HttpStatusCode.NoContent);
        var current = save.Headers.GetValues("X-Chaox-Revision").Single();
        current.Should().NotBe(revision);
        await Conflict(client.PutAsJsonAsync($"{url}/current", new { sourceCode = "lost", expectedRevision = revision }));
        await Conflict(client.PostAsJsonAsync($"{url}/versions", new { expectedRevision = revision }));
        await Conflict(client.PostAsJsonAsync($"{url}/versions", new { expectedRevision = current, expectedPublic = false }));
        (await DataFilesApiTests.PutAsync(client, simulation, "f.csv", "one"u8.ToArray())).EnsureSuccessStatusCode();
        await Conflict(client.PostAsJsonAsync($"{url}/versions", new { expectedRevision = current, expectedFiles = new { } }));
        var files = new Dictionary<string, string> { ["f.csv"] = DataFilesApiTests.Sha("one"u8.ToArray()) };
        var publish = await client.PostAsJsonAsync($"{url}/versions",
            new { expectedRevision = current, expectedFiles = files, expectedPublic = true });
        publish.EnsureSuccessStatusCode();
        var next = publish.Headers.GetValues("X-Chaox-Revision").Single();
        next.Should().NotBe(current, "the new draft has a different ID even with identical code");
        await Conflict(client.PutAsJsonAsync($"{url}/current", new { sourceCode = "old", expectedRevision = current }));
        var final = await client.GetFromJsonAsync<JsonElement>(url);
        final.GetProperty("currentSourceCode").GetString().Should().Be("changed");
        final.GetProperty("versions").GetArrayLength().Should().Be(2);
        final.GetProperty("draftRevision").GetString().Should().Be(next);
        // A client chaining publish and save must not overwrite another editor between the two.
        (await client.PutAsJsonAsync($"{url}/current", new { sourceCode = "another", expectedRevision = next }))
            .EnsureSuccessStatusCode();
        await Conflict(client.PutAsJsonAsync($"{url}/current", new { sourceCode = "lost", expectedRevision = next }));
        (await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("currentSourceCode").GetString().Should().Be("another");
    }

    [PostgresFact]
    public async Task PublishingChoosesTheAudienceAndWhichEarlierVersionsItSees()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var editor = factory.SignedIn("user|editor");
        var anonymous = factory.Anonymous();
        var url = $"/api/simulations/{await editor.CreateSimulationIdAsync("first")}";
        async Task PublishAsync(string source, object body)
        {
            (await editor.PutAsJsonAsync($"{url}/current", new { sourceCode = source })).EnsureSuccessStatusCode();
            (await editor.PostAsJsonAsync($"{url}/versions", body)).EnsureSuccessStatusCode();
        }
        async Task<int[]> VisibleAsync() =>
            (await anonymous.GetFromJsonAsync<JsonElement>(url)).GetProperty("versions").EnumerateArray()
            .Select(v => v.GetProperty("versionNumber").GetInt32()).ToArray();

        await PublishAsync("first", new { });
        await PublishAsync("second", new { });
        (await anonymous.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.NotFound, "leaving the audience out keeps it");
        await PublishAsync("third", new { expectedPublic = false, isPublic = true, hideEarlier = true });
        (await VisibleAsync()).Should().Equal(3);

        // The workspace keeps the earlier ones, and can publish them again.
        var mine = (await editor.GetFromJsonAsync<JsonElement>(url)).GetProperty("versions").EnumerateArray().ToList();
        mine.Should().HaveCount(4);
        var second = mine.Single(v => v.GetProperty("versionNumber").GetInt32() == 2).GetProperty("id").GetGuid();
        (await editor.PostAsJsonAsync($"{url}/versions/{second}/publish", new { expectedPublic = true })).EnsureSuccessStatusCode();
        (await VisibleAsync()).Should().BeEquivalentTo([2, 3]);

        await PublishAsync("fourth", new { expectedPublic = true, isPublic = false });
        (await anonymous.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task HidingAPublishedVersionClosesItToEveryoneOutsideTheWorkspace()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var editor = factory.SignedIn("user|editor");
        var reader = factory.SignedIn("user|reader");
        var url = $"/api/simulations/{await editor.CreateSimulationIdAsync("first", isPublic: true)}";
        (await editor.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        (await editor.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        var versions = (await editor.GetFromJsonAsync<JsonElement>(url)).GetProperty("versions").EnumerateArray()
            .ToDictionary(v => v.GetProperty("versionNumber").GetInt32(), v => v.GetProperty("id").GetGuid());

        (await reader.PostAsync($"{url}/versions/{versions[1]}/hide", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await reader.GetAsync($"{url}/versions/{versions[1]}")).StatusCode.Should().Be(HttpStatusCode.OK);
        foreach (var _ in new[] { "hides it", "changes nothing" })
            (await editor.PostAsync($"{url}/versions/{versions[1]}/hide", null)).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await reader.GetAsync($"{url}/versions/{versions[1]}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await reader.PostAsJsonAsync($"{url}/fork", new { version = 1 })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await editor.GetAsync($"{url}/versions/{versions[1]}")).StatusCode.Should().Be(HttpStatusCode.OK);

        // The draft was never published. Without a published version nobody else can open the simulation.
        foreach (var unknown in new[] { versions[3], Guid.NewGuid() })
            (await editor.PostAsync($"{url}/versions/{unknown}/hide", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await editor.PostAsync($"{url}/versions/{versions[2]}/hide", null)).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await reader.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ConcurrentSaveAndPublishOnlyOneCanWinOnTheSameRevision()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var editor = factory.CreateClient();
        var second = factory.CreateClient();
        var id = await editor.CreateSimulationIdAsync("original");
        var url = $"/api/simulations/{id}";
        var revision = (await editor.GetFromJsonAsync<JsonElement>(url)).GetProperty("draftRevision").GetString();
        var result = await Task.WhenAll(
            editor.PutAsJsonAsync($"{url}/current", new { sourceCode = "changed", expectedRevision = revision }),
            second.PostAsJsonAsync($"{url}/versions", new { expectedRevision = revision }));
        result.Select(r => r.StatusCode).Should().BeEquivalentTo([HttpStatusCode.NoContent, HttpStatusCode.Conflict]);
        var final = await editor.GetFromJsonAsync<JsonElement>(url);
        final.GetProperty("currentSourceCode").GetString().Should().Be(result[0].IsSuccessStatusCode ? "changed" : "original");
        final.GetProperty("versions").GetArrayLength().Should().Be(result[0].IsSuccessStatusCode ? 1 : 2);
    }
}
