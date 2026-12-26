using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Classes;

/// <summary>
/// Classes (docs/CONTRACTS.md, "Classes"): Mia hands out a private simulation of the Team Lab, where Tom is a Member too and Vera a
/// Viewer. Sue and Ben take a copy.
/// </summary>
public class ClassesTests
{
    private const string Header = "X-Chaox-Link";
    private const string Lab = "lab";
    private const string HandedOut = "# what everyone gets\n";
    private const string Changed = "# Sue's own work\n";

    private static readonly Dictionary<string, Func<Stage, Task>> Scenarios = new()
    {
        ["taking a copy"] = SomeoneTakesACopy_AndOnlyThoseBehindTheClassOpenItAsync,
        ["what everyone gets"] = EveryoneGets_WhatWasSavedWhenTheClassWasMadeAsync,
        ["ending it"] = OnceTheAccessEnds_NobodyElseOpensTheCopyAsync,
        ["no room"] = AFullWorkspace_IsToldBeforeAndAddsNobodyAsync,
        ["a deleted copy"] = ADeletedCopy_IsOut_AndMakesRoomForAnotherAsync,
        ["blocks, hidden people and handles"] = BlocksHiddenPeopleAndHandles_AreAsEverywhereAsync,
        ["comments"] = CommentsOnACopy_ReachBothSidesAsync,
        ["who may"] = OnlyEditorsOfTheSimulation_RunItsClassesAsync,
        ["a lapsed plan"] = ALapsedClassCannotHandOutOrReadCopiesAsync,
        ["a deleted workspace"] = ADeletedWorkspacesClasses_EndAtOnceAsync
    };

    public static TheoryData<string> Names => [.. Scenarios.Keys];

    [PostgresTheory, MemberData(nameof(Names))]
    public async Task Classes_Work(string scenario)
    {
        await using var stage = await Stage.CreateAsync();
        await Scenarios[scenario](stage);
    }

