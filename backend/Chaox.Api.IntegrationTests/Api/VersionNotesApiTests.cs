using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>Publishing with notes: <c>POST /api/simulations/{id}/versions</c> takes them, the versions carry them.</summary>
public class VersionNotesApiTests
{
    [PostgresFact]
    public async Task Publishing_StoresTheNotes_OnTheVersionItLocks()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(isPublic: true);

        var published = await client.PostAsJsonAsync($"/api/simulations/{simulation}/versions", new { notes = "  First cut.\r\nBoids flock.  " });
        published.StatusCode.Should().Be(HttpStatusCode.NoContent, await published.Content.ReadAsStringAsync());
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/versions", new { notes = "   " })).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/versions", new { })).EnsureSuccessStatusCode();

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        var versions = detail.GetProperty("versions").EnumerateArray().ToList();
        versions.Select(v => v.GetProperty("notes").ValueKind == JsonValueKind.Null ? null : v.GetProperty("notes").GetString())
            .Should().Equal("First cut.\nBoids flock.", null, null, null, null);
        versions.Select(v => v.GetProperty("isLocked").GetBoolean()).Should().Equal(true, true, true, true, false);
        var v1 = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/versions/{versions[0].GetProperty("id").GetString()}");
        v1.GetProperty("notes").GetString().Should().Be("First cut.\nBoids flock.");
    }

    [PostgresFact]
    public async Task NotesOverTheLimit_AreRefused_AndNothingIsPublished()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var refused = await client.PostAsJsonAsync($"/api/simulations/{simulation}/versions", new { notes = new string('n', 2001) });

        refused.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await refused.Content.ReadAsStringAsync()).Should().Contain("Notes may be at most 2000 characters.");
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        detail.GetProperty("versions").EnumerateArray().Select(v => v.GetProperty("isLocked").GetBoolean()).Should().Equal(false);
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/versions", new { notes = new string('n', 2000) }))
            .EnsureSuccessStatusCode();
    }
}
