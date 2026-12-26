using Chaox.Api.IntegrationTests.TestSupport;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>The API with only what it needs configured: no AI, no cloudrunner and no object storage.</summary>
public class DefaultSetupApiTests
{
    [PostgresFact]
    public async Task SimulationsCanBeCreatedListedAndUpdated()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();

        var created = await client.CreateSimulationAsync(new
        {
            name = "Bouncing ball",
            description = "first",
            sourceCode = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n",
            isPublic = false
        });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        var mine = await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations");
        mine.EnumerateArray().Select(s => s.GetProperty("id").GetGuid()).Should().Contain(id);

        (await client.PutAsJsonAsync($"/api/simulations/{id}/info", new { name = "Bouncing balls", description = "second" }))
            .IsSuccessStatusCode.Should().BeTrue();
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("name").GetString().Should().Be("Bouncing balls");
    }

    [PostgresFact]
    public async Task ASimulationKeepsTheGitHubFileItComesFrom_UntilItsDetailsAreSavedWithoutIt()
    {
        const string link = "https://github.com/owner/models/blob/main/ball.py";
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        async Task<string?> LinkOf(Guid id) =>
            (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}")).GetProperty("gitHubUrl").GetString();

        var created = await client.CreateSimulationAsync(
            new { name = "Ball", sourceCode = "def setup(sim):\n    pass\n", isPublic = false, gitHubUrl = link });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await LinkOf(id)).Should().Be(link);

        var refused = await client.PutAsJsonAsync(
            $"/api/simulations/{id}/info", new { name = "Ball", gitHubUrl = "https://example.com/ball.py" });
        refused.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").GetProperty("gitHubUrl")[0].GetString()
            .Should().Contain("https://github.com/owner/repository/blob/main/sim.py");
        (await LinkOf(id)).Should().Be(link);

        (await client.PutAsJsonAsync($"/api/simulations/{id}/info", new { name = "Ball" })).EnsureSuccessStatusCode();
        (await LinkOf(id)).Should().BeNull();
    }

    [PostgresFact]
    public async Task SimulationSourceOverTheLimit_IsA400()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        // 256 KiB + 1 byte of UTF-8.
        var source = "def setup(sim):\n    pass\n" + new string('#', 256 * 1024);

        var response = await client.CreateSimulationAsync(new { name = "big", sourceCode = source, isPublic = false });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("invalid-request");
        problem.GetProperty("errors").GetProperty("sourceCode")[0].GetString().Should().Contain("262,144 bytes");
    }

    [PostgresTheory]
    [InlineData("runs")]
    [InlineData("check")]
    public async Task ServerRunsAndChecks_WithoutACloudRunner_AreNotThere(string route)
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/{route}", new { kind = "quick" });

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("title").GetString().Should().Be("Server runs are disabled");
        problem.GetProperty("detail").GetString().Should().Contain("CloudRunner:BaseUrl");
    }

    [PostgresFact]
    public async Task SavingABrowserRun_WithoutStorage_IsNotThere()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        using var form = new MultipartFormDataContent { { new ByteArrayContent("{}"u8.ToArray()), "run.json", "run.json" } };

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", form);

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("detail").GetString().Should().Contain("Storage:Bucket");
    }

    [PostgresFact]
    public async Task AiAgentTurn_WithAiDisabled_IsAProblemBeforeStreaming()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();

        var response = await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/ai/turns", new
        {
            messages = new[] { new { role = "user", content = "A bouncing ball" } }
        });

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        response.Content.Headers.ContentType!.MediaType.Should().Be("application/problem+json");
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().EndWith("feature-disabled");
        problem.GetProperty("feature").GetString().Should().Be("ai");
    }
}
