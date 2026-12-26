using System.Net;
using Chaox.Api.Auth;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Auth;

/// <summary>
/// Requests a browser makes on its own, for example from the sandboxed simulation player (an opaque origin) that runs
/// untrusted code: only <c>Authorization: Bearer</c> authenticates an API request, never a cookie or the query, so such
/// a page can't act as the person.
/// </summary>
public class BrowserRequestTests
{
    [PostgresFact]
    public async Task OnlyTheBearerHeaderAuthenticates_NeverACookieOrTheQuery()
    {
        await using var factory = new ChaoxApiFactory();
        var token = OidcTestTokens.Token("user|alice");
        var withCookies = factory.Anonymous();
        withCookies.DefaultRequestHeaders.Add("Cookie",
            $"access_token={token}; id_token={token}; token={token}; Authorization=Bearer%20{token}; .AspNetCore.Cookies={token}");

        (await withCookies.GetAsync("/api/auth/me")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await withCookies.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await factory.Anonymous().GetAsync($"/api/auth/me?access_token={token}")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await OidcTestTokens.Client(factory, token).GetAsync("/api/auth/me")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task OnlyBearerSchemesAreRegistered()
    {
        await using var factory = new ChaoxApiFactory();

        var schemes = await factory.Services.GetRequiredService<IAuthenticationSchemeProvider>().GetAllSchemesAsync();

        schemes.Select(s => s.Name).Should().BeEquivalentTo("Bearer", "ApiKey", "Connection");
    }
}
