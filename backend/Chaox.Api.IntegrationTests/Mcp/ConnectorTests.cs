using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Api.Mcp;
using Chaox.Application.ComputeReviews;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Services;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>Real MCP transport and first-party browser with synthetic Accounts, storage and cloudrunner.</summary>
public sealed class ConnectorTests
{
    private const string Root = "https://chaox.example.org";
    private static readonly string Token = "jgmcp_" + new string('t', 43);
    private const string ConnectionId = "con_01m9snj2qjek1wyxfxw0n6hegv";
    private const string Source = "import chaox as cx\n# private draft";
    private const string Subject = "user|alice";
    private static readonly string Workspace = TestClaims.Personal("alice",
        TestClaims.Plan(null, ("concurrent_cloud_runs", 1), ("max_run_minutes", 10), ("simulations", 5)), revision: 1);
    private static readonly string Team = TestClaims.Team("viewer", "other-team", TestClaims.Plan(["cloud"]), revision: 5);

    /// <summary>What Accounts answers about one connected assistant, and the app that asks.</summary>
    private sealed class Connected
    {
        public string Scopes = "chaox.read chaox.write chaox.run offline_access";
        public string Selected = Workspace;
        public bool Active = true;
        public long Exp = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds();
        public readonly FakeCloudRunner Runner = new();
        public readonly MutableTime Clock = new(DateTimeOffset.UtcNow);

        public ChaoxApiFactory Create(bool serverRuns = true)
        {
            var factory = new ChaoxApiFactory(new Dictionary<string, string?>
            {
                ["App:PublicUrl"] = Root, ["CloudRunner:BaseUrl"] = "http://runner.test", ["Features:execution"] = serverRuns ? "true" : "false",
                ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            }, services =>
            {
                services.AddSingleton<TimeProvider>(Clock);
                RunsApiTests.Replace(services, Runner, new InMemoryObjectStorage());
            });
            factory.Accounts.Introspect = Introspect;
            return factory;
        }

        private object Introspect(JsonObject question)
        {
            ((string?)question["resource"]).Should().Be(Root + "/mcp");
            ((string?)question["product"]).Should().Be("chaox");
            if (question["token"] is { } token)
                ((string?)token).Should().Be(Token);
            else
                ((string?)question["connectionId"], (string?)question["sub"]).Should().Be((ConnectionId, Subject));
            return new
            {
                active = Active, sub = Subject, aud = Root + "/mcp", scope = Scopes, exp = Exp,
                connection_id = ConnectionId, client_id = "fixture", client_name = "Claude",
                workspace = JsonNode.Parse(Selected)
            };
        }
    }

    private static async Task<HttpClient> Browser(ChaoxApiFactory factory)
    {
        var browser = OidcTestTokens.Client(factory, OidcTestTokens.Token(Subject, $"[{Workspace},{Team}]"));
        (await browser.PersonalSlugAsync()).Should().Be("alice");
        return browser;
    }

    private static async Task<JsonObject> Call(McpRpc mcp, string name, object? args = null)
    {
        var response = await mcp.CallAsync(name, args);
        response.ContainsKey("isError").Should().BeFalse(response.ToJsonString());
        return response["structuredContent"]!.AsObject();
    }

    private static async Task<string> CreateSimulation(McpRpc mcp) =>
        (string)(await Call(mcp, "create_simulation", new { name = "Orbit", code = Source }))["simulation_id"]!;

    private static async Task ShouldBeProblem(HttpResponseMessage response, HttpStatusCode status, string type)
    {
        var body = await response.Content.ReadAsStringAsync();
        response.StatusCode.Should().Be(status, body);
        ((string?)JsonNode.Parse(body)?["type"]).Should().Be(type);
    }

    private static Run RunOf(Sweep sweep)
    {
        var run = new Run(sweep.WorkspaceId, sweep.CreatedByUserId, sweep.SimulationId, sweep.SimulationVersionId, sweep.Kind, sweep.Origin,
            sweep.CodeSha256, """{"n":2}""", seed: 1, null, null, null, 1000, 1024, 60, null);
        run.BelongToSweep(sweep.Id, 0);
        return run;
    }

    private static string Review(JsonObject proposal) =>
        "/api/mcp/reviews/" + new Uri((string)proposal["review_url"]!).Segments.Last();

