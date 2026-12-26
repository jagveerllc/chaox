using System.Text.Json;
using Chaox.Application.Entitlements;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>The <c>workspaces</c> claim as Accounts writes it (docs/workspaces.md), for test tokens.</summary>
public static class TestClaims
{
    private static long _revision = 1000;

    /// <summary>Instead of a claim: the token has none (Accounts hasn't written it yet).</summary>
    public const string None = "";

    /// <summary>Every feature and no limits.</summary>
    public static readonly string FullPlan = Plan();

    /// <summary>What a workspace may do in Chaox: its features (all of them by default) and its limits. The rest is unlimited.</summary>
    public static string Plan(string[]? features = null, params (string Limit, int Value)[] limits) =>
        JsonSerializer.Serialize(new
        {
            tier = "pro",
            features = features ?? ["ai", "cloud"],
            limits = limits.ToDictionary(l => l.Limit, l => l.Value),
            unlimited = EntitlementKeys.Limits.All.Except(limits.Select(l => l.Limit))
        });

    /// <summary>The full plan with one limit.</summary>
    public static string Limited(string limit, int value) => Plan(limits: (limit, value));

    /// <summary>The slug of a person's Personal workspace: <c>user|ada</c> has <c>ada</c>.</summary>
    public static string PersonalSlug(string sub) => sub[(sub.IndexOf('|') + 1)..].ToLowerInvariant();

    /// <summary>A person's or Team's name: <c>Ada</c> for the slug <c>ada</c>.</summary>
    public static string NameOf(string slug) => char.ToUpperInvariant(slug[0]) + slug[1..];

    /// <summary>A Personal workspace, as its owner has it in the claim.</summary>
    public static string Personal(string sub, string? plan = null, long? revision = null) => $$"""
        { "id": "ws_{{PersonalSlug(sub)}}", "slug": "{{PersonalSlug(sub)}}", "name": "{{NameOf(PersonalSlug(sub))}}", "kind": "personal", "role": "owner", "v": {{revision ?? NextRevision()}},
          "products": { "chaox": {{plan ?? FullPlan}} } }
        """;

    /// <summary>A Team (Lab by default), as a member with <paramref name="role"/> has it in the claim.</summary>
    public static string Team(string role, string slug = "lab", string? plan = null, long? revision = null) => $$"""
        { "id": "ws_{{slug}}", "slug": "{{slug}}", "name": "{{NameOf(slug)}}", "kind": "team", "role": "{{role}}", "v": {{revision ?? NextRevision()}},
          "products": { "chaox": {{plan ?? FullPlan}} } }
        """;

    /// <summary>Accounts raises a workspace's revision with every change, so a claim that is made later is newer.</summary>
    private static long NextRevision() => Interlocked.Increment(ref _revision);

    /// <summary>A person's whole claim: their Personal workspace and <paramref name="teams"/>.</summary>
    public static string Workspaces(string sub, string? plan = null, params string[] teams) =>
        $"[{string.Join(',', teams.Prepend(Personal(sub, plan)))}]";
}
