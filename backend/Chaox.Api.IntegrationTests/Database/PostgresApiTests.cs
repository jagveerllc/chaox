using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// The API on a real, freshly migrated database with only what it needs configured (no AI, no cloudrunner). Needs
/// <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class PostgresApiTests
{
    [PostgresFact]
    public async Task AFreshDatabase_ServesAFirstPersonAndTheirSimulations()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();

        var me = await client.GetFromJsonAsync<JsonElement>("/api/auth/me");
        me.GetProperty("sub").GetString().Should().Be(OidcTestTokens.DefaultSub);

        var personal = await client.PersonalSlugAsync();
        var created = await client.CreateSimulationAsync(new
        {
            name = "Bouncing ball",
            sourceCode = "def setup(ctx):\n    pass\n\ndef step(ctx, dt):\n    pass\n",
            isPublic = false
        });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var simulationId = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await client.PutAsJsonAsync($"/api/simulations/{simulationId}/info", new { name = "Bouncing balls", description = "v2" }))
            .IsSuccessStatusCode.Should().BeTrue();
        (await client.GetItemsAsync($"/api/workspaces/{personal}/simulations")).EnumerateArray()
            .Should().ContainSingle(s => s.GetProperty("name").GetString() == "Bouncing balls");

        (await client.GetAsync("/health/ready")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await factory.Database.ScalarAsync("SELECT count(*) FROM \"Users\"")).Should().Be(1);
    }
}