    [PostgresFact]
    public async Task TwoClicks_TakeOneCopy()
    {
        await using var stage = await Stage.CreateAsync();
        stage.Use(stage.Sue, stage.Class);

        var taken = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => stage.TakeAsync(stage.Sue)));

        taken.Distinct().Should().ContainSingle();
        (await stage.Sue.GetIdsAsync("/api/workspaces/sue/simulations")).Should().Equal(taken[0]);
        stage.Storage.Objects.Keys.Where(key => key.Contains("/data/")).Should().HaveCount(2, "the original's file and the copy's");
    }

    private static async Task SomeoneTakesACopy_AndOnlyThoseBehindTheClassOpenItAsync(Stage stage)
    {
        var visitor = stage.Factory.Anonymous();
        (await visitor.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        stage.Use(visitor, stage.Class);
        var invitation = await visitor.GetFromJsonAsync<JsonElement>("/api/class");
        invitation.GetProperty("name").GetString().Should().Be("Physics 101");
        invitation.GetProperty("simulation").GetString().Should().Be("Tides");
        invitation.GetProperty("by").GetString().Should().Be("@lab");
        invitation.GetProperty("room").ValueKind.Should().Be(JsonValueKind.Null);
        invitation.GetRawText().Should().NotContain(stage.Simulation.ToString());
        (await visitor.PostAsync("/api/class/copy", null)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        foreach (var address in new[] { "/api/shared", $"/api/simulations/{stage.Simulation}", $"/api/simulations/{stage.Simulation}/data" })
            (await visitor.GetAsync(address)).StatusCode.Should().Be(HttpStatusCode.NotFound, "the class's address opens nothing else");

        stage.Use(stage.Sue, stage.Class);
        (await stage.Sue.GetFromJsonAsync<JsonElement>("/api/class")).GetProperty("room").GetBoolean().Should().BeTrue();
        var copy = await stage.TakeAsync(stage.Sue);
        (await stage.TakeAsync(stage.Sue)).Should().Be(copy, "she has one already");
        (await stage.Sue.GetFromJsonAsync<JsonElement>("/api/class")).GetProperty("copyId").GetGuid().Should().Be(copy);
        stage.Use(stage.Sue, null);

        var hers = await stage.Sue.GetFromJsonAsync<JsonElement>($"/api/simulations/{copy}");
        hers.GetProperty("workspaceSlug").GetString().Should().Be("sue");
        hers.GetProperty("isPublic").GetBoolean().Should().BeFalse();
        hers.GetProperty("name").GetString().Should().Be("Tides");
        hers.GetProperty("currentSourceCode").GetString().Should().Be(HandedOut);
        hers.GetProperty("readme").GetString().Should().Be("Change the moon.");
        hers.GetProperty("class").GetString().Should().Be("Physics 101");
        (await stage.Sue.GetStringAsync($"/api/simulations/{copy}/data/moon.csv")).Should().Be("a,b\n");

        await stage.SaveAsync(stage.Sue, copy, Changed);
        var listed = (await stage.CopiesAsync()).Should().ContainSingle().Subject;
        listed.GetProperty("student").GetProperty("handle").GetString().Should().Be("sue");
        listed.GetProperty("simulationId").GetGuid().Should().Be(copy);
        listed.GetProperty("savedAtUtc").GetDateTime().Should().BeAfter(listed.GetProperty("joinedAtUtc").GetDateTime());
        (await stage.ClassesAsync())[0].GetProperty("copies").GetInt32().Should().Be(1);

        // The address in the list works for Mia and Tom, who can edit the original, and for nobody whom they pass it to.
        foreach (var teacher in new[] { stage.Mia, stage.Tom })
        {
            (await teacher.GetAsync($"/api/simulations/{copy}")).StatusCode.Should().Be(HttpStatusCode.NotFound, "not without the class's link");
            stage.Use(teacher, listed);
            var shared = await teacher.GetFromJsonAsync<JsonElement>("/api/shared");
            var from = shared.GetProperty("class");
            from.GetProperty("name").GetString().Should().Be("Physics 101");
            from.GetProperty("simulationId").GetGuid().Should().Be(stage.Simulation);
            var handedOut = await teacher.GetFromJsonAsync<JsonElement>($"/api/simulations/{stage.Simulation}/versions/{from.GetProperty("versionId").GetGuid()}");
            handedOut.GetProperty("sourceCode").GetString().Should().NotBe(Changed, "it is what the copy started from");
            shared.GetProperty("kind").GetString().Should().Be("draft");
            var opened = await teacher.GetFromJsonAsync<JsonElement>($"/api/simulations/{copy}");
            opened.GetProperty("currentSourceCode").GetString().Should().Be(Changed);
            opened.GetProperty("canEdit").GetBoolean().Should().BeFalse();
            opened.GetProperty("versions").GetArrayLength().Should().Be(1);
            (await teacher.GetAsync($"/api/simulations/{copy}/data/moon.csv")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await teacher.GetAsync($"/api/simulations/{copy}/comments")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await teacher.PutAsJsonAsync($"/api/simulations/{copy}/current", new { sourceCode = "# mine now" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        var key = stage.Factory.CreateClient();
        key.DefaultRequestHeaders.Authorization = new("Bearer", await ApiKeyTests.MakeKeyAsync(stage.Mia, ["read", "write"], null, Lab));
        foreach (var other in new[] { visitor, stage.Vera, stage.Ben, key })
        {
            stage.Use(other, listed);
            foreach (var address in new[] { "/api/shared", $"/api/simulations/{copy}", $"/api/simulations/{copy}/data", $"/api/simulations/{copy}/data/moon.csv", $"/api/simulations/{copy}/comments" })
                (await other.GetAsync(address)).StatusCode.Should().BeOneOf([HttpStatusCode.NotFound, HttpStatusCode.Forbidden], address);
        }

        // Among Sue's own links it is there to switch off, without an address, and it isn't the one that she can make.
        var link = (await stage.LinksAsync(stage.Sue, copy)).Should().ContainSingle().Subject;
        link.GetProperty("kind").GetString().Should().Be("class");
        link.GetProperty("name").GetString().Should().Be("Physics 101");
        link.GetProperty("url").ValueKind.Should().Be(JsonValueKind.Null);
        var made = await (await stage.Sue.PostAsJsonAsync($"/api/simulations/{copy}/links", new { })).Content.ReadFromJsonAsync<JsonElement>();
        made.GetProperty("kind").GetString().Should().Be("draft");
        stage.Use(visitor, made);
        (await visitor.GetAsync($"/api/simulations/{copy}")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    private static async Task EveryoneGets_WhatWasSavedWhenTheClassWasMadeAsync(Stage stage)
    {
        var versions = (await stage.Mia.GetFromJsonAsync<JsonElement>($"/api/simulations/{stage.Simulation}")).GetProperty("versions");
        versions.GetArrayLength().Should().Be(2);
        versions[0].GetProperty("isPublished").GetBoolean().Should().BeFalse();
        versions[0].GetProperty("notes").ValueKind.Should().Be(JsonValueKind.Null, "a note is for everyone once the version is published");
        versions[0].GetProperty("id").GetGuid().Should().Be(stage.Class.GetProperty("versionId").GetGuid());
        (await stage.CreateAsync("Physics 102")).GetProperty("versionId").GetGuid()
            .Should().Be(versions[0].GetProperty("id").GetGuid(), "nothing changed since");

        await stage.SaveAsync(stage.Mia, stage.Simulation, "# the solution\n");
        (await stage.Mia.DeleteAsync($"/api/simulations/{stage.Simulation}/data/moon.csv")).EnsureSuccessStatusCode();
        stage.Use(stage.Sue, stage.Class);
        var copy = await stage.Sue.GetFromJsonAsync<JsonElement>($"/api/simulations/{await stage.TakeAsync(stage.Sue)}");
        copy.GetProperty("currentSourceCode").GetString().Should().Be(HandedOut);
        (await stage.Sue.GetAsync($"/api/simulations/{copy.GetProperty("id").GetGuid()}/data/moon.csv")).StatusCode.Should().Be(HttpStatusCode.OK);

        var later = await stage.CreateAsync("Physics 103");
        later.GetProperty("versionNumber").GetInt32().Should().Be(2);
        stage.Use(stage.Ben, later);
        (await stage.Ben.GetFromJsonAsync<JsonElement>($"/api/simulations/{await stage.TakeAsync(stage.Ben)}"))
            .GetProperty("currentSourceCode").GetString().Should().Be("# the solution\n");
        (await stage.ClassesAsync()).Select(c => c.GetProperty("name").GetString()).Should().Equal("Physics 103", "Physics 102", "Physics 101");

        // The answer lets an open editor go on saving.
        await stage.SaveAsync(stage.Mia, stage.Simulation, "# better\n");
        var made = await stage.Mia.PostAsJsonAsync($"/api/simulations/{stage.Simulation}/classes", new { name = "Physics 104" });
        var revision = made.Headers.GetValues("X-Chaox-Revision").Single();
        (await stage.Mia.PutAsJsonAsync($"/api/simulations/{stage.Simulation}/current",
            new { sourceCode = "# best\n", expectedRevision = revision })).EnsureSuccessStatusCode();
        (await stage.Mia.PostAsJsonAsync($"/api/simulations/{stage.Simulation}/classes", new { name = "Physics 105", expectedRevision = revision }))
            .StatusCode.Should().Be(HttpStatusCode.Conflict, "it isn't the draft that she sees");

        // Someone who comes late finds it closed. Whoever has a copy still gets there.
        await stage.CloseAsync(true);
        stage.Use(stage.Ben, stage.Class);
        (await stage.Ben.GetFromJsonAsync<JsonElement>("/api/class")).GetProperty("closed").GetBoolean().Should().BeTrue();
        (await stage.Ben.PostAsync("/api/class/copy", null)).StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await stage.TakeAsync(stage.Sue)).Should().Be(copy.GetProperty("id").GetGuid());
        await stage.CloseAsync(false);
        await stage.TakeAsync(stage.Ben);
        (await stage.CopiesAsync()).Should().HaveCount(2);
    }

    private static async Task OnceTheAccessEnds_NobodyElseOpensTheCopyAsync(Stage stage)
    {
        async Task<(Guid Copy, JsonElement Listed)> JoinAsync()
        {
            stage.Use(stage.Sue, stage.Class);
            var copy = await stage.TakeAsync(stage.Sue);
            var listed = (await stage.CopiesAsync()).Should().ContainSingle().Subject;
            stage.Use(stage.Mia, listed);
            (await stage.Mia.GetAsync($"/api/simulations/{copy}")).StatusCode.Should().Be(HttpStatusCode.OK);
            return (copy, listed);
        }
        async Task IsClosedAsync(Guid copy, string why)
        {
            foreach (var address in new[] { "/api/shared", $"/api/simulations/{copy}", $"/api/simulations/{copy}/comments" })
                (await stage.Mia.GetAsync(address)).StatusCode.Should().Be(HttpStatusCode.NotFound, why);
            (await stage.Sue.GetAsync($"/api/simulations/{copy}")).StatusCode.Should().Be(HttpStatusCode.OK, "it is hers");
        }

        // Sue leaves. She can come back, with another copy.
        var (first, _) = await JoinAsync();
        var link = (await stage.LinksAsync(stage.Sue, first))[0];
        (await stage.Sue.DeleteAsync($"/api/simulations/{first}/links/{Id(link)}")).EnsureSuccessStatusCode();
        await IsClosedAsync(first, "she left");
        (await stage.CopiesAsync()).Should().BeEmpty();
        (await stage.Sue.GetFromJsonAsync<JsonElement>($"/api/simulations/{first}")).GetProperty("class").ValueKind.Should().Be(JsonValueKind.Null);

        // Mia takes a copy off the list.
        var (second, listed) = await JoinAsync();
        second.Should().NotBe(first);
        var other = await stage.CreateAsync("Another class");
        (await stage.Mia.DeleteAsync($"{stage.Classes}/{Id(other)}/copies/{Id(listed)}")).EnsureSuccessStatusCode();
        (await stage.CopiesAsync()).Should().ContainSingle("it isn't in the other class");
        (await stage.Mia.DeleteAsync($"{stage.Classes}/{Id(stage.Class)}/copies/{Id(listed)}")).EnsureSuccessStatusCode();
        await IsClosedAsync(second, "it is off the list");

        // The original is in the Deleted list for a while, and comes back with its classes.
        var (third, _) = await JoinAsync();
        (await stage.Tom.DeleteAsync($"/api/simulations/{stage.Simulation}")).EnsureSuccessStatusCode();
        await IsClosedAsync(third, "the original is deleted");
        (await stage.Sue.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Tom.PostAsync($"/api/simulations/{stage.Simulation}/restore", null)).EnsureSuccessStatusCode();
        (await stage.Mia.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Mia may only read the original from now on.
        var mia = stage.Factory.SignedIn("user|mia", TestClaims.Team("viewer"));
        stage.Use(mia, (await stage.CopiesAsync(stage.Tom))[0]);
        (await mia.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await mia.GetAsync(stage.Classes)).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        stage.Use(stage.Tom, (await stage.CopiesAsync(stage.Tom))[0]);
        (await stage.Tom.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await stage.Tom.DeleteAsync($"{stage.Classes}/{Id(stage.Class)}")).EnsureSuccessStatusCode();
        (await stage.Tom.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.NotFound, "the class is over");
        (await stage.Sue.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await stage.LinksAsync(stage.Sue, third)).Should().BeEmpty();
    }

    private static async Task AFullWorkspace_IsToldBeforeAndAddsNobodyAsync(Stage stage)
    {
        stage.Factory.Plan = TestClaims.Limited("simulations", 1);
        var full = stage.Factory.SignedIn("user|kim");
        (await full.CreateSimulationAsync(new { name = "Mine" })).EnsureSuccessStatusCode();
        stage.Use(full, stage.Class);

        (await full.GetFromJsonAsync<JsonElement>("/api/class")).GetProperty("room").GetBoolean().Should().BeFalse();
        var refused = await full.PostAsync("/api/class/copy", null);

        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().EndWith("limit-reached");
        (await stage.CopiesAsync()).Should().BeEmpty();
        stage.Storage.Objects.Keys.Where(key => key.Contains("/data/")).Should().ContainSingle("the file that was copied is gone again");
    }

    private static async Task ADeletedCopy_IsOut_AndMakesRoomForAnotherAsync(Stage stage)
    {
        stage.Use(stage.Sue, stage.Class);
        var first = await stage.TakeAsync(stage.Sue);
        stage.Use(stage.Mia, (await stage.CopiesAsync())[0]);

        (await stage.Sue.DeleteAsync($"/api/simulations/{first}")).EnsureSuccessStatusCode();
        (await stage.Mia.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.CopiesAsync()).Should().BeEmpty();
        (await stage.ClassesAsync())[0].GetProperty("copies").GetInt32().Should().Be(0);
        (await stage.Sue.GetFromJsonAsync<JsonElement>("/api/class")).GetProperty("copyId").ValueKind.Should().Be(JsonValueKind.Null);

        var second = await stage.TakeAsync(stage.Sue);
        second.Should().NotBe(first);
        (await stage.Sue.PostAsync($"/api/simulations/{first}/restore", null)).EnsureSuccessStatusCode();
        (await stage.CopiesAsync()).Should().ContainSingle("the new copy took its place").Which.GetProperty("simulationId").GetGuid().Should().Be(second);
    }

    private static async Task BlocksHiddenPeopleAndHandles_AreAsEverywhereAsync(Stage stage)
    {
        foreach (var student in new[] { stage.Sue, stage.Ben })
        {
            stage.Use(student, stage.Class);
            await stage.TakeAsync(student);
        }
        var listed = await stage.CopiesAsync();
        listed.Select(c => c.GetProperty("student").GetProperty("handle").GetString()).Should().Equal("ben", "sue");
        stage.Use(stage.Mia, listed[1]);
        stage.Use(stage.Tom, listed[1]);

        await stage.Factory.BlockAsync("sue", "mia");
        (await stage.CopiesAsync()).Should().ContainSingle().Which.GetProperty("student").GetProperty("handle").GetString().Should().Be("ben");
        (await stage.Mia.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.OK);
        await stage.Factory.HideAsync("sue");
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Whoever doesn't see the Team finds no class, and its name stands on it only while it has one.
        await stage.Factory.BlockAsync(Lab, "ben");
        (await stage.Ben.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        stage.Factory.Accounts.WithoutHandle.Add(TestProfiles.IdOf("new"));
        var newcomer = stage.Factory.SignedIn("user|new");
        stage.Use(newcomer, stage.Class);
        (await newcomer.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.OK);
        var refused = await newcomer.PostAsync("/api/class/copy", null);
        refused.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().EndWith("handle-needed");
        var own = Id(await (await newcomer.CreateSimulationAsync(new { name = "Mine" })).Content.ReadFromJsonAsync<JsonElement>());
        (await newcomer.PostAsJsonAsync($"/api/simulations/{own}/classes", new { name = "Mine" })).StatusCode.Should().Be(HttpStatusCode.Conflict);

        await stage.Factory.HideAsync(Lab);
        (await newcomer.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    private static async Task CommentsOnACopy_ReachBothSidesAsync(Stage stage)
    {
        stage.Use(stage.Sue, stage.Class);
        var copy = await stage.TakeAsync(stage.Sue);
        var comments = $"/api/simulations/{copy}/comments";
        var listed = (await stage.CopiesAsync())[0];
        stage.Use(stage.Tom, listed);

        (await stage.Sue.PostAsJsonAsync(comments, new { text = "Is this right?" })).EnsureSuccessStatusCode();
        var asked = (await stage.NotificationsAsync(stage.Mia)).Should().ContainSingle("she made the class").Subject;
        asked.GetProperty("text").GetString().Should().Be("@sue commented on the draft of Tides in the class Physics 101");
        var key = new Uri(listed.GetProperty("url").GetString()!).Fragment;
        asked.GetProperty("url").GetString().Should().Be("/shared?comments=1" + key);
        (await stage.NotificationsAsync(stage.Tom)).Should().BeEmpty();

        (await stage.Tom.PostAsJsonAsync(comments, new { text = "Almost." })).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Sue)).Single().GetProperty("text").GetString().Should().Be("@tom commented on your draft of Tides");
        (await stage.NotificationsAsync(stage.Mia)).Should().HaveCount(2);
        (await stage.Tom.GetItemsAsync("/api/comments"))[0].GetProperty("url").GetString().Should().Be("/shared?comments=1" + key);
        (await stage.Sue.PostAsJsonAsync(comments, new { text = "Thanks!" })).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Tom)).Should().ContainSingle("he commented there");

        // A comment on the handed out simulation stays with its own workspace.
        (await stage.Tom.PostAsJsonAsync($"/api/simulations/{stage.Simulation}/comments", new { text = "Theirs" })).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Sue)).Should().ContainSingle();

        // While a moderator hides what was handed out, its people have no part in the copies.
        await stage.Factory.DecideAsync("simulation", stage.Simulation, hidden: true);
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Tom.GetAsync(comments)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.NotificationsAsync(stage.Tom)).Should().BeEmpty();
        (await stage.NotificationsAsync(stage.Mia)).Select(n => n.GetProperty("quote").GetString()).Should().Equal("Theirs");
        (await stage.Sue.GetItemsAsync(comments)).GetArrayLength().Should().Be(3);
        await stage.Factory.DecideAsync("simulation", stage.Simulation, hidden: false);
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Nobody hears of a copy that they can't open any more.
        (await stage.Sue.DeleteAsync($"/api/simulations/{copy}/links/{Id(listed)}")).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Mia)).Select(n => n.GetProperty("quote").GetString()).Should().Equal("Theirs");
        (await stage.NotificationsAsync(stage.Tom)).Should().BeEmpty();
        (await stage.Tom.GetItemsAsync("/api/comments")).EnumerateArray().Last().GetProperty("url").ValueKind.Should().Be(JsonValueKind.Null);
        (await stage.Sue.GetItemsAsync(comments)).GetArrayLength().Should().Be(3);
    }

    private static async Task OnlyEditorsOfTheSimulation_RunItsClassesAsync(Stage stage)
    {
        var one = $"{stage.Classes}/{Id(stage.Class)}";
        var elsewhere = Id(await (await stage.Mia.CreateSimulationAsync(new { name = "Hers" })).Content.ReadFromJsonAsync<JsonElement>());
        var key = stage.Factory.CreateClient();
        key.DefaultRequestHeaders.Authorization = new("Bearer", await ApiKeyTests.MakeKeyAsync(stage.Mia, ["read", "write"], null, Lab));
        stage.Use(key, stage.Class);
        foreach (var (who, status) in new[]
                 {
                     (stage.Factory.Anonymous(), HttpStatusCode.Unauthorized), (stage.Ben, HttpStatusCode.NotFound),
                     (stage.Vera, HttpStatusCode.Forbidden), (key, HttpStatusCode.Forbidden)
                 })
        {
            foreach (var attempt in new Func<Task<HttpResponseMessage>>[]
                     {
                         () => who.GetAsync(stage.Classes), () => who.PostAsJsonAsync(stage.Classes, new { name = "Theirs" }),
                         () => who.PatchAsJsonAsync(one, new { closed = true }), () => who.DeleteAsync(one),
                         () => who.GetAsync($"{one}/copies"), () => who.DeleteAsync($"{one}/copies/{Guid.NewGuid()}")
                     })
                (await attempt()).StatusCode.Should().Be(status);
        }
        (await key.GetAsync("/api/class")).IsSuccessStatusCode.Should().BeFalse();
        (await key.PostAsync("/api/class/copy", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await stage.Mia.GetAsync($"/api/simulations/{elsewhere}/classes/{Id(stage.Class)}/copies")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.ClassesAsync()).Should().ContainSingle().Which.GetProperty("closed").GetBoolean().Should().BeFalse();

        foreach (var name in new[] { null, "", "  ", new string('a', 101) })
            (await stage.Mia.PostAsJsonAsync(stage.Classes, new { name })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await stage.CreateAsync("  Physics  ")).GetProperty("name").GetString().Should().Be("Physics");
        await stage.Factory.ExecuteDbContextAsync(async db =>
        {
            for (var i = 2; i < SimulationClass.MaxOfSimulation; i++)
                db.Classes.Add(new SimulationClass(stage.Simulation, stage.Class.GetProperty("versionId").GetGuid(), Guid.NewGuid(), $"{i}", DateTime.UtcNow));
            await db.SaveChangesAsync();
        });
        (await stage.Mia.PostAsJsonAsync(stage.Classes, new { name = "One more" })).StatusCode.Should().Be(HttpStatusCode.Conflict);
    }

    private static async Task ALapsedClassCannotHandOutOrReadCopiesAsync(Stage stage)
    {
        stage.Use(stage.Sue, stage.Class);
        var copy = await stage.TakeAsync(stage.Sue);
        var comments = $"/api/simulations/{copy}/comments";
        stage.Use(stage.Tom, (await stage.CopiesAsync())[0]);
        stage.Use(stage.Ben, stage.Class);
        (await stage.Sue.PostAsJsonAsync(comments, new { text = "Question" })).EnsureSuccessStatusCode();
        (await stage.NotificationsAsync(stage.Mia)).Should().ContainSingle();
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.OK);

        await stage.Factory.ExecuteDbContextAsync(async db =>
        {
            await db.Workspaces.Where(w => w.Slug == Lab).ExecuteUpdateAsync(update =>
                update.SetProperty(w => w.Plan, (string?)null).SetProperty(w => w.Revision, 100000L));
        });

        (await stage.Ben.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Ben.PostAsync("/api/class/copy", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Tom.GetAsync("/api/shared")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Tom.PostAsJsonAsync(comments, new { text = "Reply" })).IsSuccessStatusCode.Should().BeFalse();
        (await stage.NotificationsAsync(stage.Mia)).Should().BeEmpty();
        (await stage.Sue.GetAsync($"/api/simulations/{copy}")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    private static async Task ADeletedWorkspacesClasses_EndAtOnceAsync(Stage stage)
    {
        stage.Use(stage.Sue, stage.Class);
        var copy = await stage.TakeAsync(stage.Sue);

        await stage.Factory.ExecuteDbContextAsync(async db => (await db.Workspaces.SingleAsync(w => w.Slug == Lab)).Id.Should().NotBeEmpty());
        await using (var scope = stage.Factory.Services.CreateAsyncScope())
        {
            var lab = await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Workspaces.Where(w => w.Slug == Lab).Select(w => w.Id).SingleAsync();
            await scope.ServiceProvider.GetRequiredService<ISimulationRepository>().MakePrivateInWorkspaceAsync(lab);
        }

        (await stage.Sue.GetAsync("/api/class")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await stage.Sue.GetFromJsonAsync<JsonElement>($"/api/simulations/{copy}")).GetProperty("class").ValueKind.Should().Be(JsonValueKind.Null);
        (await stage.LinksAsync(stage.Sue, copy)).Should().BeEmpty();
    }

    private static Guid Id(JsonElement item) => item.GetProperty("id").GetGuid();

    private sealed class Stage : IAsyncDisposable
    {
        private Stage()
        {
            Factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: Storage);
            Mia = Factory.SignedIn("user|mia", TestClaims.Team("member"));
            Tom = Factory.SignedIn("user|tom", TestClaims.Team("member"));
            Vera = Factory.SignedIn("user|vera", TestClaims.Team("viewer"));
            Sue = Factory.SignedIn("user|sue");
            Ben = Factory.SignedIn("user|ben");
        }

        public ChaoxApiFactory Factory { get; }
        public InMemoryObjectStorage Storage { get; } = new();
        public HttpClient Mia { get; }
        public HttpClient Tom { get; }
        public HttpClient Vera { get; }
        public HttpClient Sue { get; }
        public HttpClient Ben { get; }
        public Guid Simulation { get; private set; }
        public JsonElement Class { get; private set; }
        public string Classes => $"/api/simulations/{Simulation}/classes";

        public static async Task<Stage> CreateAsync()
        {
            var stage = new Stage();
            foreach (var person in new[] { stage.Mia, stage.Tom, stage.Vera, stage.Sue, stage.Ben })
                (await person.GetAsync("/api/auth/me")).EnsureSuccessStatusCode();
            var created = await stage.Mia.PostAsJsonAsync($"/api/workspaces/{Lab}/simulations", new { name = "Tides", isPublic = false });
            stage.Simulation = Id(await created.Content.ReadFromJsonAsync<JsonElement>());
            await stage.SaveAsync(stage.Mia, stage.Simulation, HandedOut);
            (await DataFilesApiTests.PutAsync(stage.Mia, stage.Simulation, "moon.csv", "a,b\n"u8.ToArray())).EnsureSuccessStatusCode();
            (await stage.Mia.PutAsJsonAsync($"/api/simulations/{stage.Simulation}/readme", new { readme = "Change the moon." })).EnsureSuccessStatusCode();
            stage.Class = await stage.CreateAsync("Physics 101");
            return stage;
        }

        public async Task SaveAsync(HttpClient author, Guid simulation, string sourceCode) =>
            (await author.PutAsJsonAsync($"/api/simulations/{simulation}/current", new { sourceCode })).EnsureSuccessStatusCode();

        public async Task<JsonElement> CreateAsync(string name)
        {
            var made = await Mia.PostAsJsonAsync(Classes, new { name });
            made.StatusCode.Should().Be(HttpStatusCode.OK, await made.Content.ReadAsStringAsync());
            return await made.Content.ReadFromJsonAsync<JsonElement>();
        }

        public async Task CloseAsync(bool closed) =>
            (await Mia.PatchAsJsonAsync($"{Classes}/{Id(Class)}", new { closed })).EnsureSuccessStatusCode();

        public async Task<Guid> TakeAsync(HttpClient student)
        {
            var taken = await student.PostAsync("/api/class/copy", null);
            taken.StatusCode.Should().Be(HttpStatusCode.OK, await taken.Content.ReadAsStringAsync());
            return (await taken.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("copyId").GetGuid();
        }

        public async Task<List<JsonElement>> ClassesAsync() =>
            (await Mia.GetFromJsonAsync<JsonElement>(Classes)).EnumerateArray().ToList();

        public async Task<List<JsonElement>> CopiesAsync(HttpClient? teacher = null) =>
            (await (teacher ?? Mia).GetItemsAsync($"{Classes}/{Id(Class)}/copies")).EnumerateArray().ToList();

        public async Task<List<JsonElement>> LinksAsync(HttpClient editor, Guid simulation) =>
            (await editor.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/links")).EnumerateArray().ToList();

        public async Task<List<JsonElement>> NotificationsAsync(HttpClient reader) =>
            (await reader.GetItemsAsync("/api/notifications")).EnumerateArray().ToList();

        /// <summary>The person opens the address of a class, a copy or a link.</summary>
        public void Use(HttpClient client, JsonElement? link)
        {
            client.DefaultRequestHeaders.Remove(Header);
            if (link is { } used)
                client.DefaultRequestHeaders.Add(Header, new Uri(used.GetProperty("url").GetString()!).Fragment[1..]);
        }

        public ValueTask DisposeAsync() => Factory.DisposeAsync();
    }
}
