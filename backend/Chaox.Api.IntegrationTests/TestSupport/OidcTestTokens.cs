using System.Net.Http.Headers;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// Sign-in for API tests: the issuer's signing keys served from memory, and signed access tokens with any claims, the
/// <c>workspaces</c> claim included (<see cref="TestClaims"/>).
/// </summary>
public static class OidcTestTokens
{
    public const string Issuer = "https://idp.example.com/realms/chaox";
    public const string ClientId = "chaox";

    /// <summary>The person a <see cref="ChaoxApiFactory"/>'s clients are signed in as unless a test says otherwise.</summary>
    public const string DefaultSub = "user|test";

    private static readonly RsaSecurityKey SigningKey = new(RSA.Create(2048)) { KeyId = "test-key" };

    /// <summary>The issuer's discovery document and signing keys.</summary>
    public static IConfigurationManager<OpenIdConnectConfiguration> Discovery()
    {
        var discovery = new OpenIdConnectConfiguration { Issuer = Issuer, TokenEndpoint = Issuer + "/token" };
        discovery.SigningKeys.Add(SigningKey);
        return new StaticConfigurationManager<OpenIdConnectConfiguration>(discovery);
    }

    /// <summary>
    /// An access token for <paramref name="sub"/>. <paramref name="workspacesJson"/> becomes the <c>workspaces</c>
    /// claim (raw JSON, any shape); null means the person's own Personal workspace, and
    /// <see cref="TestClaims.None"/> leaves the claim out.
    /// </summary>
    /// <param name="azp">The authorized party; default the web app's client (as a sign-in to it); empty leaves it out.</param>
    /// <param name="claims">More claims (a provider's own client id claim, say).</param>
    public static string Token(
        string sub, string? workspacesJson = null, DateTime? issuedAt = null, string? name = null, string? audience = null, string? azp = null,
        IDictionary<string, object>? claims = null, string issuer = Issuer, SecurityKey? key = null, DateTime? expires = null)
    {
        var all = new Dictionary<string, object>
        {
            ["typ"] = "Bearer",
            ["name"] = name ?? TestClaims.NameOf(TestClaims.PersonalSlug(sub)),
            ["email"] = $"{sub.Replace('|', '.')}@example.com"
        };
        if (azp is not "")
            all["azp"] = azp ?? ClientId;
        foreach (var (type, value) in claims ?? new Dictionary<string, object>())
            all[type] = value;
        workspacesJson ??= TestClaims.Workspaces(sub);
        if (workspacesJson != TestClaims.None)
        {
            using var document = JsonDocument.Parse(workspacesJson);
            all["workspaces"] = document.RootElement.Clone();
        }

        // The same test client can spend over five minutes on a class workflow under CI load.
        // It has no refresh token. Expiry tests supply their own timestamps.
        var expiry = expires ?? DateTime.UtcNow.AddMinutes(15);
        var issued = issuedAt ?? (expires is null ? DateTime.UtcNow : expiry.AddMinutes(-5));
        return new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = issuer,
            Audience = audience ?? ClientId,
            Subject = new ClaimsIdentity([new Claim("sub", sub)]),
            Claims = all,
            IssuedAt = issued,
            NotBefore = issued.AddMinutes(-1),
            Expires = expiry,
            SigningCredentials = new SigningCredentials(key ?? SigningKey, SecurityAlgorithms.RsaSha256)
        });
    }

    /// <summary>
    /// A client that sends <paramref name="token"/>. Accounts names the same workspaces from then on, when an API key of
    /// this person is used.
    /// </summary>
    public static HttpClient Client(ChaoxApiFactory factory, string token)
    {
        factory.Accounts.Remember(token);
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    /// <summary>A client signed in as <paramref name="sub"/>, with their Personal workspace and <paramref name="teams"/>.</summary>
    public static HttpClient SignedIn(this ChaoxApiFactory factory, string sub, params string[] teams) =>
        Client(factory, Token(sub, TestClaims.Workspaces(sub, factory.Plan, teams)));

    /// <summary>
    /// The same person with a token from two seconds on. A token names whole seconds, and one from the second in which a key was
    /// made can't say that its person left the Team afterwards.
    /// </summary>
    public static HttpClient SignedInLater(this ChaoxApiFactory factory, string sub, params string[] teams) =>
        Client(factory, Token(sub, TestClaims.Workspaces(sub, factory.Plan, teams), DateTime.UtcNow.AddSeconds(2)));

    /// <summary>A client that isn't signed in.</summary>
    public static HttpClient Anonymous(this ChaoxApiFactory factory)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = null;
        return client;
    }
}
