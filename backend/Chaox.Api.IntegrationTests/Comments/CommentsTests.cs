using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Email;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Comments;

/// <summary>
/// Comments (docs/CONTRACTS.md, "Comments") on a public simulation of the Team Lab: Mia made it, Vera is a Viewer there, and Eve
/// and Max know only what they have a secret link to.
/// </summary>
public class CommentsTests
{
    private const string Header = "X-Chaox-Link";
    private const string Lab = "lab";

    private static readonly Dictionary<string, Func<Stage, Task>> Scenarios = new()
    {
        ["the workspace and whoever has the link read and write"] = TheWorkspaceAndWhoeverHasTheLink_ReadAndWriteAsync,
        ["authors delete their own, editors any"] = AuthorsDeleteTheirOwn_AndEditorsAnyAsync,
        ["blocks and hidden people"] = BlocksAndHiddenPeople_AreAsEverywhereAsync,
        ["a report"] = AReportedComment_IsCopiedAndHiddenAsync,
        ["notifications"] = TheMakerAndEarlierCommenters_AreToldAsync,
        ["pages"] = CommentsComeInPages_WithTheStepOfTheRunAsync,
        ["what has no place"] = NothingElse_IsTakenAsync
    };

    public static TheoryData<string> Names => [.. Scenarios.Keys];

    [PostgresTheory, MemberData(nameof(Names))]
    public async Task Comments_Work(string scenario)
    {
        await using var stage = await Stage.CreateAsync();
        await Scenarios[scenario](stage);
    }

    /// <summary>What hangs off something goes with it.</summary>
    [PostgresFact]
    public async Task Comments_GoWithWhatTheyAreAbout()
    {
        await using var stage = await Stage.CreateAsync();
        foreach (var kind in Stage.Kinds)
            await stage.CommentAsync(stage.Vera, kind, "Nice");
        (await stage.Factory.Database.ScalarAsync("SELECT count(*) FROM \"CommentNotices\"")).Should().Be(3);

        (await stage.Mia.DeleteAsync($"/api/runs/{stage.Run}")).EnsureSuccessStatusCode();
        (await stage.Factory.Database.ScalarAsync("SELECT count(*) FROM \"Comments\"")).Should().Be(2);
        await stage.Factory.Database.ExecuteAsync($"DELETE FROM \"Sweeps\" WHERE \"Id\" = '{stage.Sweep}'");
        (await stage.Factory.Database.ScalarAsync("SELECT count(*) FROM \"Comments\"")).Should().Be(1);

        // It is in the Deleted list for a while, and comes back with its comments.
        (await stage.Mia.DeleteAsync($"/api/simulations/{stage.Simulation}")).EnsureSuccessStatusCode();
        (await stage.Vera.GetAsync(stage.On("draft"))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.NotificationsAsync(stage.Mia)).Should().BeEmpty();
        (await stage.Vera.GetItemsAsync("/api/comments"))[0].GetProperty("simulation").ValueKind.Should().Be(JsonValueKind.Null);
        await stage.Factory.Database.ExecuteAsync("DELETE FROM \"Runs\"; DELETE FROM \"Simulations\"");
        (await stage.Factory.Database.ScalarAsync("SELECT count(*) FROM \"Comments\"")).Should().Be(0);
        (await stage.Factory.Database.ScalarAsync("SELECT count(*) FROM \"CommentNotices\"")).Should().Be(0);
    }