    [PostgresFact]
    public async Task DiscoveryAndValidation_AreBoundToTheMcpResourceAndCurrentGrant()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        var browser = await Browser(factory);
        var anon = McpEndpointTests.Client(factory, Root);
        var auth = await new McpRpc(anon).PostAsync(new JsonObject());
        auth.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        auth.Headers.WwwAuthenticate.ToString().Should().Contain(Root + "/.well-known/oauth-protected-resource/mcp");
        foreach (var suffix in new[] { "/mcp", "" })
        {
            var metadata = await anon.GetFromJsonAsync<JsonObject>("/.well-known/oauth-protected-resource" + suffix);
            ((string?)metadata!["resource"]).Should().Be(Root + "/mcp");
            ((string?)metadata["authorization_servers"]![0]).Should().Be(FakeAccounts.Url);
        }
        var mcp = McpAuthTests.Mcp(factory, Token);
        await ShouldBeProblem(await mcp.Http.GetAsync("/api/workspaces"), HttpStatusCode.Forbidden, "insufficient-scope");
        ((string?)(await mcp.InitializeAsync())["instructions"]).Should().Be(ConnectorTools.Instructions);
        var tools = (await mcp.ResultAsync("tools/list"))["tools"]!.AsArray();
        tools.Should().OnlyContain(t => t!["title"] != null && t["_meta"]!["securitySchemes"] != null);
        tools.ToJsonString().Should().Contain("propose_run");
        var update = tools.Single(t => (string?)t!["name"] == "update_simulation");
        ((bool?)update!["annotations"]!["destructiveHint"]).Should().BeTrue();
        // Membership uses wall-clock time. Issue the full developer key after the browser joined.
        accounts.Clock.Now = DateTimeOffset.UtcNow;
        var personal = McpAuthTests.Mcp(factory, await ApiKeyTests.MakeKeyAsync(browser, "read", "run", "write"));
        ((string?)(await personal.InitializeAsync())["instructions"]).Should().Be(McpRpc.Contract.Value.Instructions);
        (await personal.ResultAsync("tools/list"))["tools"]!.AsArray().Count.Should().Be(McpRpc.Contract.Value.Tools.Count);
        accounts.Selected = Team;
        (await mcp.ResultAsync("tools/list"))["tools"]!.ToJsonString().Should().NotContain("propose_run").And.NotContain("create_simulation");
        accounts.Selected = Workspace;
        accounts.Scopes = "chaox.read";
        var reader = (await mcp.ResultAsync("tools/list"))["tools"]!.ToJsonString();
        reader.Should().Contain("list_runs").And.NotContain("get_source").And.NotContain("create_simulation").And.NotContain("propose_run");
        (await browser.GetFromJsonAsync<JsonArray>("/api/workspaces"))!.Count.Should().Be(2);
        accounts.Active = false;
        (await mcp.PostAsync(new JsonObject())).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresFact]
    public async Task AConnection_WorksBeforeItsPersonEverOpenedTheApp()
    {
        await using var factory = new Connected().Create();
        factory.Accounts.Remember(Subject, $"[{Workspace},{Team}]");
        var mcp = McpAuthTests.Mcp(factory, Token);
        await mcp.InitializeAsync();
        await CreateSimulation(mcp);
        var browser = await Browser(factory);
        (await browser.GetFromJsonAsync<JsonArray>("/api/workspaces"))!.Count.Should().Be(2);
    }

    [PostgresFact]
    public async Task AChangedPlan_KeepsTheConnection_AndACopyThatStaysDifferentNeedsSignIn()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        await mcp.InitializeAsync();

        // Every catalog change raises the revision of every workspace, whatever it changed.
        accounts.Selected = Workspace.Replace("\"v\": 1,", "\"v\": 7,");
        (await mcp.ResultAsync("tools/list"))["tools"]!.ToJsonString().Should().Contain("propose_run");

        // A plan with less in one place and more in another: the person needn't open the app first.
        var changed = Workspace.Replace("\"v\": 1,", "\"v\": 8,").Replace("\"simulations\":5", "\"simulations\":4")
            .Replace("\"concurrent_cloud_runs\":1", "\"concurrent_cloud_runs\":2");
        changed.Should().Contain("\"simulations\":4").And.Contain("\"concurrent_cloud_runs\":2");
        factory.Accounts.Remember(Subject, $"[{changed},{Team}]");
        accounts.Selected = changed;
        (await mcp.ResultAsync("tools/list"))["tools"]!.ToJsonString().Should().Contain("propose_run");

        accounts.Selected = Team.Replace("\"v\": 5,", "\"v\": 4,");
        await ShouldBeProblem(await mcp.PostAsync(new JsonObject()), HttpStatusCode.Forbidden, "connection-needs-sign-in");
        var next = changed.Replace("\"v\": 8,", "\"v\": 9,");
        foreach (var live in new[]
        {
            next.Replace("[\"ai\",\"cloud\"]", "[\"ai\"]"), next.Replace("\"simulations\":4", "\"simulations\":3"),
            next.Replace("\"tier\":\"pro\"", "\"tier\":\"team\"")
        })
        {
            live.Should().NotBe(next);
            accounts.Selected = live;
            await ShouldBeProblem(await mcp.PostAsync(new JsonObject()), HttpStatusCode.Forbidden, "connection-needs-sign-in");
        }
    }

    [PostgresFact]
    public async Task WritingPrivateDrafts_DoesNotReadSourceOrGrantOtherTools()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        var id = await CreateSimulation(mcp);
        var current = await Call(mcp, "get_simulation", new { simulation_id = id });
        current.ToJsonString().Should().NotContain("private draft").And.NotContain("data_files");
        ((bool?)current["public"]).Should().BeFalse();
        foreach (var tool in new[] { "get_source", "check_simulation", "save_simulation", "run_simulation",
                     "get_data_file", "get_run_data", "put_data_file", "delete_data_file", "sweep", "cancel_sweep" })
            ((bool?)(await mcp.CallAsync(tool, new { simulation_id = id }))["isError"]).Should().BeTrue(tool);
        var edit = new { simulation_id = id, revision = (string?)current["revision"], code = "import chaox\n# revision two" };
        var invalid = await mcp.CallAsync("update_simulation", new { simulation_id = id, revision = "short", code = edit.code });
        ((bool?)invalid["isError"]).Should().BeTrue();
        ((string?)invalid["content"]![0]!["text"]).Should().StartWith("Invalid arguments:").And.Contain("revision",
            "a refused call names the argument to fix");
        var updated = await Call(mcp, "update_simulation", edit);
        ((string?)updated["url"]).Should().Be($"{Root}/w/alice/simulations/{id}");
        factory.Accounts.Unavailable = true;
        (await mcp.PostAsync(new JsonObject())).StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        factory.Accounts.Unavailable = false;
        ((bool?)(await mcp.CallAsync("update_simulation", edit))["isError"]).Should().BeTrue();
        accounts.Scopes = "chaox.read chaox.source";
        ((string?)(await Call(mcp, "get_source", new { simulation_id = id }))["code"]).Should().Be(edit.code);
        accounts.Selected = Team;
        ((bool?)(await mcp.CallAsync("get_simulation", new { simulation_id = id }))["isError"]).Should().BeTrue();
        accounts.Runner.Checks.Should().NotBeEmpty().And.OnlyContain(c => c.Static && c.Data == null, "saving reads the code and runs none of it");
        accounts.Runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task SavedCode_IsReadForMistakes_AndProposalsAreCheckedAgainstItsParameters()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        var browser = await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        async Task<string> Refused(string tool, object args)
        {
            var answer = await mcp.CallAsync(tool, args);
            ((bool?)answer["isError"]).Should().BeTrue(answer.ToJsonString());
            return (string)answer["content"]![0]!["text"]!;
        }

        accounts.Runner.CheckResponse = _ => new CheckResult(JsonDocument.Parse("""
            {"ok":false,"problems":[{"severity":"warning","message":"'jax' isn't available in Chaox","line":1,"phase":"load"},
             {"severity":"error","message":"SyntaxError: expected ':'","line":3,"phase":"load","traceback":"private"}],"params":[],"chaox":"0.3.0"}
            """).RootElement);
        var broken = await Call(mcp, "create_simulation", new { name = "Broken", code = Source });
        ((string?)broken["message"]).Should().StartWith("Saved, but this code can't run.");
        var error = broken["problems"]![1]!.AsObject();
        error.Select(p => p.Key).Should().Equal("severity", "message", "line");
        ((string?)error["message"], (int?)error["line"]).Should().Be(("SyntaxError: expected ':'", 3));
        var id = (string)broken["simulation_id"]!;
        (await Refused("propose_run", new { simulation_id = id })).Should().Be("The saved code can't run. Line 3: SyntaxError: expected ':'.");

        accounts.Runner.CheckResponse = _ => FakeCloudRunner.Ok("""
            [{"name":"n","kind":"integer","default":5,"min":1,"max":10},{"name":"rate","kind":"number","default":0.1,"live":true}]
            """);
        var revision = (string?)(await Call(mcp, "get_simulation", new { simulation_id = id }))["revision"];
        var saved = await Call(mcp, "update_simulation", new { simulation_id = id, revision, code = Source + " mended" });
        saved.ContainsKey("problems").Should().BeFalse();
        saved.ContainsKey("message").Should().BeFalse();
        var reads = accounts.Runner.Checks.Count;
        (await Refused("propose_run", new { simulation_id = id, @params = new { q = 1, n = 50 } })).Should()
            .Contain("The simulation has no parameter q (it has n, rate).").And.Contain("n must be within 1 to 10");
        (await Refused("propose_run", new { simulation_id = id, changes = new[] { new { step = 2, @params = new { n = 3 } } } }))
            .Should().Contain("n can't change while a run goes on");
        await Call(mcp, "propose_run", new { simulation_id = id, @params = new { n = 3 }, changes = new[] { new { step = 2, @params = new { rate = 0.2 } } } });
        accounts.Runner.Checks.Count.Should().Be(reads, "what the code declares was kept");

        // A server that can't look now stops neither a save nor a proposal.
        accounts.Runner.CheckResponse = _ => throw new CheckBusyException();
        var unread = await Call(mcp, "create_simulation", new { name = "Unread", code = Source });
        ((string?)unread["message"]).Should().Be("Saved, but the code wasn't checked for mistakes.");
        await Call(mcp, "propose_run", new { simulation_id = (string?)unread["simulation_id"], @params = new { q = 1 } });
        accounts.Runner.Checks.Should().OnlyContain(c => c.Static);
        accounts.Runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task PrivateCheckpoints_RequireExplicitPublication_EvenAfterVisibilityChanges()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        accounts.Selected = Team.Replace("viewer", "admin");
        var browser = OidcTestTokens.Client(factory, OidcTestTokens.Token(Subject, $"[{Workspace},{accounts.Selected}]"));
        (await browser.PersonalSlugAsync()).Should().Be("alice");
        var anonymous = factory.Anonymous();
        var mcp = McpAuthTests.Mcp(factory, Token);
        var id = await CreateSimulation(mcp);
        var url = $"/api/simulations/{id}";
        (await browser.PutAsync(url + "/data/secret.txt", new ByteArrayContent("private"u8.ToArray()))).EnsureSuccessStatusCode();
        for (var index = 0; index < 2; index++)
        {
            var current = await Call(mcp, "get_simulation", new { simulation_id = id });
            var change = await Call(mcp, "update_simulation", new
            {
                simulation_id = id, revision = (string?)current["revision"], code = Source + $"\n# {index}"
            });
            var draft = $"{Root}/w/other-team/simulations/{id}";
            ((string?)change["url"]).Should().Be(draft);
            ((string?)(await Call(mcp, "get_simulation", new { simulation_id = id }))["url"]).Should().Be(draft);
        }
        (await browser.DeleteAsync(url + "/data/secret.txt")).EnsureSuccessStatusCode();
        (await browser.PostAsync(url + "/versions", null)).EnsureSuccessStatusCode();
        (await browser.PutAsJsonAsync(url + "/visibility", new { isPublic = true })).EnsureSuccessStatusCode();
        var privateHistory = (await browser.GetFromJsonAsync<JsonObject>(url))!["versions"]!.AsArray();
        var archived = privateHistory[0]!["id"]!.ToString();
        ((bool?)privateHistory[0]!["isPublished"]).Should().BeFalse();
        var visible = (await anonymous.GetFromJsonAsync<JsonObject>(url))!["versions"]!.AsArray();
        visible.Count.Should().Be(1);
        ((int?)visible[0]!["versionNumber"]).Should().Be(3);
        (await anonymous.GetAsync(url + $"/versions/{archived}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.GetAsync(url + "/data/secret.txt?version=1")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var publish = url + $"/versions/{archived}/publish";
        (await browser.PostAsJsonAsync(publish, new { expectedPublic = false })).StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await browser.PostAsJsonAsync(publish, new { expectedPublic = true })).EnsureSuccessStatusCode();
        (await anonymous.GetAsync(url + $"/versions/{archived}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await anonymous.GetStringAsync(url + "/data/secret.txt?version=1")).Should().Be("private");
        (await anonymous.GetAsync(url + "/data/secret.txt?version=2")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task InterruptedDispatch_CannotBeSpentAgain_AndBecomesAnExplicitFailure()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        var browser = await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        var id = await CreateSimulation(mcp);
        var review = Review(await Call(mcp, "propose_run", new { simulation_id = id, steps = 1 }));
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            db.ComputeReviews.Single().Decide(approve: true, accounts.Clock.Now.UtcDateTime);
            await db.SaveChangesAsync();
        }
        ((string?)(await browser.GetFromJsonAsync<JsonObject>(review))!["status"]).Should().Be("dispatching");
        await ShouldBeProblem(await browser.PostAsync(review + "/approve", null), HttpStatusCode.Conflict, "review-decided");
        accounts.Clock.Now = accounts.Clock.Now.AddMinutes(5);
        ((string?)(await browser.GetFromJsonAsync<JsonObject>(review))!["status"]).Should().Be("failed");
        using (var scope = factory.Services.CreateScope())
        {
            // Reading reports the timeout; only the hourly cleanup records it.
            var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            db.ComputeReviews.Single().Status.Should().Be(ComputeReviewStatus.Dispatching);
            await scope.ServiceProvider.GetRequiredService<IComputeReviewRepository>().CleanUpAsync(accounts.Clock.Now.UtcDateTime, default);
            db.ChangeTracker.Clear();
            db.ComputeReviews.Single().Status.Should().Be(ComputeReviewStatus.Failed);
        }
        accounts.Active = false;
        var receipt = (await browser.GetFromJsonAsync<JsonObject>(review))!;
        ((string?)receipt["status"]).Should().Be("failed");
        ((bool?)receipt["receiptOnly"]).Should().BeTrue();
        receipt["parameters"]!.AsObject().Should().BeEmpty();
        receipt["url"].Should().BeNull();
        await ShouldBeProblem(await browser.PostAsync(review + "/approve", null), HttpStatusCode.Forbidden, "review-not-allowed");
        accounts.Runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task SingleRun_OnlyAnInteractiveOwnerCanSpendOnce_AfterLiveRevalidation()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        var browser = await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        accounts.Runner.CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"rate","kind":"number","default":0.1,"live":true}]""");
        var id = await CreateSimulation(mcp);
        var proposal = await Call(mcp, "propose_run", new
        {
            simulation_id = id, steps = 30, seed = 13, changes = new[] { new { step = 10, @params = new { rate = 0.05 } } }
        });
        var review = Review(proposal);
        ((int?)proposal["run_count"]).Should().Be(1);
        var preview = await browser.GetFromJsonAsync<JsonObject>(review);
        ((int?)preview!["parameters"]!["settings"]!["steps"]).Should().Be(30);
        const string changes = """[{"step":10,"params":{"rate":0.05}}]""";
        preview["parameters"]!["settings"]!["changes"]!.ToJsonString().Should().Be(changes);
        ((string?)preview["status"]).Should().Be("pending");
        await ShouldBeProblem(await mcp.Http.PostAsync(review + "/approve", null), HttpStatusCode.Forbidden, "insufficient-scope");
        accounts.Active = false;
        await ShouldBeProblem(await browser.PostAsync(review + "/approve", null), HttpStatusCode.Forbidden, "review-not-allowed");
        accounts.Active = true;
        factory.Meter.Reserved.Should().BeEmpty();
        accounts.Runner.Submissions.Should().Be(0);
        var decisions = await Task.WhenAll(browser.PostAsync(review + "/approve", null), browser.PostAsync(review + "/approve", null));
        decisions.Select(d => d.StatusCode).Should().BeEquivalentTo([HttpStatusCode.OK, HttpStatusCode.Conflict]);
        (await browser.PostAsync(review + "/approve", null)).StatusCode.Should().Be(HttpStatusCode.Conflict);
        accounts.Runner.Submissions.Should().Be(1);
        accounts.Runner.Submitted.Values.Single().ChangesJson.Should().Be(changes);
        factory.Meter.Reserved.Should().ContainSingle();
        var run = (await Call(mcp, "list_runs", new { simulation_id = id }))["runs"]![0]!;
        var runId = (string?)run["run_id"];
        ((string?)(await browser.GetFromJsonAsync<JsonObject>(review))!["url"]).Should().EndWith("?run=" + runId);
        var read = await Call(mcp, "get_run", new { run_id = runId });
        read.ToJsonString().Should().NotContain("recording").And.NotContain("logs");
        read["changes"]!.ToJsonString().Should().Be(changes);
        accounts.Selected = Team;
        ((bool?)(await mcp.CallAsync("get_run", new { run_id = runId }))["isError"]).Should().BeTrue();
        foreach (var sweep in new[] { "the last one", Guid.NewGuid().ToString() })
            ((string?)(await mcp.CallAsync("list_runs", new { sweep_id = sweep }))["content"]![0]!["text"]).Should().StartWith("Sweep not found");
    }

    [PostgresFact]
    public async Task WhereServerRunsWentOff_AnAssistantThatCouldStartThem_KeepsTheRest()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create(serverRuns: false);
        await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);

        var id = await CreateSimulation(mcp);

        ((bool?)(await mcp.CallAsync("propose_run", new { simulation_id = id }))["isError"]).Should().BeTrue();
    }

    [PostgresFact]
    public async Task Sweep_MustMatchItsReviewedVersionAndSize_CanBeDeclinedOrExpire()
    {
        var accounts = new Connected();
        await using var factory = accounts.Create();
        var browser = await Browser(factory);
        var mcp = McpAuthTests.Mcp(factory, Token);
        var id = await CreateSimulation(mcp);
        var args = new { simulation_id = id, axes = new { n = new[] { 2, 3 } }, seeds = 3 };
        var rejected = Review(await Call(mcp, "propose_sweep", args));
        (await browser.PostAsync(rejected + "/reject", null)).StatusCode.Should().Be(HttpStatusCode.OK);
        await ShouldBeProblem(await browser.PostAsync(rejected + "/approve", null), HttpStatusCode.Conflict, "review-decided");
        var old = Review(await Call(mcp, "propose_sweep", args));
        var revision = (string?)(await Call(mcp, "get_simulation", new { simulation_id = id }))["revision"];
        await Call(mcp, "update_simulation", new { simulation_id = id, revision, code = "import chaox" });
        await ShouldBeProblem(await browser.PostAsync(old + "/approve", null), HttpStatusCode.Conflict, "review-changed");
        (await browser.PostAsync(old + "/reject", null)).StatusCode.Should().Be(HttpStatusCode.OK, "a changed request can still be declined");
        var proposal = await Call(mcp, "propose_sweep", args);
        ((int?)proposal["run_count"]).Should().Be(6);
        accounts.Runner.Checks.Should().OnlyContain(c => c.Static);
        factory.Meter.Reserved.Should().BeEmpty();
        (await Call(mcp, "list_runs", new { simulation_id = id }))["sweeps"]!.AsArray().Should().BeEmpty("nothing was approved");
        var decision = await browser.PostAsync(Review(proposal) + "/approve", null);
        decision.StatusCode.Should().Be(HttpStatusCode.OK, await decision.Content.ReadAsStringAsync());
        using var scope = factory.Services.CreateScope();
        var stored = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Sweeps.Single();
        stored.Total.Should().Be(6);
        stored.AllowsResources(60, 1, 1).Should().BeTrue();
        stored.AllowsResources(61, 1, 1).Should().BeFalse();
        stored.AllowsResources(60, int.MaxValue, 1).Should().BeFalse();
        stored.AllowsResources(60, 1, int.MaxValue).Should().BeFalse();
        ((string?)(await browser.GetFromJsonAsync<JsonObject>(Review(proposal)))!["url"]).Should().Contain(stored.Id.ToString("D"));
        foreach (var where in new object[] { new { simulation_id = id }, new { } })
        {
            var listed = (await Call(mcp, "list_runs", where))["sweeps"]!.AsArray().Should().ContainSingle().Subject!;
            ((string?)listed["sweep_id"], (string?)listed["simulation_id"], (int?)listed["run_count"]).Should().Be((stored.Id.ToString(), id, 6));
        }
        // The scheduler, which tests don't run, creates its runs.
        scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Runs.Add(RunOf(stored));
        await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().SaveChangesAsync();
        var results = await Call(mcp, "list_runs", new { sweep_id = stored.Id });
        ((string?)results["sweeps"]![0]!["sweep_id"]).Should().Be(stored.Id.ToString());
        results["runs"]!.AsArray().Should().ContainSingle().Subject!["params"]!.ToJsonString().Should().Be("""{"n":2}""");
        (await Call(mcp, "list_runs", new { simulation_id = id }))["runs"]!.AsArray().Should().BeEmpty("its runs are listed with it");
        var expires = Review(await Call(mcp, "propose_sweep", args));
        accounts.Clock.Now = accounts.Clock.Now.AddMinutes(16);
        await ShouldBeProblem(await browser.PostAsync(expires + "/approve", null), HttpStatusCode.Conflict, "review-expired");
        ((string?)(await browser.GetFromJsonAsync<JsonObject>(expires))!["status"]).Should().Be("expired");
    }

    [PostgresTheory]
    [InlineData("""{"axes":{"n":{"from":1,"to":5}},"mode":"random","samples":4}""")]
    [InlineData("""{"axes":{"n":{"from":1,"to":5}},"mode":"search","samples":4,"goal":{"metric":"final","aim":3}}""")]
    public void ReviewedIntegerRanges_PreserveSeedsAndRoundTripThroughTheCommandParser(string proposed)
    {
        var raw = JsonNode.Parse(proposed)!.AsObject();
        var schema = new SweepParam[] { new("n", "integer", 1, 10, []) };
        var initial = SweepSpec.Parse(raw, schema, 100, null);
        var settings = ComputeReviewSettings.ReviewedSweep(raw, initial);
        // Approval reads the persisted JSON, so all numbers are JSON numbers, including generated seeds.
        var resolved = SweepSpec.Parse(JsonNode.Parse(settings.ToJsonString())!.AsObject(), schema, 100, null);
        resolved.SampleSeed.Should().Be(initial.SampleSeed);
        resolved.Total.Should().Be(initial.Total);
        resolved.Goal.Should().BeEquivalentTo(initial.Goal);
        resolved.Axes.Single().Range!.Integer.Should().BeTrue();
    }

    [PostgresFact]
    public void PlaybackMetadata_OmitsPrivateCapabilities_AndModelOutputHasNoLinksOrErrors()
    {
        var files = JsonNode.Parse("""
            {"sim.py":"private-source","run.json":"raw-manifest","logs.jsonl":"private-logs",
             "llm.jsonl":"private-llm","metrics.csv":"signed-metrics","frames/000000.cxf.gz":"signed-chunk"}
            """)!.AsObject();
        var manifest = JsonNode.Parse("""
            {"format":"chaox-run/1","error":{"source_line":"private"},"params":{"n":3,"order":"first","input":"private"},
            "logs":{"file":"logs.jsonl"},"metrics":{"file":"metrics.csv","extra":"private"},
            "frames":{"chunks":[{"file":"frames/000000.cxf.gz","ignored":"private"}]}}
            """)!.AsObject();
        var replay = ConnectorTools.Playback(manifest, files)!.ToJsonString();
        replay.Should().Contain("signed-chunk").And.Contain("signed-metrics").And.NotContain("private").And.NotContain("raw-manifest");
        manifest["recording"] = files;
        manifest["metrics"] = new JsonObject(); // Model output takes computed metric statistics, never the storage manifest.
        manifest["summary"] = new JsonObject { ["text"] = "private", ["score"] = 5 };
        manifest["params"]!["input"] = "private" + new string('x', 64);
        var summary = ConnectorTools.Summary(manifest);
        summary.ToJsonString().Should().NotContain("private").And.NotContain("signed").And.Contain("score");
        summary["params"]!.ToJsonString().Should().Be("""{"n":3,"order":"first"}""");
    }
}
