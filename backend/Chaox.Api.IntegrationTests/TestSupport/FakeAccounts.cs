using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using FluentAssertions;
using Microsoft.IdentityModel.JsonWebTokens;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// Accounts' service API over HTTP: a person's workspaces when no one signs in, profiles, the connections of assistants, and
/// emails.
/// Usage goes through <see cref="ChaoxApiFactory.Meter"/> instead.
/// </summary>
public sealed class FakeAccounts : HttpMessageHandler
{
    public const string Url = "https://account.example.com";
    public const string ApiUrl = "http://accounts.test";

    private readonly ConcurrentDictionary<string, string> _workspaces = new();

    /// <summary>Nothing answers.</summary>
    public bool Unavailable { get; set; }

    /// <summary>Answers <c>/v1/oauth/introspect</c>. Unset, no connection is active.</summary>
    public Func<JsonObject, object>? Introspect { get; set; }

    /// <summary>The purchases that were asked about, with whether they are granted.</summary>
    public Func<JsonObject, bool> Grants { get; set; } = _ => false;

    /// <summary>The emails to people who want them: one for each key, as Accounts sends them.</summary>
    public ConcurrentDictionary<string, JsonObject> Emails { get; } = new();

    /// <summary>What people reported.</summary>
    public ConcurrentBag<JsonObject> Reports { get; } = [];

    /// <summary>People who turned emails off.</summary>
    public ConcurrentBag<string> WithoutEmails { get; } = [];

    /// <summary>The people and Teams who haven't chosen a handle, by the ID of their workspace. Everyone else's is their slug.</summary>
    public ConcurrentBag<string> WithoutHandle { get; } = [];

    /// <summary>What Accounts says about a person when no one signs in: what their newest token said.</summary>
    public void Remember(string token)
    {
        var jwt = new JsonWebToken(token);
        if (jwt.TryGetPayloadValue<JsonElement>("workspaces", out var workspaces))
            Remember(jwt.Subject, workspaces.GetRawText());
    }

    public void Remember(string sub, string workspacesJson) => _workspaces[sub] = workspacesJson;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (Unavailable)
            throw new HttpRequestException("Accounts is away.");
        var path = request.RequestUri!.AbsolutePath;
        if (path.EndsWith("/token", StringComparison.Ordinal))
            return Ok(new { access_token = "service", expires_in = 300, token_type = "Bearer" });

        request.Headers.Authorization!.ToString().Should().Be("Bearer service");
        if (request.Method == HttpMethod.Get && path == "/v1/bug-reports")
            return Ok(new { open = false });
        if (request.Method == HttpMethod.Get && path.Split('/') is ["", "v1", "accounts", var person, "workspaces"])
        {
            var sub = Uri.UnescapeDataString(person);
            return _workspaces.TryGetValue(sub, out var workspaces)
                ? Ok(new { sub, workspaces = JsonNode.Parse(workspaces) })
                : Problem(HttpStatusCode.NotFound, "account-not-found");
        }

        var body = (await request.Content!.ReadFromJsonAsync<JsonObject>(cancellationToken))!;
        return path switch
        {
            "/v1/oauth/introspect" => Ok(Introspect?.Invoke(body) ?? new { active = false }),
            "/v1/commerce/access" => Ok(new { granted = Grants(body) }),
            "/v1/emails" => Ok(new { status = Send(body) ? "queued" : "skipped" }),
            "/v1/reports" => Ok(new { id = Report(body) }),
            "/v1/profiles" => Ok(new { profiles = body["ids"]!.AsArray().Select(id => Card(id!.GetValue<string>())).OfType<object>() }),
            _ => throw new InvalidOperationException($"The test's Accounts has no {request.Method} {path}.")
        };
    }

    /// <summary>The profile of a workspace that is in someone's claim.</summary>
    private object? Card(string id)
    {
        foreach (var (person, claim) in _workspaces)
            foreach (var workspace in JsonNode.Parse(claim)!.AsArray().Where(w => w!["id"]!.GetValue<string>() == id))
            {
                var personal = workspace!["kind"]!.GetValue<string>() == "personal";
                return new
                {
                    id,
                    kind = personal ? "person" : "team",
                    sub = personal ? person : null,
                    handle = WithoutHandle.Contains(id) ? null : workspace["slug"]!.GetValue<string>(),
                    oldHandles = Array.Empty<string>(),
                    links = Array.Empty<string>(),
                    hidden = false
                };
            }
        return null;
    }

    private string Report(JsonObject report)
    {
        Reports.Add(report);
        return "report_" + Reports.Count;
    }

    private bool Send(JsonObject email)
    {
        if (WithoutEmails.Contains(email["accountSub"]!.GetValue<string>()))
            return false;
        Emails.TryAdd(email["idempotencyKey"]!.GetValue<string>(), email);
        return true;
    }

    private static HttpResponseMessage Ok(object value) => new(HttpStatusCode.OK) { Content = JsonContent.Create(value) };

    private static HttpResponseMessage Problem(HttpStatusCode status, string code) => new(status)
    {
        Content = JsonContent.Create(new { type = code, code, status = (int)status, title = code }, mediaType: new("application/problem+json"))
    };
}
