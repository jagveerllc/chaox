using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Gallery;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Usage;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Workspaces;

/// <summary>
/// What deleting an account and a Team leaves behind (docs/workspaces.md): a person with one of everything in their
/// Personal workspace, and a Team with the same, are erased; then every text and UUID column of every table is searched for their IDs, their content's
/// IDs, the person's subject and name, and every stored object's key for those IDs. Only what is listed
/// in <see cref="MayKeep"/> may still hold them. <see cref="Database.ErasureCoverageTests"/> keeps the list of tables
/// and columns in step with the models. Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class ErasureResidueTests : IAsyncLifetime
{
    private const string Source = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

    /// <summary>The columns that may still hold an erased person's or workspace's values, and why.</summary>
    private static readonly Dictionary<string, string> MayKeep = new()
    {
        ["DeletedAccounts.Subject"] = "refuses a token from before",
        ["Workspaces.Id"] = "the deleted Team's row, with its slug and revision",
        ["Profiles.Sub"] = "a copy, which goes when Accounts' list of changes says that the profile is gone",
        ["WorkspaceAddresses.Subject"] = "the worker deletes the row itself, after the eraser",
        ["AgentKeys.Subject"] = "the worker deletes the person's keys itself, after the eraser",
        ["Simulations.CreatedByUserId"] = "a surviving team's simulation the person made",
        ["Simulations.ForkedFromId"] = "a fork elsewhere names its erased source, which resolves to nothing",
    };

    private readonly FakeCloudRunner _runner = new();
    private readonly InMemoryObjectStorage _storage = new();
    private TemporaryDatabase _database = null!;
    private ChaoxApiFactory _factory = null!;

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        _factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["ConnectionStrings:Database"] = _database.ConnectionString,
                ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
                ["Storage:Provider"] = "s3",
                ["Storage:Bucket"] = "chaox",
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            },
            services => RunsApiTests.Replace(services, _runner, _storage));
        SweepTestSupport.CompleteRuns(_factory, _runner, _storage);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task ADeletedAccountAndADeletedTeam_LeaveNothingBehind_ButWhatIsListed()
    {
        var verified = new Dictionary<string, object> { ["email_verified"] = true };
        var ada = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|ada",
            $"[{TestClaims.Personal("ada-home").Replace("Ada-home", "Ada Lovelace")},{TestClaims.Team("owner", "acme")},{TestClaims.Team("owner")}]",
            name: "Ada Lovelace", claims: verified));
        var bob = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob",
            $"[{TestClaims.Personal("bob-home")},{TestClaims.Team("member", "acme")},{TestClaims.Team("member")}]",
            name: "Bob", claims: verified));
        (await ada.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        (await bob.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();

        // One of everything in Ada's Personal workspace and in Lab (Bob's); Ada's simulation in Acme and Bob's fork of
        // her Personal one stay. Tokens: Ada's and Bob's separate keys for Lab and Acme.
        var hers = await FillAsync(ada, "ada-home");
        await FillAsync(bob, "lab");
        var created = await ada.PostAsJsonAsync("/api/workspaces/acme/simulations", new { name = "Ours", sourceCode = Source });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var ours = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        foreach (var author in new[] { ada, bob, ada })
            (await author.PostAsJsonAsync($"/api/simulations/{ours}/comments", new { text = author == bob ? "Bob's" : "Ada's" })).EnsureSuccessStatusCode();
        (await bob.PostAsJsonAsync($"/api/simulations/{hers}/fork", new { workspace = "acme" })).StatusCode.Should().Be(HttpStatusCode.Created);
        await ApiKeyTests.MakeKeyAsync(ada, "read");
        await ApiKeyTests.MakeKeyAsync(bob, ["read"], null, "acme");
        await WaitForRunsAsync();
        (await ada.DeleteAsync($"/api/simulations/{hers}")).StatusCode.Should().Be(HttpStatusCode.NoContent, "what is in the Deleted list goes too");

        var adaId = await IdAsync("SELECT \"Id\" FROM \"Users\" WHERE \"Sub\" = 'user|ada'");
        var personal = await IdAsync("SELECT \"Id\" FROM \"Workspaces\" WHERE \"ExternalId\" = 'ws_ada-home'");
        var lab = await IdAsync("SELECT \"Id\" FROM \"Workspaces\" WHERE \"ExternalId\" = 'ws_lab'");
        var erasedIn = $"('{personal}', '{lab}')";
        var contentIds = new List<string>();
        foreach (var sql in new[]
                 {
                     $"SELECT \"Id\" FROM \"Simulations\" WHERE \"WorkspaceId\" IN {erasedIn}",
                     $"SELECT v.\"Id\" FROM \"SimulationVersions\" v JOIN \"Simulations\" s ON s.\"Id\" = v.\"SimulationId\" WHERE s.\"WorkspaceId\" IN {erasedIn}",
                     $"SELECT \"Id\" FROM \"Runs\" WHERE \"WorkspaceId\" IN {erasedIn}",
                     $"SELECT \"Id\" FROM \"Sweeps\" WHERE \"WorkspaceId\" IN {erasedIn}",
                 })
            contentIds.AddRange((await _database.ColumnAsync(sql)).Select(id => id!));
        await AddModelUsageAsync(personal);
        await AddModelUsageAsync(lab);
        var erased = new List<string> { adaId.ToString(), personal.ToString(), lab.ToString(), "user|ada", "Lovelace" };
        erased.AddRange(contentIds);

        // The scan finds them all before: every kind of content is there, under every prefix.
        contentIds.Should().HaveCountGreaterThanOrEqualTo(2 * 6, "two simulations with a version, three runs and a sweep each");
        (await ResidueAsync(erased)).Keys.Should().Contain(new[] { "Users.Sub", "Users.Name", "AgentKeys.Subject",
            "WorkspaceMembers.UserId", "WorkspaceClaimStates.UserId", "Simulations.WorkspaceId", "SimulationDataFiles.SimulationVersionId",
            "Runs.WorkspaceId", "Sweeps.WorkspaceId", "SweepResults.SweepId", "SecretLinks.SweepId", "Comments.SweepId",
            "Comments.AuthorUserId", "CommentNotices.UserId", "RunLlmUsages.WorkspaceId", "Workspaces.Name" });
        foreach (var prefix in new[] { "/runs/", "/sweeps/", "/data/", "/thumbnail/" })
            _storage.Objects.Keys.Should().Contain(k => k.Contains(prefix) && contentIds.Any(k.Contains));

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            await scope.ServiceProvider.GetRequiredService<ITeamEraser>().EraseAsync("ws_lab", null, default);
            await scope.ServiceProvider.GetRequiredService<IAccountEraser>().EraseAsync("user|ada", default);
        }

        var residue = await ResidueAsync(erased);
        string.Join("; ", residue.Where(r => !MayKeep.ContainsKey(r.Key)).Select(r => $"{r.Key}: {string.Join(", ", r.Value)}"))
            .Should().BeEmpty("only what MayKeep lists may still name what was erased");
        string.Join("; ", _storage.Objects.Keys.Where(k => erased.Any(k.Contains))).Should().BeEmpty();
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Workspaces\" WHERE \"Id\" = '{personal}'")).Should().Be(0);

        // What isn't theirs stays: Acme with Ada's simulation and Bob's fork, Bob and his membership.
        (await _database.TextAsync(
            "SELECT string_agg(s.\"Name\", ',' ORDER BY s.\"Name\") FROM \"Simulations\" s JOIN \"Workspaces\" w ON w.\"Id\" = s.\"WorkspaceId\" WHERE w.\"ExternalId\" = 'ws_acme'"))
            .Should().Be("Ours,Sim");
        (await _database.ColumnAsync("SELECT \"Text\" FROM \"Comments\"")).Should().Equal("Bob's");
        (await bob.GetItemsAsync("/api/workspaces/acme/simulations")).GetArrayLength().Should().Be(2);
    }

    /// <summary>
    /// A simulation (public, with a data file, a thumbnail and a version), a run of it, a sweep of it with results, a link and a comment, a
    /// run without a simulation, and a key for the workspace. Returns the simulation's ID.
    /// </summary>
    private async Task<Guid> FillAsync(HttpClient client, string slug)
    {
        var created = await client.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name = "Sim", isPublic = true });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var simulation = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await client.PutAsync($"/api/simulations/{simulation}/data/a.csv", new ByteArrayContent("x,y\n1,2\n"u8.ToArray()))).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await GalleryApiTests.PutThumbnailAsync(client, simulation, TestPng.Create(16, 10))).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
        var sweep = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(_factory, client, sweep);
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/links", new { sweepId = sweep })).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/sweeps/{sweep}/comments", new { text = "Look at the last one" })).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { source = Source, kind = "batch" })).IsSuccessStatusCode.Should().BeTrue();
        await ApiKeyTests.MakeKeyAsync(client, ["read"], null, slug);
        return simulation;
    }

    private async Task WaitForRunsAsync()
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(20);
        while (await _database.ScalarAsync("SELECT count(*) FROM \"Runs\" WHERE \"UsageSettledAtUtc\" IS NULL") > 0)
        {
            if (DateTime.UtcNow > deadline)
                throw new TimeoutException("The runs didn't end");
            await Task.Delay(50);
        }
    }

    /// <summary>
    /// A run's model-call usage (C18), settled, with a block, in place of the empty one its
    /// settlement added.
    /// </summary>
    private async Task AddModelUsageAsync(Guid workspaceId)
    {
        var run = await IdAsync($"SELECT \"Id\" FROM \"Runs\" WHERE \"WorkspaceId\" = '{workspaceId}' ORDER BY \"CreatedAtUtc\" LIMIT 1");
        var usage = new RunLlmUsage(run, workspaceId);
        usage.AddBlock("res-1", 100).Should().BeTrue();
        usage.Close(DateTime.UtcNow).Should().BeTrue();
        usage.MarkSettled();
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        await db.RunLlmUsages.Where(u => u.RunId == run).ExecuteDeleteAsync();
        db.RunLlmUsages.Add(usage);
        await db.SaveChangesAsync();
    }

    /// <summary>Every <c>Table.Column</c> (text, UUID or JSON) holding one of <paramref name="values"/>, with what it holds.</summary>
    private async Task<Dictionary<string, List<string>>> ResidueAsync(IReadOnlyCollection<string> values)
    {
        var columns = await _database.ColumnAsync("""
            SELECT table_name || '.' || column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name NOT LIKE '\_\_EFMigrationsHistory%'
              AND data_type IN ('uuid', 'text', 'character varying', 'json', 'jsonb')
            ORDER BY 1
            """);
        var residue = new Dictionary<string, List<string>>();
        foreach (var column in columns.Select(c => c!))
        {
            var (table, name) = (column[..column.IndexOf('.')], column[(column.IndexOf('.') + 1)..]);
            var found = (await _database.ColumnAsync($"SELECT \"{name}\"::text FROM \"{table}\" WHERE \"{name}\" IS NOT NULL"))
                .Where(v => values.Any(value => v!.Contains(value, StringComparison.OrdinalIgnoreCase)))
                .Select(v => v!).ToList();
            if (found.Count > 0)
                residue[column] = found;
        }
        return residue;
    }

    private async Task<Guid> IdAsync(string sql) => Guid.Parse((await _database.TextAsync(sql))!);
}
