using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace Chaox.Api.IntegrationTests.Auth;

/// <summary>
/// Sign-in through the real HTTP pipeline (<c>GET /api/auth/me</c>), users in the in-memory database.
/// </summary>
public class AuthApiTests
{
    [PostgresFact]
    public async Task AnonymousEndpoints_DoNotProvisionUsers()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.Anonymous();

        (await client.GetAsync("/api/config")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.GetAsync("/health/live")).StatusCode.Should().Be(HttpStatusCode.OK);

        (await UsersAsync(factory)).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task AValidToken_ProvisionsThePerson_AndLaterTokensRenameThem()
    {
        await using var factory = new ChaoxApiFactory();

        var me = await MeAsync(factory, OidcTestTokens.Token("user-123", name: "Ada Lovelace"));
        var renamed = await MeAsync(factory, OidcTestTokens.Token("user-123", name: "Ada King"));

        me.EnumerateObject().Select(p => p.Name).Should().Equal("id", "sub", "name");
        me.GetProperty("sub").GetString().Should().Be("user-123");
        me.GetProperty("name").GetString().Should().Be("Ada Lovelace");
        renamed.GetProperty("id").GetGuid().Should().Be(me.GetProperty("id").GetGuid());
        renamed.GetProperty("name").GetString().Should().Be("Ada King");
        (await UsersAsync(factory)).Should().ContainSingle(u => u.Sub == "user-123" && u.Name == "Ada King");
    }

    [PostgresTheory]
    [InlineData("wrong audience")]
    [InlineData("wrong issuer")]
    [InlineData("wrong key")]
    [InlineData("tampered")]
    [InlineData("expired")]
    [InlineData("missing")]
    public async Task BadTokens_AreRejected(string problem)
    {
        await using var factory = new ChaoxApiFactory();
        var client = problem switch
        {
            "wrong audience" => OidcTestTokens.Client(factory, OidcTestTokens.Token("user-123", audience: "some-other-client")),
            "wrong issuer" => OidcTestTokens.Client(factory, OidcTestTokens.Token("user-123", issuer: "https://evil.example.com/realms/chaox")),
            "wrong key" => OidcTestTokens.Client(factory,
                OidcTestTokens.Token("user-123", key: new RsaSecurityKey(RSA.Create(2048)) { KeyId = "test-key" })),
            "tampered" => OidcTestTokens.Client(factory, Tamper(OidcTestTokens.Token("user-123"))),
            "expired" => OidcTestTokens.Client(factory, OidcTestTokens.Token("user-123", expires: DateTime.UtcNow.AddMinutes(-10))),
            _ => factory.Anonymous()
        };

        var response = await client.GetAsync("/api/auth/me");

        response.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await UsersAsync(factory)).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ATrailingSlashOnTheIssuer_IsAccepted()
    {
        await using var factory = new ChaoxApiFactory();

        var response = await OidcTestTokens.Client(factory, OidcTestTokens.Token("user-123", issuer: OidcTestTokens.Issuer + "/"))
            .GetAsync("/api/auth/me");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    private static async Task<JsonElement> MeAsync(ChaoxApiFactory factory, string token) =>
        await OidcTestTokens.Client(factory, token).GetFromJsonAsync<JsonElement>("/api/auth/me");

    /// <summary>Changes the payload without re-signing: the subject becomes someone else.</summary>
    private static string Tamper(string token)
    {
        var parts = token.Split('.');
        var payload = Base64UrlEncoder.Decode(parts[1]).Replace("user-123", "user-999");
        return $"{parts[0]}.{Base64UrlEncoder.Encode(payload)}.{parts[2]}";
    }

    private static async Task<List<Chaox.Domain.Users.User>> UsersAsync(ChaoxApiFactory factory)
    {
        await using var scope = factory.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Users.ToListAsync();
    }
}
