using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>
/// SEC F2 (signed-in part): creating a simulation and saving its current version bind a parameter schema as JSON
/// elements, so their bodies are capped at 1 MiB like the run and check routes', with or without a length.
/// </summary>
public class SimulationBodyLimitTests
{
    // A parameter schema of many small elements: what costs the most memory to bind.
    private static readonly string Schema = "[" + string.Join(",", Enumerable.Repeat("1", 600_000)) + "]";

    [PostgresFact]
    public async Task CreatingASimulation_TakesAtMost1MiB()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var path = $"/api/workspaces/{await client.PersonalSlugAsync()}/simulations";
        var body = $$"""{"name":"Big","isPublic":false,"paramsSchema":{{Schema}}}""";

        (await SendAsync(client, HttpMethod.Post, path, body, chunked: false)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await SendAsync(client, HttpMethod.Post, path, body, chunked: true)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await client.CreateSimulationAsync(new { name = "Small", isPublic = false })).StatusCode.Should().Be(HttpStatusCode.Created);
    }

    [PostgresFact]
    public async Task SavingTheCurrentVersion_TakesAtMost1MiB()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var created = await client.CreateSimulationAsync(new { name = "Sim", isPublic = false });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var path = $"/api/simulations/{id}/current";
        var body = $$"""{"sourceCode":"def setup(sim):\n    pass\n","paramsSchema":{{Schema}}}""";

        (await SendAsync(client, HttpMethod.Put, path, body, chunked: false)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await SendAsync(client, HttpMethod.Put, path, body, chunked: true)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await client.PutAsJsonAsync(path, new { sourceCode = "def setup(sim):\n    pass\n" })).StatusCode.Should().Be(HttpStatusCode.NoContent);
    }

    private static async Task<HttpStatusCode> SendAsync(HttpClient client, HttpMethod method, string path, string body, bool chunked)
    {
        Encoding.UTF8.GetByteCount(body).Should().BeGreaterThan(1 << 20);
        using var request = new HttpRequestMessage(method, path)
        {
            Content = chunked
                ? new StreamContent(new UnseekableStream(Encoding.UTF8.GetBytes(body)))
                : new StringContent(body, Encoding.UTF8)
        };
        request.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        using var response = await client.SendAsync(request);
        return response.StatusCode;
    }

    private sealed class UnseekableStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }
}
