using System.Net.Http.Json;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Profiles;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// What Accounts' list of changes brings to this instance's copies of the profiles: decisions of moderators, follows and
/// blocks. Signing in makes the copies themselves. A person is named by the slug of their Personal workspace, a Team by its own.
/// </summary>
public static class TestProfiles
{
    public static Task HideAsync(this ChaoxApiFactory factory, string slug, bool hidden = true) => factory.ExecuteDbContextAsync(async db =>
    {
        var profile = await db.FindAsync<Profile>(IdOf(slug));
        db.Entry(profile!).Property(p => p.Hidden).CurrentValue = hidden;
        await db.SaveChangesAsync();
    });

    /// <summary>What the worker does with a decision about a reported simulation or comment.</summary>
    public static async Task DecideAsync(this ChaoxApiFactory factory, string kind, Guid id, bool hidden)
    {
        using var scope = factory.Services.CreateScope();
        await scope.ServiceProvider.GetRequiredService<IReportableContent>().SetHiddenAsync(
            new ReportDecision(1, kind, id.ToString(), null, hidden, DateTimeOffset.UtcNow), CancellationToken.None);
        await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().SaveChangesAsync();
    }

    public static Task BlockAsync(this ChaoxApiFactory factory, string slug, string blocked) =>
        factory.RelateAsync(slug, RelationKinds.Block, blocked);

    public static Task FollowAsync(this ChaoxApiFactory factory, string slug, string followed) =>
        factory.RelateAsync(slug, RelationKinds.Follow, followed);

    /// <summary>The profile's ID, which is the workspace's in Accounts.</summary>
    public static string IdOf(string slug) => "ws_" + slug;

    private static Task RelateAsync(this ChaoxApiFactory factory, string source, string kind, string target) =>
        factory.ExecuteDbContextAsync(async db =>
        {
            db.Add(new ProfileRelation { SourceId = IdOf(source), Kind = kind, TargetId = IdOf(target), Since = DateTimeOffset.UtcNow });
            await db.SaveChangesAsync();
        });
}
