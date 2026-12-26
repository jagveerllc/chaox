using Chaox.Api.IntegrationTests.TestSupport;
using System.Net;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>Which routes exist. Members, invitations, usage and billing are Accounts' and have none here.</summary>
public class EndpointMappingTests
{
    [PostgresFact]
    public async Task TheApisRoutes_AreMapped_AndNothingOfAccounts()
    {
        await using var factory = new ChaoxApiFactory();

        var routes = Routes(factory);

        routes.Should().Contain([
            "GET /api/config", "GET /api/auth/me", "GET /api/workspaces/", "POST /api/workspaces/{slug}/simulations",
            "POST /api/workspaces/{slug}/ai/turns", "POST /api/workspaces/{slug}/check",
            "POST /api/simulations/{simulationId:guid}/runs", "GET /api/simulations/{simulationId:guid}/runs",
            "POST /api/simulations/{simulationId:guid}/runs/upload", "POST /api/simulations/{simulationId:guid}/check",
            "GET /api/runs/{runId:guid}/", "DELETE /api/runs/{runId:guid}/", "POST /api/runs/{runId:guid}/cancel",
            "GET /api/runs/{runId:guid}/files/{**path}", "POST /api/runs/{runId:guid}/callback",
            "ANY /health/live", "ANY /health/ready"]);
        routes.Should().NotContain(r => r.Contains("/invitations") || r.Contains("/members") || r.EndsWith("{slug}/usage") || r.Contains("/billing"));
    }

    [PostgresFact]
    public async Task TheOpenApiDocument_Generates_InDevelopmentOnly()
    {
        await using var factory = new ChaoxApiFactory();
        await using var development = factory.WithWebHostBuilder(builder => builder.UseEnvironment("Development"));

        (await factory.CreateClient().GetAsync("/swagger/v1/swagger.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var response = await development.CreateClient().GetAsync("/swagger/v1/swagger.json");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var document = await response.Content.ReadAsStringAsync();
        document.Should().Contain("/api/simulations/{simulationId}/runs").And.Contain("/api/runs/{runId}/files/{path}")
            .And.Contain("RunResponse");
    }

    private static List<string> Routes(ChaoxApiFactory factory)
    {
        factory.CreateClient();
        return factory.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>()
            .SelectMany(e => (e.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? ["ANY"])
                .Select(method => $"{method} /{e.RoutePattern.RawText!.TrimStart('/')}"))
            .ToList();
    }
}