    private static async Task TheWorkspaceAndWhoeverHasTheLink_ReadAndWriteAsync(Stage stage)
    {
        var visitor = stage.Factory.Anonymous();
        foreach (var kind in Stage.Kinds)
        {
            stage.Use(stage.Eve, null);
            stage.Use(visitor, null);
            foreach (var outsider in new[] { stage.Eve, visitor })
                (await outsider.GetAsync(stage.On(kind))).StatusCode.Should().Be(HttpStatusCode.NotFound, "that the simulation is public isn't enough");
            (await stage.PostAsync(stage.Eve, kind, "Hello?")).StatusCode.Should().Be(HttpStatusCode.NotFound);

            var link = await stage.LinkAsync(kind);
            stage.Use(stage.Eve, link);
            stage.Use(visitor, link);
            await stage.CommentAsync(stage.Mia, kind, "First");
            await stage.CommentAsync(stage.Vera, kind, "Second");
            var third = await stage.CommentAsync(stage.Eve, kind, "  Third,\r\nin two lines \u0007 ");
            third.GetProperty("mine").GetBoolean().Should().BeTrue();
            (await stage.PostAsync(visitor, kind, "Me too")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);

            foreach (var reader in new[] { stage.Mia, stage.Vera, stage.Eve, visitor })
            {
                var items = (await reader.GetItemsAsync(stage.On(kind))).EnumerateArray().ToList();
                items.Select(Text).Should().Equal("Third,\nin two lines", "Second", "First");
                items.Select(c => c.GetProperty("canDelete").GetBoolean()).Should().Equal(
                    reader == stage.Mia || reader == stage.Eve, reader == stage.Mia || reader == stage.Vera, reader == stage.Mia);
            }
            // Eve has nothing public here, so nothing says where her page would be. Her own name leads there.
            var author = (await visitor.GetItemsAsync(stage.On(kind)))[0].GetProperty("author");
            author.GetProperty("name").GetString().Should().Be("@eve");
            author.GetProperty("handle").ValueKind.Should().Be(JsonValueKind.Null);
            author.GetProperty("id").GetString().Should().Be(TestProfiles.IdOf("eve"));

            // The link opens the comments on its own thing only.
            foreach (var other in Stage.Kinds.Append("sweep's run").Except([kind]))
                (await stage.Eve.GetAsync(stage.On(other))).StatusCode.Should().Be(HttpStatusCode.NotFound, $"{other} with the link to the {kind}");
        }
    }

