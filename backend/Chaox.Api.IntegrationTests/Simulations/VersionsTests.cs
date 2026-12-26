using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Simulations;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Simulations;

/// <summary>A simulation can have many versions with a lot of code each, and anyone can open a public one.</summary>
public class VersionsTests
{
    [PostgresFact]
    public async Task ASimulation_IsReadWithoutTheCodeOfItsVersions()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync("k = 1", isPublic: true);
        (await client.PostAsync($"/api/simulations/{id}/versions", null)).EnsureSuccessStatusCode();
        (await client.PutAsJsonAsync($"/api/simulations/{id}/current", new { sourceCode = "k = 2" })).EnsureSuccessStatusCode();

        using (var scope = factory.Services.CreateScope())
        {
            var simulations = scope.ServiceProvider.GetRequiredService<ISimulationRepository>();
            var read = (await simulations.GetByIdAsync(id))!;
            read.Versions.Should().HaveCount(2).And.OnlyContain(v => v.Code == null);
            var published = read.Versions.Single(v => v.IsPublished);
            published.Invoking(v => v.SourceCode).Should().Throw<InvalidOperationException>("nobody takes missing code for empty code");

            await simulations.LoadCodeAsync(published);

            published.SourceCode.Should().Be("k = 1");
            read.GetCurrentVersion().Code.Should().BeNull();
        }

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentSourceCode").GetString().Should().Be("k = 2");
        var first = detail.GetProperty("versions")[0].GetProperty("id").GetGuid();
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}/versions/{first}"))
            .GetProperty("sourceCode").GetString().Should().Be("k = 1");
    }

    [PostgresFact]
    public async Task AReadmeThatSomebodyElseSavedMeanwhile_IsNotOverwritten()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var address = $"/api/simulations/{await client.CreateSimulationIdAsync()}/readme";
        (await client.PutAsJsonAsync(address, new { readme = "Theirs", expectedReadme = "" })).EnsureSuccessStatusCode();

        var mine = await client.PutAsJsonAsync(address, new { readme = "Mine", expectedReadme = "" });

        mine.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await mine.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("draft-conflict");
        (await client.PutAsJsonAsync(address, new { readme = "Mine", expectedReadme = "Theirs" })).EnsureSuccessStatusCode();
    }

    [PostgresFact]
    public async Task Saves_AreRateLimited()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync();

        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 60; i++)
            statuses.Add((await client.PutAsJsonAsync($"/api/simulations/{id}/readme", new { readme = $"{i}" })).StatusCode);

        statuses.Take(59).Should().OnlyContain(s => s == HttpStatusCode.NoContent);
        statuses[59].Should().Be(HttpStatusCode.TooManyRequests);
        (await client.PostAsync($"/api/simulations/{id}/versions", null)).StatusCode.Should().Be(HttpStatusCode.TooManyRequests, "publishing counts with it");
    }
}