    private static async Task AuthorsDeleteTheirOwn_AndEditorsAnyAsync(Stage stage)
    {
        var link = await stage.LinkAsync("run");
        stage.Use(stage.Eve, link);
        var mias = Id(await stage.CommentAsync(stage.Mia, "run", "Mia's"));
        var veras = Id(await stage.CommentAsync(stage.Vera, "run", "Vera's"));
        var eves = Id(await stage.CommentAsync(stage.Eve, "run", "Eve's"));
        var kept = Id(await stage.CommentAsync(stage.Eve, "run", "Eve's second"));

        (await stage.Factory.Anonymous().DeleteAsync($"/api/comments/{eves}")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await stage.Eve.DeleteAsync($"/api/comments/{mias}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Vera.DeleteAsync($"/api/comments/{mias}")).StatusCode.Should().Be(HttpStatusCode.Forbidden, "a Viewer edits nothing");
        (await stage.Vera.DeleteAsync($"/api/comments/{veras}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await stage.Mia.DeleteAsync($"/api/comments/{eves}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await stage.Mia.DeleteAsync($"/api/comments/{eves}")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        var own = (await stage.Eve.GetItemsAsync("/api/comments"))[0];
        own.GetProperty("simulation").GetString().Should().Be("Tides");
        own.GetProperty("on").GetString().Should().Be("run");
        own.GetProperty("url").GetString().Should().Be("/shared?comments=1#" + stage.KeyOf(link));
        (await stage.Mia.GetItemsAsync("/api/comments"))[0].GetProperty("url").GetString().Should().Be($"/simulations/{stage.Simulation}?run={stage.Run}&comments=1");

        // With the link off she can't read them any more, and still take hers back.
        await stage.SwitchOffAsync(link);
        (await stage.Eve.GetAsync(stage.On("run"))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        await stage.LinkAsync("run");
        own = (await stage.Eve.GetItemsAsync("/api/comments")).EnumerateArray().Should().ContainSingle().Subject;
        Text(own).Should().Be("Eve's second");
        own.GetProperty("simulation").ValueKind.Should().Be(JsonValueKind.Null);
        own.GetProperty("url").ValueKind.Should().Be(JsonValueKind.Null, "nobody told her the new link");
        (await stage.Eve.DeleteAsync($"/api/comments/{kept}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await stage.TextsAsync(stage.Mia, "run")).Should().Equal("Mia's");
    }

    private static async Task BlocksAndHiddenPeople_AreAsEverywhereAsync(Stage stage)
    {
        var link = await stage.LinkAsync("draft");
        var visitor = stage.Factory.Anonymous();
        foreach (var guest in new[] { stage.Eve, stage.Max, visitor })
            stage.Use(guest, link);
        await stage.CommentAsync(stage.Eve, "draft", "Eve's");
        var byMax = Id(await stage.CommentAsync(stage.Max, "draft", "Max's"));

        await stage.Factory.BlockAsync("max", "eve");
        (await stage.Eve.PostAsJsonAsync("/api/reports", new { kind = "comment", id = byMax, category = "spam" }))
            .StatusCode.Should().Be(HttpStatusCode.NotFound, "opening a draft does not grant access to a blocked comment");
        await stage.Factory.BlockAsync("eve", "mia");
        (await stage.TextsAsync(stage.Max, "draft")).Should().Equal("Max's");
        (await stage.TextsAsync(stage.Eve, "draft")).Should().Equal("Eve's");
        (await stage.TextsAsync(visitor, "draft")).Should().Equal("Max's", "Eve's");
        (await stage.TextsAsync(stage.Mia, "draft")).Should().Equal(["Max's", "Eve's"], "only editors can delete it");

        await stage.Factory.HideAsync("max");
        (await stage.TextsAsync(stage.Mia, "draft")).Should().Equal("Eve's");
        (await stage.TextsAsync(visitor, "draft")).Should().Equal("Eve's");
        (await stage.TextsAsync(stage.Max, "draft")).Should().Equal("Max's");
        (await stage.PostAsync(stage.Max, "draft", "More")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        await stage.Factory.BlockAsync(Lab, "eve");
        (await stage.Eve.GetAsync(stage.On("draft"))).StatusCode.Should().Be(HttpStatusCode.OK);
        (await stage.PostAsync(stage.Eve, "draft", "More")).StatusCode.Should().Be(HttpStatusCode.Forbidden, "the Team blocked her");
    }

    private static async Task AReportedComment_IsCopiedAndHiddenAsync(Stage stage)
    {
        var link = await stage.LinkAsync("sweep");
        var comment = Id(await stage.CommentAsync(stage.Mia, "sweep", "Something rude"));
        async Task<HttpStatusCode> ReportAsync() =>
            (await stage.Eve.PostAsJsonAsync("/api/reports", new { kind = "comment", id = comment, category = "harassment" })).StatusCode;

        (await ReportAsync()).Should().Be(HttpStatusCode.NotFound, "she can't see it");
        stage.Use(stage.Eve, link);
        (await ReportAsync()).Should().Be(HttpStatusCode.NoContent);
        var item = stage.Factory.Accounts.Reports.Should().ContainSingle().Subject["item"]!;
        item["text"]!.GetValue<string>().Should().Be("Something rude");
        item["title"]!.GetValue<string>().Should().Be("A comment on Tides");
        item["author"]!["sub"]!.GetValue<string>().Should().Be("user|mia");
        item["context"]!.GetValue<string>().Should().Contain("sweep").And.NotContain(stage.Sweep.ToString());

        await stage.Factory.DecideAsync("comment", comment, hidden: true);
        (await ReportAsync()).Should().Be(HttpStatusCode.NotFound, "an old comment ID is not read access");
        (await stage.TextsAsync(stage.Eve, "sweep")).Should().BeEmpty();
        (await stage.TextsAsync(stage.Vera, "sweep")).Should().BeEmpty();
        (await stage.Mia.GetItemsAsync(stage.On("sweep")))[0].GetProperty("hidden").GetBoolean().Should().BeTrue("its author learns what happened");
        (await stage.Mia.GetItemsAsync("/api/comments"))[0].GetProperty("hidden").GetBoolean().Should().BeTrue();

        await stage.Factory.DecideAsync("comment", comment, hidden: false);
        (await stage.TextsAsync(stage.Eve, "sweep")).Should().Equal("Something rude");
    }

    private static async Task TheMakerAndEarlierCommenters_AreToldAsync(Stage stage)
    {
        var link = await stage.LinkAsync("run");
        stage.Use(stage.Eve, link);
        stage.Use(stage.Max, link);
        await stage.CommentAsync(stage.Eve, "run", "Too fast?");
        await stage.CommentAsync(stage.Mia, "run", "Not with a smaller step.");
        await stage.CommentAsync(stage.Max, "run", "I agree.");
        await stage.CommentAsync(stage.Vera, "draft", "Elsewhere");

        var mias = await stage.NotificationsAsync(stage.Mia);
        mias.Select(n => n.GetProperty("text").GetString()).Should().Equal(
            "@vera commented on your draft of Tides", "@max commented on your run of Tides", "@eve commented on your run of Tides");
        mias[1].GetProperty("quote").GetString().Should().Be("I agree.");
        mias[1].GetProperty("by").GetString().Should().Be("@max");
        mias[1].GetProperty("url").GetString().Should().Be($"/simulations/{stage.Simulation}?run={stage.Run}&comments=1");
        mias[0].GetProperty("url").GetString().Should().Be($"/w/{Lab}/simulations/{stage.Simulation}?comments=1");
        var eves = await stage.NotificationsAsync(stage.Eve);
        eves.Select(n => n.GetProperty("text").GetString()).Should().Equal(
            "@max also commented on the run of Tides", "@mia also commented on the run of Tides");
        eves[0].GetProperty("url").GetString().Should().Be("/shared?comments=1#" + stage.KeyOf(link));
        (await stage.NotificationsAsync(stage.Max)).Should().BeEmpty();
        (await stage.NotificationsAsync(stage.Vera)).Should().BeEmpty();

        // The number starts over when the list is open, and an entry stays marked until it is read.
        (await stage.CountAsync(stage.Mia)).Should().Be(3);
        (await stage.Mia.PostAsync("/api/notifications/seen", null)).EnsureSuccessStatusCode();
        (await stage.CountAsync(stage.Mia)).Should().Be(0);
        (await stage.Mia.PostAsJsonAsync("/api/notifications/read", new { ids = new[] { Id(mias[0]) } })).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Mia, "?unread=true")).Select(Id).Should().Equal(Id(mias[1]), Id(mias[2]));
        (await stage.Mia.PostAsync("/api/notifications/read", null)).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Mia, "?unread=true")).Should().BeEmpty();
        (await stage.NotificationsAsync(stage.Mia)).Should().HaveCount(3);

        // Emails say the same to whoever hasn't looked.
        using (var scope = stage.Factory.Services.CreateScope())
        {
            var unseen = scope.ServiceProvider.GetRequiredService<IUnseenNotifications>();
            var (from, to) = (DateTimeOffset.UtcNow.AddHours(-1), DateTimeOffset.UtcNow);
            var reader = (await unseen.PeopleAsync(from, to, default)).Should().ContainSingle().Subject;
            reader.Sub.Should().Be("user|eve");
            (await unseen.ReadAsync(reader.Sub, from, to, default)).Should().HaveCount(2);
            (await unseen.ReadAsync(reader.Sub, reader.LatestAt, to, default)).Should().BeEmpty();
            await unseen.SetMailedAsync(reader.Sub, to, default);
            (await unseen.PeopleAsync(from, to, default))[0].MailedAt.Should().BeCloseTo(to, TimeSpan.FromMilliseconds(1));
        }

        // Nobody is told what they can't open or whom they don't see.
        await stage.Factory.BlockAsync("eve", "max");
        (await stage.NotificationsAsync(stage.Eve)).Should().ContainSingle();
        (await stage.CountAsync(stage.Eve)).Should().Be(1);
        await stage.SwitchOffAsync(link);
        (await stage.NotificationsAsync(stage.Eve)).Should().BeEmpty();
        (await stage.CountAsync(stage.Eve)).Should().Be(0);
    }

    private static async Task CommentsComeInPages_WithTheStepOfTheRunAsync(Stage stage)
    {
        for (var i = 0; i < 5; i++)
            (await stage.Mia.PostAsJsonAsync(stage.On("run"), new { text = $"{i}", step = i })).EnsureSuccessStatusCode();

        var first = await stage.Mia.GetFromJsonAsync<JsonElement>($"{stage.On("run")}?limit=3");
        var second = await stage.Mia.GetFromJsonAsync<JsonElement>($"{stage.On("run")}?limit=3&cursor={first.GetProperty("nextCursor").GetString()}");

        first.GetProperty("items").EnumerateArray().Concat(second.GetProperty("items").EnumerateArray())
            .Select(c => (Text(c), c.GetProperty("step").GetInt32())).Should().Equal(("4", 4), ("3", 3), ("2", 2), ("1", 1), ("0", 0));
        second.GetProperty("nextCursor").ValueKind.Should().Be(JsonValueKind.Null);
        (await stage.Mia.GetAsync($"{stage.On("run")}?cursor=nonsense")).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await stage.Mia.GetFromJsonAsync<JsonElement>("/api/comments?limit=2")).GetProperty("nextCursor").GetString().Should().NotBeNull();
    }

    private static async Task NothingElse_IsTakenAsync(Stage stage)
    {
        foreach (var body in new object[]
                 {
                     new { }, new { text = " \n " }, new { text = new string('a', 1001) }, new { text = "Before the start", step = -1 }
                 })
            (await stage.Mia.PostAsJsonAsync(stage.On("run"), body)).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await stage.Mia.PostAsJsonAsync(stage.On("draft"), new { text = "Step?", step = 1 })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await stage.PostAsync(stage.Mia, "draft", new string('a', 1000))).StatusCode.Should().Be(HttpStatusCode.OK);

        // An assistant's own run has no simulation, and with it no comments.
        var scratch = (await (await stage.Mia.PostAsJsonAsync($"/api/workspaces/{Lab}/runs", new { source = "def setup(sim):\n    pass\n", kind = "batch" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await stage.Mia.GetAsync($"/api/runs/{scratch}/comments")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        var key = stage.Factory.CreateClient();
        key.DefaultRequestHeaders.Authorization = new("Bearer", await ApiKeyTests.MakeKeyAsync(stage.Mia, ["read", "write"], null, Lab));
        foreach (var address in new[] { stage.On("draft"), "/api/comments", "/api/notifications" })
            (await key.GetAsync(address)).StatusCode.Should().Be(HttpStatusCode.Forbidden, $"{address} isn't for API keys");

        // Everyone sees who wrote it, so it takes a handle, also inside a Team.
        stage.Factory.Accounts.WithoutHandle.Add(TestProfiles.IdOf("new"));
        var newcomer = stage.Factory.SignedIn("user|new", TestClaims.Team("viewer"));
        var refused = await stage.PostAsync(newcomer, "draft", "Hi");
        refused.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().EndWith("handle-needed");
    }

    private static string? Text(JsonElement comment) => comment.GetProperty("text").GetString();

    private static Guid Id(JsonElement item) => item.GetProperty("id").GetGuid();

    private sealed class Stage : IAsyncDisposable
    {
        public static readonly string[] Kinds = ["draft", "run", "sweep"];

        private readonly FakeCloudRunner _runner = new();
        private readonly InMemoryObjectStorage _storage = new();

        private Stage()
        {
            Factory = RunsApiTests.Factory(_runner, storage: _storage);
            SweepTestSupport.CompleteRuns(Factory, _runner, _storage);
            Mia = Factory.SignedIn("user|mia", TestClaims.Team("member"));
            Vera = Factory.SignedIn("user|vera", TestClaims.Team("viewer"));
            Eve = Factory.SignedIn("user|eve");
            Max = Factory.SignedIn("user|max");
        }

        public ChaoxApiFactory Factory { get; }
        public HttpClient Mia { get; }
        public HttpClient Vera { get; }
        public HttpClient Eve { get; }
        public HttpClient Max { get; }
        public Guid Simulation { get; private set; }
        public Guid Run { get; private set; }
        public Guid Sweep { get; private set; }
        private Guid _sweepRun;

        public static async Task<Stage> CreateAsync()
        {
            var stage = new Stage();
            var created = await stage.Mia.PostAsJsonAsync($"/api/workspaces/{Lab}/simulations", new { name = "Tides", isPublic = true });
            stage.Simulation = Id(await created.Content.ReadFromJsonAsync<JsonElement>());
            (await stage.Mia.PostAsync($"/api/simulations/{stage.Simulation}/versions", null)).EnsureSuccessStatusCode();
            (await stage.Mia.PutAsJsonAsync($"/api/simulations/{stage.Simulation}/visibility", new { isPublic = true })).EnsureSuccessStatusCode();
            stage.Run = await RunsApiTests.StartBatchAsync(stage.Mia, stage.Simulation);
            stage.Sweep = Id(await (await stage.Mia.PostAsJsonAsync($"/api/simulations/{stage.Simulation}/sweeps", new { axes = new { n = new[] { 1 } } }))
                .Content.ReadFromJsonAsync<JsonElement>());
            await SweepTestSupport.DriveAsync(stage.Factory, stage.Mia, stage.Sweep);
            stage._sweepRun = Id((await stage.Mia.GetItemsAsync($"/api/simulations/{stage.Simulation}/runs?sweep={stage.Sweep}"))[0]);
            foreach (var person in new[] { stage.Vera, stage.Eve, stage.Max })
                (await person.GetAsync("/api/auth/me")).EnsureSuccessStatusCode();
            return stage;
        }

        /// <summary>The address of the comments on a draft, a run or a sweep.</summary>
        public string On(string kind) => kind switch
        {
            "draft" => $"/api/simulations/{Simulation}/comments",
            "run" => $"/api/runs/{Run}/comments",
            "sweep" => $"/api/sweeps/{Sweep}/comments",
            _ => $"/api/runs/{_sweepRun}/comments"
        };

        public Task<HttpResponseMessage> PostAsync(HttpClient author, string kind, string text) => author.PostAsJsonAsync(On(kind), new { text });

        public async Task<JsonElement> CommentAsync(HttpClient author, string kind, string text)
        {
            var posted = await PostAsync(author, kind, text);
            posted.StatusCode.Should().Be(HttpStatusCode.OK, await posted.Content.ReadAsStringAsync());
            return await posted.Content.ReadFromJsonAsync<JsonElement>();
        }

        public async Task<List<string?>> TextsAsync(HttpClient reader, string kind) =>
            (await reader.GetItemsAsync(On(kind))).EnumerateArray().Select(Text).ToList();

        public async Task<List<JsonElement>> NotificationsAsync(HttpClient reader, string query = "") =>
            (await reader.GetItemsAsync("/api/notifications" + query)).EnumerateArray().ToList();

        public async Task<int> CountAsync(HttpClient reader) =>
            (await reader.GetFromJsonAsync<JsonElement>("/api/notifications/count")).GetProperty("count").GetInt32();

        public async Task<JsonElement> LinkAsync(string kind)
        {
            var created = await Mia.PostAsJsonAsync($"/api/simulations/{Simulation}/links",
                new { runId = kind == "run" ? Run : (Guid?)null, sweepId = kind == "sweep" ? Sweep : (Guid?)null });
            created.EnsureSuccessStatusCode();
            return await created.Content.ReadFromJsonAsync<JsonElement>();
        }

        public async Task SwitchOffAsync(JsonElement link) =>
            (await Mia.DeleteAsync($"/api/simulations/{Simulation}/links/{Id(link)}")).EnsureSuccessStatusCode();

        public string KeyOf(JsonElement link) => new Uri(link.GetProperty("url").GetString()!).Fragment[1..];

        public void Use(HttpClient client, JsonElement? link)
        {
            client.DefaultRequestHeaders.Remove(Header);
            if (link is { } used)
                client.DefaultRequestHeaders.Add(Header, KeyOf(used));
        }

        public ValueTask DisposeAsync() => Factory.DisposeAsync();
    }
}
