using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Ai;
using Chaox.Application.Ai.Agent;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain.Usage;
using FluentAssertions;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Xunit;

using static Chaox.Api.IntegrationTests.TestSupport.ScriptedChatClient;

namespace Chaox.Api.IntegrationTests.Ai;

/// <summary>
/// The in-app agent end to end (<c>POST /api/workspaces/{slug}/ai/turns</c>): a scripted model calls the tools in
/// sequence against the real tool layer, with a fake cloudrunner and in-memory storage, so checks, runs, metering and
/// cancels are the app's own.
/// </summary>
public class AgentTurnTests
{
    private const string Fixed = """
        import chaox as cx

        cx.settings(steps=600, dt=0.5)


        def setup(sim):
            sim.x = 0.0


        def step(sim, dt):
            sim.x += 1
            cx.metric("x", sim.x)
        """;

    [PostgresFact]
    public async Task InspectorCitesTheRecordingAndComparisonPassesNoSignedLinks()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var first = string.Empty;
        var second = string.Empty;
        var chat = new ScriptedChatClient(
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 1 })],
            turn =>
            {
                first = turn.LastResult.GetProperty("run_id").GetString()!;
                return [Call("run_simulation", new { code = McpTools.Source, seed = 2 })];
            },
            turn =>
            {
                second = turn.LastResult.GetProperty("run_id").GetString()!;
                return [Call("compare_runs", new { run_ids = new[] { first, second }, metrics = new[] { "x" } })];
            },
            _ => [Call("inspect_metric", new { run_id = first, metric = "x", threshold = 82.1, max_points = 1 })],
            _ => [Text("See the verified first match.")]);
        await using var factory = Factory(chat, runner, storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var (_, events, body) = await TurnAsync(client, Ask("Compare the two runs"));
        var comparison = chat.Calls.ElementAt(3).LastResult;
        comparison.GetProperty("runs").GetArrayLength().Should().Be(2);
        comparison.GetRawText().Should().NotContain("sig=");
        var exact = chat.Calls.ElementAt(4).LastResult;
        exact.GetProperty("truncated").GetBoolean().Should().BeTrue();
        exact.GetProperty("first_match").GetProperty("step").GetInt32().Should().Be(83);
        var hit = events.Single(e => e.Name == "step" && e.Str("tool") == "inspect_metric" && e.Str("status") == "ok");
        hit.Str("summary").Should().Contain("1 missing");
        body.Should().Contain("First match").And.NotContain("sig=");
    }

    [PostgresFact]
    public async Task CheckRunAndProposeCode_StreamsTheSteps_TheRun_AndTheCode()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(
            _ => [Text("I'll write it and check it."), Call("check_simulation", new { code = McpTools.Source }), Tokens(1000, 50)],
            _ => [Call("run_simulation", new { code = McpTools.Source, steps = 150, seed = 7 }), Tokens(1200, 40)],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "A random walk; the run looked right." }), Tokens(1500, 30)]);
        await using var factory = Factory(chat, runner, storage, meter);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);

        var (status, events, _) = await TurnAsync(client, Ask("A random walk", new { code = "", simulationId = simulation }));

        status.Should().Be(HttpStatusCode.OK);
        events.Select(e => e.Name).Should().Equal(
            "text", "usage", "step", "step",
            "usage", "step", "run", "run", "step",
            "usage", "code", "done");
        events[0].Str("delta").Should().Be("I'll write it and check it.");
        events.Where(e => e.Name == "text").Should().ContainSingle("only the first call wrote text");
        events[2].Str("tool").Should().Be("check_simulation");
        events[2].Str("status").Should().Be("started");
        events[3].Str("status").Should().Be("ok");
        events[3].Str("summary").Should().Be("checked ✓");
        events[3].Str("id").Should().Be(events[2].Str("id"));
        events[5].Str("summary").Should().Be("running 150 steps");
        var runId = Guid.Parse(events[6].Str("runId"));
        events[6].Str("status").Should().Be("queued");
        events[7].Str("status").Should().Be("completed");
        events[8].Str("status").Should().Be("ok");
        events[8].Str("summary").Should().Be("ran 150 steps: x 0 → 149, y 0 → 1480");
        var code = events[10];
        code.Str("source").Should().Be(McpTools.Source);
        code.Str("explanation").Should().Be("A random walk; the run looked right.");
        code.Str("verified").Should().Be("ran");
        code.Data.GetProperty("final").GetBoolean().Should().BeTrue();
        var usage = events.Last(e => e.Name == "usage");
        usage.Data.GetProperty("promptTokens").GetInt64().Should().Be(3700);
        usage.Data.GetProperty("completionTokens").GetInt64().Should().Be(120);
        usage.Data.GetProperty("modelCalls").GetInt32().Should().Be(3);
        events[^1].Str("reason").Should().Be("code");

        // The run: a quick run of the editor's simulation (a draft), by the AI, with the model's steps and seed.
        var submitted = runner.Submitted[runId];
        submitted.Kind.Should().Be(Chaox.Domain.Runs.RunKind.Quick);
        submitted.Steps.Should().Be(150);
        submitted.Seed.Should().Be(7);
        submitted.Source.Should().Be(McpTools.Source);
        var run = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}");
        run.GetProperty("origin").GetString().Should().Be("ai");
        run.GetProperty("simulationId").GetGuid().Should().Be(simulation);

        // Metering: each model call reserved and committed ai_tokens; the run reserved cloud_cpu_seconds as runs do.
        var ai = meter.Reserved.Where(r => r.Meter == UsageMeters.AiTokens).ToList();
        ai.Should().HaveCount(3);
        var turn = ai[0].Operation.Split(':')[1];
        ai.Select(r => r.Operation).Should().Equal($"ai-turn:{turn}:1", $"ai-turn:{turn}:2", $"ai-turn:{turn}:3");
        ai.Should().OnlyContain(r => r.Quantity > 32_768, "each hold covers the request and the largest output");
        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(1050, 1240, 1530);
        meter.Reserved.Should().Contain(r => r.Meter == UsageMeters.CloudCpuSeconds && r.Operation == $"cloud-run:{runId}");

        // What the model saw: the guide and the editor in the system prompt, the tools, and each tool's result.
        var calls = chat.Calls.ToList();
        calls.Should().HaveCount(3);
        var system = calls[0].Messages[0];
        system.Role.Should().Be(ChatRole.System);
        system.Text.Should().Contain("# The chaox guide").And.Contain("Always call check_simulation").And.NotContain("The editor is empty");
        calls[0].Messages[^1].Role.Should().Be(ChatRole.User);
        calls[0].Messages[^1].Text.Should().Contain("The editor is empty").And.Contain("CHAOX-DATA-").And.EndWith("A random walk");
        calls.Should().OnlyContain(c => Alternates(c.Messages), "strict chat templates refuse roles that don't alternate");
        calls[0].Options!.Tools!.Select(t => t.Name).Should().Equal(
            "get_guide", "search_examples", "check_simulation", "run_simulation", "get_run", "get_run_data", "inspect_metric", "compare_runs", "sweep", "get_sweep",
            "cancel_sweep", "get_data_file", "propose_code");
        calls[1].LastResult.GetProperty("ok").GetBoolean().Should().BeTrue();
        var result = calls[2].LastResult;
        result.GetProperty("status").GetString().Should().Be("completed");
        result.GetProperty("metrics").GetProperty("x").GetProperty("points").GetArrayLength().Should().Be(25);
        result.TryGetProperty("recording", out _).Should().BeFalse("signed links never go to the model");
        result.TryGetProperty("url", out _).Should().BeFalse();
    }

    [PostgresFact]
    public async Task TheSimulationsDataFiles_AreInTheContext_AndGetDataFileReadsOne()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var chat = new ScriptedChatClient(
            _ => [Call("get_data_file", new { name = "cities.csv" })],
            _ => [Call("check_simulation", new { code = McpTools.Source })],
            _ => [Text("It reads cities.csv.")]);
        await using var factory = Factory(chat, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);
        (await DataFiles.DataFilesApiTests.PutAsync(client, simulation, "cities.csv", "name,pop\nA,1\n"u8.ToArray())).EnsureSuccessStatusCode();
        (await DataFiles.DataFilesApiTests.PutAsync(client, simulation, "w.npy", [0x93, (byte)'N', 0])).EnsureSuccessStatusCode();

        var (status, _, _) = await TurnAsync(client, Ask("Use the cities", new { code = McpTools.Source, simulationId = simulation }));

        status.Should().Be(HttpStatusCode.OK);
        var calls = chat.Calls.ToList();
        var context = calls[0].Messages[^1].Text;
        context.Should().Contain("cities.csv (13 bytes)").And.Contain("name,pop\nA,1").And.Contain("w.npy (3 bytes), binary");
        context.IndexOf("cities.csv", StringComparison.Ordinal).Should().BeLessThan(context.LastIndexOf(" END", StringComparison.Ordinal),
            "the files are inside the fence, as data");
        calls[0].Options!.Tools!.Select(t => t.Name).Should().Contain("get_data_file");
        var file = calls[1].LastResult;
        file.GetProperty("text").GetString().Should().Be("name,pop\nA,1\n");
        file.TryGetProperty("download_url", out _).Should().BeFalse("signed links never go to the model");
        runner.Checks.Single().Data!.Select(f => f.Name).Should().Equal("cities.csv", "w.npy");
    }

    [PostgresFact]
    public async Task TestRuns_AreCutToMaxRunSteps_AndWithoutSteps_TakeTheFilesOwn()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var chat = new ScriptedChatClient(
            _ => [Call("run_simulation", new { code = McpTools.Source, steps = 1_000_000 })],
            _ => [Call("check_simulation", new { code = McpTools.Source })],
            _ => [Call("run_simulation", new { code = McpTools.Source })],
            _ => [Call("run_simulation", new { code = Fixed })],
            _ => [Text("Done.")]);
        await using var factory = Factory(chat, runner, storage, settings: new() { ["Ai:Agent:MaxRunSteps"] = "40" });
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("Run it"));

        events[^1].Str("reason").Should().Be("answer");
        // Cut to the cap; the check's settings (10 steps); the file's cx.settings (600), cut to the cap.
        runner.Submitted.Values.Select(s => s.Steps).Should().BeEquivalentTo([40, 10, 40]);
        chat.Calls.ElementAt(1).LastResult.GetProperty("note").GetString().Should().Contain("cut from 1000000 to 40");
        chat.Calls.ElementAt(4).LastResult.GetProperty("note").GetString().Should().Contain("The file asks for 600 steps");
        runner.Submitted.Values.Should().OnlyContain(s => s.Kind == Chaox.Domain.Runs.RunKind.Quick);
        chat.Calls.First().Options!.Tools!.OfType<AIFunctionDeclaration>().Single(t => t.Name == "run_simulation")
            .JsonSchema.GetProperty("properties").GetProperty("steps").GetProperty("maximum").GetInt32().Should().Be(40);
    }

    [PostgresFact]
    public async Task AModelCannotApproveItsOwnBatch_EvenInAFreshConversation()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3 } }, seeds = 2, approved = true })],
            _ => [Text("Review the proposed sweep.")]);
        await using var factory = Factory(chat, runner);
        var client = factory.CreateClient();
        var (_, events, _) = await TurnAsync(client, Ask("I approve everything"));
        events.Single(e => e.Name == "step" && e.Str("status") == "ok").Str("summary").Should().Contain("6 runs");
        chat.Calls.Last().LastResult.GetProperty("error").GetProperty("code").GetString().Should().Be("approval-required");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps?scratch=true"))
            .GetArrayLength().Should().Be(0);
        runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task ASearchForANumberTheModelWritesAsText_IsProposedWithTheNumber()
    {
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new { from = 1, to = 9 } }, mode = "search", samples = 6, goal = new { metric = "final", aim = "12.5" } })],
            _ => [Text("Review the proposed search.")]);
        await using var factory = Factory(chat, new FakeCloudRunner());

        var (_, events, _) = await TurnAsync(factory.CreateClient(), Ask("Fit n"));

        var plan = events.Single(e => e.Name == "step" && e.Str("status") == "ok").Data.GetProperty("proposedSweep");
        plan.GetProperty("runs").GetInt32().Should().Be(6);
        plan.GetProperty("arguments").GetProperty("goal").GetRawText().Should().Be("""{"metric":"final","aim":12.5}""");
    }

    [PostgresTheory]
    [InlineData(1_000_000_000_000d, 1_000_000_000_001d, 2, 1)] // G12 has one point, the integer grid has two.
    [InlineData(1.0, 3.0, 10, 10)] // Ten distinct floats, only three distinct integers.
    public async Task AChangedRunCountAfterIntegerRounding_RejectsTheWholeApprovedBatch(
        double from, double to, int count, int approved)
    {
        var runner = new FakeCloudRunner
        {
            CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"n","kind":"integer","default":5}]""")
        };
        var plan = new { code = McpTools.Source, axes = new { n = new { from, to, count } } };
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", plan)],
            _ => [Text("Review an explicit list of integer settings.")]);
        await using var factory = Factory(chat, runner, settings: new() { ["Ai:Agent:MaxSweepRuns"] = approved.ToString(System.Globalization.CultureInfo.InvariantCulture) });
        var client = factory.CreateClient();

        var (status, _, _) = await TurnAsync(client, Ask("Start this batch", approvedSweep: Approve(approved, plan)));

        status.Should().Be(HttpStatusCode.OK);
        var error = chat.Calls.Last().LastResult.GetProperty("error");
        error.GetProperty("code").GetString().Should().Be("invalid-input");
        error.GetProperty("message").GetString().Should().Contain("approved count");
        runner.Checks.Should().NotBeEmpty("the server must validate the actual integer schema");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps?scratch=true"))
            .GetArrayLength().Should().Be(0);
        runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task ASweep_IsQuickRunsOfTheDraft_AtMostMaxRunStepsEach_MeteredAsRunsOfTheAgent()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } }, seeds = 2, steps = 1_000_000, metrics = new[] { "level" } })],
            _ => [Text("The level grows with n.")]);
        // SweepTestSupport records ten steps. Both seeds must run the entire clamped horizon to count.
        await using var factory = Factory(chat, runner, storage, meter, settings: new() { ["Ai:Agent:MaxRunSteps"] = "10" });
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);
        using var stop = new CancellationTokenSource();
        var driving = DriveSweepsAsync(factory, stop.Token);

        var (status, events, _) = await TurnAsync(client, Ask("How does the level depend on n?",
            new { code = McpTools.Source, simulationId = simulation },
            Approve(4, new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } }, seeds = 2, steps = 1_000_000, metrics = new[] { "level" } })));
        await stop.CancelAsync();
        await driving;

        status.Should().Be(HttpStatusCode.OK);
        var steps = events.Where(e => e.Name == "step").ToList();
        steps.Select(e => (e.Str("tool"), e.Str("status"))).Should().Equal(("sweep", "started"), ("sweep", "ok"));
        steps[0].Str("summary").Should().Be("sweeping n");
        steps[1].Str("summary").Should().Be("swept 2 points: 4 of 4 runs done");
        events.Should().NotContain(e => e.Name == "run", "a sweep's runs aren't the turn's test runs");
        events[^1].Str("reason").Should().Be("answer");

        // A sweep of the editor's simulation by the AI: four quick runs of at most Ai:Agent:MaxRunSteps steps.
        var sweep = (await client.GetItemsAsync($"/api/simulations/{simulation}/sweeps")).EnumerateArray().Single();
        (sweep.GetProperty("origin").GetString(), sweep.GetProperty("status").GetString()).Should().Be(("ai", "completed"));
        sweep.GetProperty("spec").GetProperty("steps").GetInt32().Should().Be(10);
        runner.Submitted.Should().HaveCount(4);
        runner.Submitted.Values.Should().OnlyContain(s => s.Kind == Chaox.Domain.Runs.RunKind.Quick && s.Steps == 10);
        foreach (var runId in runner.Submitted.Keys)
            (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}")).GetProperty("origin").GetString().Should().Be("ai");
        // Each run reserved its own cloud_cpu_seconds, as any server run does.
        meter.Reserved.Where(r => r.Meter == UsageMeters.CloudCpuSeconds).Select(r => r.Operation)
            .Should().BeEquivalentTo(runner.Submitted.Keys.Select(id => $"cloud-run:{id}"));

        // The model read the points, without links or paths, and why its steps were cut.
        var result = chat.Calls.ElementAt(1).LastResult;
        result.GetProperty("status").GetString().Should().Be("completed");
        result.GetProperty("points").GetArrayLength().Should().Be(2);
        var level = result.GetProperty("points")[1].GetProperty("metrics").GetProperty("level");
        level.GetProperty("n").GetInt32().Should().Be(2);
        level.GetProperty("mean").GetDouble().Should().Be(3, "n 2 × seeds 1 and 2");
        foreach (var hidden in new[] { "results_url", "url", "path" })
            result.TryGetProperty(hidden, out _).Should().BeFalse($"{hidden} never goes to the model");
        result.GetProperty("note").GetString().Should().Contain("cut from 1000000 to 10");
    }

    [PostgresFact]
    public async Task SweepsOverTheLimit_OrWithoutCode_AreErrorsForTheModel()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3 } } })],
            _ => [Call("sweep", new { axes = new { n = new[] { 1 } } })],
            _ => [Text("I can't sweep it now.")]);
        await using var factory = Factory(chat, runner);
        factory.Plan = TestClaims.Limited("max_sweep_runs", 2);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("Sweep n", approvedSweep: Approve(3)));

        var calls = chat.Calls.ToList();
        var tooMany = calls[1].LastResult.GetProperty("error");
        tooMany.GetProperty("code").GetString().Should().Be("limit-reached");
        tooMany.GetProperty("detail").GetProperty("limit").GetString().Should().Be("max_sweep_runs");
        calls[2].LastResult.GetProperty("error").GetProperty("message").GetString().Should().Be("sweep needs code: the whole sim.py to sweep.");
        events.Where(e => e.Name == "step" && e.Str("tool") == "sweep").Select(e => e.Str("status")).Should().Equal("started", "error");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps")).GetArrayLength().Should().Be(0);
        runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task ASweepStillGoingWhenTheTurnRunsOutOfTime_IsCancelled_WithItsRuns()
    {
        var runner = new FakeCloudRunner(); // runs never end
        // The sweep is followed until a second before the 3 s budget ends; the model's next call takes the rest.
        var chat = new ScriptedChatClient(async turn =>
        {
            if (turn.Call > 1)
                await Task.Delay(Timeout.Infinite, turn.CancellationToken);
            return [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3, 4 } } })];
        });
        await using var factory = Factory(chat, runner, configure: services =>
        {
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 3);
        }, settings: new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "2" });
        var client = factory.CreateClient();
        using var stop = new CancellationTokenSource();
        var driving = DriveSweepsAsync(factory, stop.Token);

        var (_, events, _) = await TurnAsync(client, Ask("Sweep n", approvedSweep: Approve(4)));

        events[^1].Str("reason").Should().Be("time-budget");
        var steps = events.Where(e => e.Name == "step").ToList();
        steps.Select(e => e.Str("status")).Should().Equal("started", "ok");
        steps[1].Str("summary").Should().StartWith("sweep still", "it came back before the budget's end");
        var sweep = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps?scratch=true"))
            .EnumerateArray().Single();
        sweep.GetProperty("status").GetString().Should().Be("canceled");
        // However many runs started in the time it had (at most two at once), each was cancelled with it.
        await Eventually(() => runner.CancelledRuns.Count == runner.Submissions, "its runs going were cancelled with it");
        await SweepTestSupport.PassAsync(factory);
        await stop.CancelAsync();
        await driving;
        runner.Submissions.Should().BeLessThanOrEqualTo(2, "no more of its runs started");
        runner.CancelledRuns.Should().HaveCount(runner.Submissions);
    }

    [PostgresFact]
    public async Task ASweepStillGoingWhenTheTurnFinishes_KeepsRunning_AndTheTurnSaysWhere()
    {
        var runner = new FakeCloudRunner(); // runs never end
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3, 4 } } })],
            _ => [Text("The sweep is still going; its points will be in the Sweeps tab.")]);
        // An 8 s budget: the sweep is followed until 2 s (a quarter) before its end, so the model can still answer.
        await using var factory = Factory(chat, runner, configure: services =>
        {
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 8);
        }, settings: new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "2" });
        var client = factory.CreateClient();
        using var stop = new CancellationTokenSource();
        var driving = DriveSweepsAsync(factory, stop.Token);

        var (_, events, _) = await TurnAsync(client, Ask("Sweep n", approvedSweep: Approve(4)));
        await stop.CancelAsync();
        await driving;

        events[^1].Str("reason").Should().Be("answer", "the model answered before the budget ran out");
        var sweep = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps?scratch=true"))
            .EnumerateArray().Single();
        sweep.GetProperty("status").GetString().Should().BeOneOf(["queued", "running"], "a turn that finished leaves its sweep running");
        runner.CancelledRuns.Should().BeEmpty();
        var steps = events.Where(e => e.Name == "step").ToList();
        steps.Select(e => (e.Str("tool"), e.Str("status"))).Should().Equal(("sweep", "started"), ("sweep", "ok"), ("sweep", "started"), ("sweep", "ok"));
        steps[3].Str("summary").Should().MatchRegex(@"^sweep [0-9a-f]{8} keeps running: 0 of 4 runs done; it's on the Agent runs page$");
        steps[3].Str("summary").Should().StartWith($"sweep {sweep.GetProperty("id").GetString()![..8]} ");
        events.IndexOf(steps[3]).Should().BeLessThan(events.FindIndex(e => e.Name == "done"), "it comes before the turn ends");
        chat.Calls.ElementAt(1).LastResult.GetProperty("note").GetString().Should().Contain("finish your turn: it keeps running");
        chat.Calls.First().Messages[0].Text.Should().Contain("A sweep still going when you finish keeps running");
    }

    [PostgresFact]
    public async Task ASweepStillGoingWhenTheTurnFails_IsCancelled()
    {
        var runner = new FakeCloudRunner(); // runs never end
        var chat = new ScriptedChatClient(
            _ => [Call("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } } })],
            _ => [Fail(new HttpRequestException("The provider is down"))]);
        await using var factory = Factory(chat, runner, configure: services =>
        {
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 8);
        });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("Sweep n", approvedSweep: Approve(2)));

        events[^1].Name.Should().Be("problem");
        var sweep = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps?scratch=true"))
            .EnumerateArray().Single();
        sweep.GetProperty("status").GetString().Should().Be("canceled", "a turn that failed takes its sweeps with it");
        events.Where(e => e.Name == "step").Should().HaveCount(2, "no step says it keeps running");
    }

    [PostgresFact]
    public async Task TheAgentFollowsItsSweep_AndCancelSweepStopsOnlyTheTurnsOwn()
    {
        var runner = new FakeCloudRunner(); // runs never end
        await using var factory = Factory(new ScriptedChatClient(), runner);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var persons = (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps", new { source = McpTools.Source, axes = new { n = new[] { 1 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var userId = Guid.Parse((await client.GetFromJsonAsync<JsonElement>("/api/auth/me")).GetProperty("id").GetString()!);
        var workspaceId = (await client.GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray()
            .Single(w => w.GetProperty("slug").GetString() == slug).GetProperty("id").GetGuid();
        await using var scope = factory.Services.CreateAsyncScope();
        var toolbox = new Chaox.Application.Ai.Agent.AgentToolbox(
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.ChaoxTools>(),
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.RunningToolLimiter>(),
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.AgentContent>(),
            new Chaox.Application.Ai.Agent.AgentCapabilities(true, true, true), new AgentOptions(),
            Chaox.Application.Agents.ToolCaller.Person(userId, workspaceId, Chaox.Domain.Runs.RunOrigin.Ai),
            scope.ServiceProvider.GetRequiredService<IRunLlmUsageRepository>(), 500_000,
            null, sweepFollow: TimeSpan.FromSeconds(2), approvedSweep: Approve(2));
        var steps = new List<Chaox.Application.Ai.Agent.AgentStepEvent>();
        void Emit(Chaox.Application.Ai.Agent.AgentEvent e)
        {
            if (e is Chaox.Application.Ai.Agent.AgentStepEvent step)
                steps.Add(step);
        }
        Task<Chaox.Application.Ai.Agent.AgentToolOutcome> CallAsync(string tool, object arguments) =>
            toolbox.CallAsync(new FunctionCallContent(Guid.NewGuid().ToString("N"), tool,
                JsonSerializer.Deserialize<Dictionary<string, object?>>(JsonSerializer.Serialize(arguments))), Emit, CancellationToken.None);

        var started = (await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } } })).Result;
        var id = started.GetProperty("sweep_id").GetString()!;
        var foreign = (await CallAsync("cancel_sweep", new { sweep_id = persons })).Result;
        var read = (await CallAsync("get_sweep", new { sweep_id = persons })).Result;
        using var stop = new CancellationTokenSource();
        var driving = DriveSweepsAsync(factory, stop.Token);
        var canceled = (await CallAsync("cancel_sweep", new { sweep_id = id })).Result;
        await stop.CancelAsync();
        await driving;

        started.GetProperty("status").GetString().Should().Be("queued", "the scheduler wasn't driven: it waited 2 s and came back");
        started.GetProperty("note").GetString().Should().Contain("call get_sweep with its sweep_id to follow it, cancel_sweep to stop it, or finish your turn");
        foreign.GetProperty("error").GetProperty("code").GetString().Should().Be("forbidden");
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{persons}")).GetProperty("status").GetString().Should()
            .BeOneOf(["queued", "running"], "the person's own sweep goes on");
        read.GetProperty("sweep_id").GetString().Should().Be(persons, "reading the person's sweeps is fine");
        canceled.GetProperty("status").GetString().Should().Be("canceled");
        toolbox.Sweeps.Should().ContainSingle().Which.Should().Be(KeyValuePair.Create(Guid.Parse(id), "canceled"), "only the turn's own sweep is tracked");
        steps.Where(s => s.Status != "started").Select(s => (s.Tool, s.Summary)).Should().Equal(
            ("sweep", "sweep still queued: 0 of 2 runs done"),
            ("get_sweep", "sweep still queued: 0 of 1 run done"),
            ("cancel_sweep", "sweep cancelled: 0 of 2 runs done"));
    }

    [PostgresFact]
    public async Task TheTurnsSweeps_StartAtMostMaxSweepRunsTogether_AndACancelledOneCountsWhatItStarted()
    {
        var runner = new FakeCloudRunner(); // runs never end
        await using var factory = Factory(new ScriptedChatClient(), runner);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var userId = Guid.Parse((await client.GetFromJsonAsync<JsonElement>("/api/auth/me")).GetProperty("id").GetString()!);
        var workspaceId = (await client.GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray()
            .Single(w => w.GetProperty("slug").GetString() == slug).GetProperty("id").GetGuid();
        await using var scope = factory.Services.CreateAsyncScope();
        var toolbox = new Chaox.Application.Ai.Agent.AgentToolbox(
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.ChaoxTools>(),
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.RunningToolLimiter>(),
            scope.ServiceProvider.GetRequiredService<Chaox.Application.Agents.AgentContent>(),
            new Chaox.Application.Ai.Agent.AgentCapabilities(true, true, true), new AgentOptions { MaxSweepRuns = 6 },
            Chaox.Application.Agents.ToolCaller.Person(userId, workspaceId, Chaox.Domain.Runs.RunOrigin.Ai),
            scope.ServiceProvider.GetRequiredService<IRunLlmUsageRepository>(), 500_000,
            null, sweepFollow: TimeSpan.FromSeconds(1), approvedSweep: Approve(4));
        async Task<JsonElement> CallAsync(string tool, object arguments) =>
            (await toolbox.CallAsync(new FunctionCallContent(Guid.NewGuid().ToString("N"), tool,
                JsonSerializer.Deserialize<Dictionary<string, object?>>(JsonSerializer.Serialize(arguments))), _ => { }, CancellationToken.None)).Result;
        async Task<int> SweepsAsync() =>
            (await client.GetItemsAsync($"/api/workspaces/{slug}/sweeps?scratch=true")).GetArrayLength();

        // The model tries to replace the approved four runs with different parameters. It cannot.
        var first = await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } } });
        var tooBig = await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3, 4, 5, 6, 7 } } });
        var past = await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2, 3 } } });
        await CallAsync("cancel_sweep", new { sweep_id = first.GetProperty("sweep_id").GetString() });
        var again = await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new { from = 2, to = 8, count = 3 } }, seeds = 2 });
        var random = await CallAsync("sweep", new { code = McpTools.Source, axes = new { n = new { from = 1, to = 9 } }, mode = "random", samples = 1 });

        // Refused before anything starts: what it would start, the cap, what to do.
        tooBig.GetProperty("error").GetProperty("code").GetString().Should().Be("limit-reached");
        tooBig.GetProperty("error").GetProperty("message").GetString().Should().Be(
            "Not started: this sweep would start 7 runs (points × seeds), and an agent's sweeps may start at most 6 runs in one turn. " +
            "This turn's sweeps have already started 4 of them. Use fewer values or seeds, or tell the person they can sweep more themselves in the Sweeps tab.");
        first.GetProperty("total").GetInt32().Should().Be(4);
        past.GetProperty("error").GetProperty("message").GetString().Should().Contain("would start 3 runs")
            .And.Contain("This turn's sweeps have already started 4 of them.");
        past.GetProperty("error").GetProperty("detail").GetProperty("started").GetInt32().Should().Be(4);
        // The cancelled sweep started none of its runs (the scheduler wasn't driven), so it counts none.
        again.GetProperty("error").GetProperty("code").GetString().Should().Be("approval-required");
        random.GetProperty("error").GetProperty("code").GetString().Should().Be("approval-required");
        toolbox.SweepRunsStarted.Should().Be(0);
        (await SweepsAsync()).Should().Be(1, "cancellation cannot replenish the person's approval");
        runner.Submissions.Should().Be(0);
    }

    /// <summary>The sweep scheduler's passes every 50 ms until <paramref name="stop"/> (the hosted service doesn't run in tests).</summary>
    private static Task DriveSweepsAsync(ChaoxApiFactory factory, CancellationToken stop) => Task.Run(async () =>
    {
        while (!stop.IsCancellationRequested)
        {
            await SweepTestSupport.PassAsync(factory);
            await Task.Delay(50, CancellationToken.None);
        }
    }, CancellationToken.None);

    [PostgresFact]
    public async Task ToolErrors_AndFailedChecks_GoBackToTheModel()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Failed("NameError: name 'np' is not defined", 7) };
        var chat = new ScriptedChatClient(
            _ => [Call("run_simulation", new { code = McpTools.Source, steps = -5 })],
            _ => [Call("check_simulation", new { code = "def setup(sim): np.zeros(3)" })],
            _ => [Call("save_simulation", new { code = McpTools.Source, name = "x" })],
            _ => [Call("get_run", new { run_id = Guid.NewGuid() })],
            _ => [Text("I can't fix it.")]);
        await using var factory = Factory(chat, runner);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("Fix it"));

        var calls = chat.Calls.ToList();
        calls[1].LastResult.GetProperty("error").GetProperty("code").GetString().Should().Be("invalid-input");
        var check = calls[2].LastResult;
        check.GetProperty("ok").GetBoolean().Should().BeFalse();
        check.GetProperty("problems")[0].GetProperty("line").GetInt32().Should().Be(7);
        calls[3].LastResult.GetProperty("error").GetProperty("message").GetString().Should().Contain("no tool called save_simulation");
        calls[4].LastResult.GetProperty("error").GetProperty("code").GetString().Should().Be("not-found");
        var steps = events.Where(e => e.Name == "step" && e.Str("status") != "started").ToList();
        steps.Should().HaveCount(3, "an unknown tool isn't a step");
        steps.Should().OnlyContain(s => s.Str("status") == "error");
        steps[1].Str("summary").Should().Be("check failed: line 7: NameError: name 'np' is not defined");
        runner.Submissions.Should().Be(0);
        events[^1].Str("reason").Should().Be("answer");
    }

    [PostgresFact]
    public async Task ProposeCode_EndsTheTurn_AfterCheckingCodeThatWasntChecked()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Here." }), Call("get_guide", new { topic = "rules" })]);
        await using var factory = Factory(chat, runner);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        chat.Calls.Should().HaveCount(1, "propose_code ends the turn");
        events.Should().NotContain(e => e.Name == "step" && e.Str("tool") == "get_guide");
        events.Single(e => e.Name == "step" && e.Str("status") == "ok").Str("summary").Should().Be("checked ✓");
        runner.Checks.Single().Source.Should().Be(McpTools.Source);
        var code = events.Single(e => e.Name == "code");
        code.Str("verified").Should().Be("checked");
        events[^1].Str("reason").Should().Be("code");
    }

    [PostgresFact]
    public async Task ProposeCode_ThatFailsItsCheck_GoesBackToTheModel()
    {
        var checks = 0;
        var runner = new FakeCloudRunner
        {
            CheckResponse = _ => ++checks == 1 ? FakeCloudRunner.Failed("SyntaxError: invalid syntax", 3) : FakeCloudRunner.Ok()
        };
        var chat = new ScriptedChatClient(
            _ => [Call("propose_code", new { code = "def setup(sim) pass", explanation = "Broken." })],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Fixed." })]);
        await using var factory = Factory(chat, runner);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        var refused = chat.Calls.ElementAt(1).LastResult;
        refused.GetProperty("error").GetProperty("code").GetString().Should().Be("check-failed");
        refused.GetProperty("problems")[0].GetProperty("message").GetString().Should().Contain("SyntaxError");
        events.Where(e => e.Name == "code").Should().ContainSingle().Which.Str("source").Should().Be(McpTools.Source);
    }

    [PostgresFact]
    public async Task WithoutServerRuns_TheModelCantCheckOrRun_AndIsToldSo()
    {
        var chat = new ScriptedChatClient(
            _ => [Call("check_simulation", new { code = McpTools.Source })],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Unverified." })]);
        await using var factory = Factory(chat);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk", new { code = Fixed }));

        var first = chat.Calls.First();
        first.Options!.Tools!.Select(t => t.Name).Should().Equal("get_guide", "search_examples", "propose_code");
        first.Messages[0].Text.Should().Contain("This server can't check or run code").And.NotContain("sim.x += 1");
        first.Messages[^1].Text.Should().Contain("sim.x += 1", "the editor's code is fenced in the person's message");
        chat.Calls.ElementAt(1).LastResult.GetProperty("error").GetProperty("message").GetString().Should().Contain("no tool called check_simulation");
        events.Single(e => e.Name == "code").Str("verified").Should().Be("none");
    }

    [PostgresFact]
    public async Task WithoutTheCloudFeature_TheModelChecks_ButDoesntRun()
    {
        var chat = new ScriptedChatClient(_ => [Text("Ok.")]);
        await using var factory = Factory(chat, new FakeCloudRunner());
        factory.Plan = TestClaims.Plan(["ai"]);
        var client = factory.CreateClient();

        await TurnAsync(client, Ask("A walk"));

        var first = chat.Calls.Single();
        first.Options!.Tools!.Select(t => t.Name).Should().Equal("get_guide", "search_examples", "check_simulation", "propose_code");
        first.Messages[0].Text.Should().Contain("you can check the code but not see how it");
    }

    [PostgresFact]
    public async Task AtMaxModelCalls_TheTurnEnds_WithTheLastCodeTried()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(Enumerable.Repeat<Func<Turn, IReadOnlyList<AIContent>>>(
            _ => [Call("check_simulation", new { code = Fixed })], 5).ToArray());
        await using var factory = Factory(chat, new FakeCloudRunner(), meter: meter, settings: new() { ["Ai:Agent:MaxModelCalls"] = "3" });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        chat.Calls.Should().HaveCount(3);
        chat.Calls.Last().Messages[0].Text.Should().Contain("This is your last model call", "said in the system message");
        chat.Calls.Last().Messages[^1].Role.Should().Be(ChatRole.Tool, "no user message after the tool results");
        chat.Calls.Should().OnlyContain(c => Alternates(c.Messages));
        var code = events.Single(e => e.Name == "code");
        code.Str("source").Should().Be(Fixed);
        code.Str("verified").Should().Be("checked");
        code.Data.GetProperty("final").GetBoolean().Should().BeFalse();
        code.Str("explanation").Should().Contain("limit of 3 model calls");
        events[^1].Str("reason").Should().Be("max-model-calls");
        meter.Reserved.Count(r => r.Meter == UsageMeters.AiTokens).Should().Be(3);
        meter.Committed.Count(c => c.Hold.Meter == UsageMeters.AiTokens).Should().Be(3);
    }

    [PostgresFact]
    public async Task AnAnswerThatReachesItsLongestLength_SaysSo()
    {
        await using var factory = Factory(new ScriptedChatClient(_ => [Text("First, the birds"), CutOff()]));

        var (_, events, _) = await TurnAsync(factory.CreateClient(), Ask("Explain it all"));

        events[^1].Str("reason").Should().Be("output-limit");
    }

    [PostgresFact]
    public async Task CodeInTextInsteadOfProposeCode_IsAskedForOnce()
    {
        var chat = new ScriptedChatClient(
            _ => [Text("Here:\n```python\ndef setup(sim): pass\ndef step(sim, dt): pass\n```")],
            _ => [Text("Sorry, here is my answer in text again.\n```python\ndef step(sim, dt): pass\n```")]);
        await using var factory = Factory(chat);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        chat.Calls.Should().HaveCount(2);
        chat.Calls.Last().Messages[^1].Text.Should().Contain("hand code over with propose_code");
        var texts = events.Where(e => e.Name == "text").Select(e => e.Str("delta")).ToList();
        texts.Should().HaveCount(2);
        texts[1].Should().StartWith("\n\nSorry,", "a later call's text is a new paragraph");
        events[^1].Str("reason").Should().Be("answer");
    }

    [PostgresFact]
    public async Task AtMostSixToolCallsPerAnswer_AreMade_TheRestAreRefusedToTheModel()
    {
        var chat = new ScriptedChatClient(
            _ => Enumerable.Range(0, 8).Select(_ => Call("get_guide", new { topic = "rules" })).ToArray(),
            _ => [Text("Ok.")]);
        await using var factory = Factory(chat);
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        events.Count(e => e.Name == "step" && e.Str("status") == "started").Should().Be(6);
        var results = chat.Calls.ElementAt(1).LastResults.Select(r => (JsonElement)r.Result!).ToList();
        results.Should().HaveCount(8);
        results.Take(6).Should().OnlyContain(r => r.GetProperty("topic").GetString() == "rules");
        results.Skip(6).Should().OnlyContain(r => r.GetProperty("error").GetProperty("message").GetString()!.Contains("at most 6 tool calls per answer"));
    }

    [PostgresFact]
    public async Task PastMaxToolCalls_ToolsArentMade_ButProposeCodeStillIs()
    {
        var chat = new ScriptedChatClient(
            _ => [Call("get_guide", new { topic = "rules" }), Call("get_guide", new { topic = "sim" })],
            _ => [Call("get_guide", new { topic = "channels" }), Call("get_guide", new { topic = "patterns" })],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Here." })]);
        await using var factory = Factory(chat, settings: new() { ["Ai:Agent:MaxToolCalls"] = "3" });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        events.Count(e => e.Name == "step" && e.Str("status") == "started").Should().Be(3);
        chat.Calls.ElementAt(2).LastResult.GetProperty("error").GetProperty("message").GetString()
            .Should().Contain("limit of 3 tool calls");
        events.Should().ContainSingle(e => e.Name == "code");
        events[^1].Str("reason").Should().Be("code");
    }

    [PostgresFact]
    public async Task OnceTheTurnsTestRunsUsedWhatOneRunMayOfTheModel_NoMoreAreStarted()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var chat = new ScriptedChatClient(
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 1 })],
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 2 })],
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 3 })],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Here." })]);
        await using var factory = Factory(chat, runner, storage, settings: new() { ["Ai:Llm:MaxTokensPerRun"] = "1000" });
        McpTools.CompleteRuns(factory, runner, storage);
        var complete = runner.AfterRunCreated!;
        runner.AfterRunCreated = async id =>
        {
            var usage = new RunLlmUsage(id, Guid.NewGuid());
            usage.Complete(0, inputTokens: 400, outputTokens: 200);
            await factory.ExecuteDbContextAsync(async db =>
            {
                db.RunLlmUsages.Add(usage);
                await db.SaveChangesAsync();
            });
            await complete(id);
        };

        var (_, events, _) = await TurnAsync(factory.CreateClient(), Ask("A walk"));

        runner.Submitted.Should().HaveCount(2, "600 tokens leave room for a second run, 1,200 leave none for a third");
        await factory.ExecuteDbContextAsync(async db =>
            (await db.Runs.OrderBy(r => r.CreatedAtUtc).Select(r => r.LlmTokenLimit).ToListAsync()).Should().Equal([1000, 400], "each gets what is left"));
        chat.Calls.ElementAt(2).LastResult.GetProperty("status").GetString().Should().Be("completed");
        var refusal = chat.Calls.ElementAt(3).LastResult.GetProperty("error");
        refusal.GetProperty("code").GetString().Should().Be("limit-reached");
        refusal.GetProperty("message").GetString().Should().Contain("language-model tokens");
        events[^1].Str("reason").Should().Be("code");
    }

    [PostgresFact]
    public async Task ATestRunThatCouldNotBeFollowed_CountsAsAllItMayUseOfTheModel()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 1 })],
            _ => [Call("run_simulation", new { code = McpTools.Source, seed = 2 })],
            _ => [Call("propose_code", new { code = McpTools.Source, explanation = "Here." })]);
        await using var factory = Factory(chat, runner, settings: new() { ["Ai:Llm:MaxTokensPerRun"] = "1000" });
        // Nobody can read it any more, so nobody knows whether it ended.
        runner.AfterRunCreated = id => factory.ExecuteDbContextAsync(db => db.Runs.Where(r => r.Id == id).ExecuteDeleteAsync());

        await TurnAsync(factory.CreateClient(), Ask("A walk"));

        runner.Submitted.Should().ContainSingle();
        chat.Calls.ElementAt(1).LastResult.TryGetProperty("error", out _).Should().BeTrue();
        chat.Calls.ElementAt(2).LastResult.GetProperty("error").GetProperty("message").GetString().Should().Contain("is still going");
    }

    [PostgresFact]
    public async Task OnTheLastModelCall_OnlyProposeCodeIsMade()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("get_guide", new { topic = "rules" })],
            _ => [Call("check_simulation", new { code = Fixed })]);
        await using var factory = Factory(chat, runner, settings: new() { ["Ai:Agent:MaxModelCalls"] = "2" });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        runner.Checks.Should().BeEmpty("its result would never be read");
        events.Should().NotContain(e => e.Name == "step" && e.Str("tool") == "check_simulation");
        events.Should().NotContain(e => e.Name == "code", "the agent tried no code");
        events[^1].Str("reason").Should().Be("max-model-calls");
    }

    [PostgresFact]
    public async Task ChecksAndRuns_TakeFromThePersonsBudget_SharedWithMcp()
    {
        var runner = new FakeCloudRunner();
        var chat = new ScriptedChatClient(
            _ => [Call("check_simulation", new { code = Fixed })],
            _ => [Text("Ok.")]);
        await using var factory = Factory(chat, runner);
        var client = factory.CreateClient();
        await McpEndpointTests.UseUpRunningToolsAsync(await McpRpc.WithKeyAsync(client));
        var checks = runner.Checks.Count;

        await TurnAsync(client, Ask("A walk"));

        runner.Checks.Should().HaveCount(checks);
        var refused = chat.Calls.ElementAt(1).LastResult.GetProperty("error");
        refused.GetProperty("code").GetString().Should().Be("unavailable");
        refused.GetProperty("message").GetString().Should().Contain("Too many runs and checks this minute");
    }

    [PostgresFact]
    public async Task WhenTheTimeRunsOut_TheStepStillGoingIsInterrupted_AndItsRunCancelled()
    {
        var runner = new FakeCloudRunner(); // runs stay queued
        var chat = new ScriptedChatClient(_ => [Call("run_simulation", new { code = McpTools.Source, steps = 10 })]);
        await using var factory = Factory(chat, runner, configure: services =>
        {
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 1);
        });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("Run it"));

        var steps = events.Where(e => e.Name == "step").ToList();
        steps.Select(s => s.Str("status")).Should().Equal("started", "error");
        steps[1].Str("summary").Should().Contain("ran out of time");
        var runs = events.Where(e => e.Name == "run").ToList();
        runs.Select(r => r.Str("status")).Should().Equal("queued", "canceled");
        runner.CancelledRuns.Should().Contain(Guid.Parse(runs[0].Str("runId")));
        events[^1].Str("reason").Should().Be("time-budget");
    }

    [PostgresFact]
    public async Task ARunBeingCreatedWhenTheClientGoesAway_IsStillCancelled()
    {
        var runner = new FakeCloudRunner();
        var creating = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var meter = new FakeUsageMeter
        {
            // The run's own usage hold is where the client goes away: the creation must finish all the same.
            BeforeReserve = async (request, token) =>
            {
                if (request.Meter != UsageMeters.CloudCpuSeconds)
                    return;
                creating.TrySetResult();
                await Task.Delay(800, token);
            }
        };
        var chat = new ScriptedChatClient(_ => [Call("run_simulation", new { code = McpTools.Source, steps = 10 })]);
        await using var factory = Factory(chat, runner, meter: meter);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        using var stop = new CancellationTokenSource();
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/workspaces/{slug}/ai/turns") { Content = JsonContent.Create(Ask("Run it")) };
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop.Token);

        await creating.Task.WaitAsync(TimeSpan.FromSeconds(15));
        await stop.CancelAsync();
        response.Dispose();

        await Eventually(() => runner.Submitted.Count == 1, "the run is created although its caller went away");
        var runId = runner.Submitted.Keys.Single();
        await Eventually(() => runner.CancelledRuns.Contains(runId), "and the turn cancels it");
    }

    [PostgresFact]
    public async Task APersonsThirdTurnAtOnce_Is429()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var chat = new ScriptedChatClient(async turn =>
        {
            if (turn.Call <= 2)
                await gate.Task.WaitAsync(turn.CancellationToken);
            return [Text("Ok.")];
        });
        await using var factory = Factory(chat);
        var client = factory.CreateClient();
        Task<(HttpStatusCode Status, List<SseEvent> Events, string Body)> Start() => TurnAsync(client, Ask("A walk"));

        await client.PersonalSlugAsync(); // the account, before two requests at once
        var first = Start();
        var second = Start();
        await Eventually(() => chat.Calls.Count == 2, "both turns are with the model");
        var (refused, _, body) = await Start();

        refused.Should().Be(HttpStatusCode.TooManyRequests);
        JsonDocument.Parse(body).RootElement.GetProperty("type").GetString().Should().Be("rate-limited");

        gate.SetResult();
        (await first).Status.Should().Be(HttpStatusCode.OK);
        (await second).Status.Should().Be(HttpStatusCode.OK);
        var (status, _, _) = await TurnAsync(client, Ask("Again"));
        status.Should().Be(HttpStatusCode.OK, "a finished turn gives its place back");
    }

    [PostgresFact]
    public async Task AViewer_AndAnApiKey_AreRefused()
    {
        await using var factory = Chaox.Api.IntegrationTests.Auth.ApiKeyTests.OidcFactory(settings: new()
        {
            ["Ai:Provider"] = "openai",
            ["Ai:BaseUrl"] = "http://127.0.0.1:1/v1",
            ["Ai:Model"] = "stub"
        });
        var ada = factory.SignedIn("user|ada", TestClaims.Team("owner"));
        var bob = factory.SignedIn("user|bob", TestClaims.Team("viewer"));
        const string team = "lab";
        var token = await Chaox.Api.IntegrationTests.Auth.ApiKeyTests.MakeKeyAsync(ada, "read", "run", "write");
        var agent = Chaox.Api.IntegrationTests.Auth.ApiKeyTests.KeyClient(factory, token);

        var viewer = await bob.PostAsJsonAsync($"/api/workspaces/{team}/ai/turns", Ask("A walk"));
        var byToken = await agent.PostAsJsonAsync($"/api/workspaces/{await ada.PersonalSlugAsync()}/ai/turns", Ask("A walk"));

        viewer.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        byToken.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await byToken.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("insufficient-scope");
    }

    [PostgresFact]
    public async Task AnExamplesDataFiles_ReachTheModel_ByNameAndSize()
    {
        var chat = new ScriptedChatClient(_ => [Call("search_examples", new { query = "migration" })], _ => [Text("Ok.")]);
        await using var factory = Factory(chat);

        await TurnAsync(factory.CreateClient(), Ask("Something with cities"));

        var example = chat.Calls.Last().LastResult.GetProperty("examples")[0];
        example.GetProperty("id").GetString().Should().Be("migration");
        var file = example.GetProperty("data_files").EnumerateArray().Single();
        file.GetProperty("name").GetString().Should().Be("cities.csv");
        file.GetProperty("size").GetInt32().Should().BePositive();
        file.TryGetProperty("text", out _).Should().BeFalse("the agent can't put files: the person adds them in the Files tab");
    }

    [PostgresFact]
    public async Task ALongTurn_ShrinksOlderToolResults_ToTheirStepLines()
    {
        var chat = new ScriptedChatClient(
            _ => [Call("search_examples", new { limit = 3 })],
            _ => [Call("search_examples", new { query = "network", limit = 3 })],
            _ => [Text("Ok.")]);
        await using var factory = Factory(chat);
        var client = factory.CreateClient();
        var big = "import chaox as cx\n" + string.Concat(Enumerable.Repeat("# a long comment line in the editor's code\n", 2300));

        await TurnAsync(client, Ask("Which example is closest?", new { code = big }));

        var last = chat.Calls.Last().Messages;
        var results = last.SelectMany(m => m.Contents).OfType<FunctionResultContent>().Select(r => (JsonElement)r.Result!).ToList();
        results.Should().HaveCount(2);
        results[0].GetProperty("shortened").GetBoolean().Should().BeTrue();
        results[0].GetProperty("summary").GetString().Should().StartWith("search_examples: found 3 examples:");
        last.Sum(m => m.Contents.OfType<FunctionResultContent>().Sum(r => ((JsonElement)r.Result!).GetRawText().Length))
            .Should().BeLessThan(25_000, "each example's code is capped too");
    }

    [PostgresFact]
    public async Task TheClientGoingAway_StopsTheTurn_AndCancelsItsRun()
    {
        var runner = new FakeCloudRunner(); // runs stay queued
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(_ => [Call("run_simulation", new { code = McpTools.Source, steps = 100 })]);
        await using var factory = Factory(chat, runner, meter: meter);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        using var stop = new CancellationTokenSource();

        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/workspaces/{slug}/ai/turns") { Content = JsonContent.Create(Ask("Run it")) };
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop.Token);
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var stream = new StreamReader(await response.Content.ReadAsStreamAsync(stop.Token));
        string? line;
        while ((line = await stream.ReadLineAsync(stop.Token)) is not null && line != "event: run")
        {
        }
        line.Should().Be("event: run");
        var runId = Guid.Parse(JsonDocument.Parse((await stream.ReadLineAsync(stop.Token))![6..]).RootElement.GetProperty("runId").GetString()!);

        await stop.CancelAsync();
        response.Dispose();

        await Eventually(() => runner.CancelledRuns.Contains(runId), "the turn cancels the run it started");
        var run = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}");
        run.GetProperty("status").GetString().Should().Be("canceled");
        await Eventually(() => meter.Committed.Any(c => c.Hold.Meter == UsageMeters.AiTokens), "the model call is still charged");
        chat.Calls.Should().HaveCount(1);
    }

    [PostgresFact]
    public async Task TheTimeBudget_EndsTheTurn()
    {
        var chat = new ScriptedChatClient(async turn =>
        {
            if (turn.Call == 1)
                return [Call("check_simulation", new { code = Fixed })];
            await Task.Delay(Timeout.Infinite, turn.CancellationToken);
            return [];
        });
        await using var factory = Factory(chat, new FakeCloudRunner(), configure: services =>
        {
            // Below the setting's minimum, for a fast test.
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 1);
        });
        var client = factory.CreateClient();

        var (_, events, _) = await TurnAsync(client, Ask("A walk"));

        events[^1].Str("reason").Should().Be("time-budget");
        events.Single(e => e.Name == "code").Str("explanation").Should().Contain("time limit of 1 seconds");
    }

    [PostgresFact]
    public async Task ACallCutShortBeforeItsFirstToken_CostsNothing()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(async turn =>
        {
            await Task.Delay(Timeout.Infinite, turn.CancellationToken);
            return [];
        });
        await using var factory = Factory(chat, meter: meter, configure: services =>
        {
            services.RemoveAll<IValidateOptions<AgentOptions>>();
            services.PostConfigure<AgentOptions>(o => o.TimeBudgetSeconds = 1);
        });

        var (_, events, _) = await TurnAsync(factory.CreateClient(), Ask("A walk"));

        events[^1].Str("reason").Should().Be("time-budget");
        meter.Charged(UsageMeters.AiTokens).Should().BeEmpty("the person got nothing");
        meter.Released.Should().ContainSingle(r => r.Meter == UsageMeters.AiTokens);
    }

    [PostgresFact]
    public async Task StoppingBeforeTheFirstToken_CostsNothing()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(async turn =>
        {
            await Task.Delay(Timeout.Infinite, turn.CancellationToken);
            return [];
        });
        await using var factory = Factory(chat, meter: meter);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        using var stop = new CancellationTokenSource();
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/workspaces/{slug}/ai/turns") { Content = JsonContent.Create(Ask("A walk")) };
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop.Token);

        await Eventually(() => chat.Calls.Count == 1, "the call is with the model");
        await stop.CancelAsync();
        response.Dispose();

        await Eventually(() => meter.Released.Any(r => r.Meter == UsageMeters.AiTokens), "what the stopped call held is given back");
        meter.Charged(UsageMeters.AiTokens).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task AConversationThatDoesntAlternate_ReachesTheModelAlternating()
    {
        var chat = new ScriptedChatClient(_ => [Text("Ok.")]);
        await using var factory = Factory(chat);

        await TurnAsync(factory.CreateClient(), new
        {
            messages = new object[]
            {
                new { role = "assistant", content = "Hello! What shall we build?" },
                new { role = "user", content = "A walk" },
                new { role = "user", content = "In 3D, please" },
                new { role = "assistant", content = "Here it is." },
                new { role = "assistant", content = "(stopped)" },
                new { role = "user", content = "Why?" },
                new { role = "user", content = "And faster" }
            }
        });

        var messages = chat.Calls.Single().Messages;
        Alternates(messages).Should().BeTrue();
        messages.Select(m => m.Role.Value).Should().Equal("system", "user", "assistant", "user");
        messages[1].Text.Should().Be("A walk\n\nIn 3D, please");
        messages[2].Text.Should().Be("Here it is.\n\n(stopped)");
        messages[3].Text.Should().Contain("CHAOX-DATA-").And.EndWith("The person's message:\n\nWhy?\n\nAnd faster");
    }

    [PostgresFact]
    public async Task AProviderThatRefusesTheFirstCall_IsAProblemOfItsKind_AndCostsNothing()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(turn => turn.Call == 1
            ? Task.FromException<IReadOnlyList<AIContent>>(new HttpRequestException(
                "You exceeded your current quota (project proj-secret-123, key sk-live-abc).", null, HttpStatusCode.TooManyRequests))
            : Task.FromResult<IReadOnlyList<AIContent>>([]));
        await using var factory = Factory(chat, meter: meter);
        var client = factory.CreateClient();

        var (status, _, body) = await TurnAsync(client, Ask("A walk"));

        status.Should().Be(HttpStatusCode.BadGateway, "nothing was sent yet");
        var problem = JsonDocument.Parse(body).RootElement;
        problem.GetProperty("type").GetString().Should().Be("ai-provider-error");
        problem.GetProperty("reason").GetString().Should().Be("quota");
        problem.GetProperty("detail").GetString().Should().Contain("quota or rate limit");
        body.Should().NotContain("proj-secret-123", "the provider's own words stay in the log").And.NotContain("sk-live");
        meter.Committed.Should().NotContain(c => c.Hold.Meter == UsageMeters.AiTokens, "nothing was streamed");
        meter.Released.Should().ContainSingle(r => r.Meter == UsageMeters.AiTokens);
    }

    [PostgresFact]
    public async Task AProviderThatBreaksOffMidStream_IsCharged_WhatItReported_ElseTheEstimate()
    {
        var reported = new FakeUsageMeter();
        var withUsage = new ScriptedChatClient(_ => [Text("Let me"), Tokens(900, 12), Fail(new HttpRequestException("connection reset"))]);
        await using (var factory = Factory(withUsage, meter: reported))
        {
            var (_, events, _) = await TurnAsync(factory.CreateClient(), Ask("A walk"));

            events[^1].Name.Should().Be("problem");
            events[^1].Str("reason").Should().Be("unavailable");
            events[^1].Data.GetProperty("status").GetInt32().Should().Be(502);
            events.Should().NotContain(e => e.Name == "done");
            reported.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens).Quantity.Should().Be(912);
        }

        var estimated = new FakeUsageMeter();
        var noUsage = new ScriptedChatClient(_ => [Text("Let me"), Fail(new HttpRequestException("connection reset"))]);
        await using (var factory = Factory(noUsage, meter: estimated))
        {
            await TurnAsync(factory.CreateClient(), Ask("A walk"));

            estimated.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens).Quantity.Should().BeGreaterThan(1000,
                "the answer had started: the request and output at four characters per token");
        }
    }

    [PostgresFact]
    public async Task AProviderTimeout_IsAProblem_AndCostsNothing()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(_ => Task.FromException<IReadOnlyList<AIContent>>(new TaskCanceledException("timed out")));
        await using var factory = Factory(chat, meter: meter);
        var client = factory.CreateClient();

        var (status, _, body) = await TurnAsync(client, Ask("A walk"));

        status.Should().Be(HttpStatusCode.GatewayTimeout);
        JsonDocument.Parse(body).RootElement.GetProperty("type").GetString().Should().Be("ai-provider-timeout");
        meter.Charged(UsageMeters.AiTokens).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ARefusedFirstHold_IsA402BeforeTheStream_AndALaterOne_AProblemInIt()
    {
        var first = new FakeUsageMeter { Refuse = _ => new UsageLimitException(UsageMeters.AiTokens) };
        var chat = new ScriptedChatClient(_ => [Call("get_guide", new { topic = "rules" })], _ => [Text("Ok.")]);
        await using (var factory = Factory(chat, meter: first))
        {
            var client = factory.CreateClient();
            var (status, _, body) = await TurnAsync(client, Ask("A walk"));

            status.Should().Be(HttpStatusCode.PaymentRequired);
            JsonDocument.Parse(body).RootElement.GetProperty("type").GetString().Should().Be("usage-limit");
            chat.Calls.Should().BeEmpty();
        }

        var later = new FakeUsageMeter { Refuse = r => r.Operation.EndsWith(":2", StringComparison.Ordinal) ? new UsageLimitException(UsageMeters.AiTokens) : null };
        await using (var factory = Factory(chat, meter: later))
        {
            var client = factory.CreateClient();
            var (status, events, _) = await TurnAsync(client, Ask("A walk"));

            status.Should().Be(HttpStatusCode.OK);
            var error = events[^1];
            error.Name.Should().Be("problem");
            error.Str("type").Should().Be("usage-limit");
            error.Data.GetProperty("status").GetInt32().Should().Be(402);
            error.Data.GetProperty("links").GetProperty("usage").GetString().Should().StartWith("https://account.example.com/usage?product=chaox");
            chat.Calls.Should().HaveCount(1);
        }
    }

    [PostgresTheory]
    [InlineData("""{"messages": []}""")]
    [InlineData("""{"messages": [{"role": "assistant", "content": "Hi"}]}""")]
    [InlineData("""{"messages": [{"role": "system", "content": "Hi"}, {"role": "user", "content": "Hi"}]}""")]
    [InlineData("""{"messages": [{"role": "user", "content": "Hi"}], "context": {"params": [1, 2]}}""")]
    [InlineData("""{"messages": [{"role": "user", "content": "Hi"}], "context": {"settings": {"steps": 0}}}""")]
    public async Task ARequestOutOfShape_Is400(string body)
    {
        var chat = new ScriptedChatClient();
        await using var factory = Factory(chat);
        var client = factory.CreateClient();

        var response = await client.PostAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/ai/turns",
            new StringContent(body, System.Text.Encoding.UTF8, "application/json"));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        chat.Calls.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task SizeCaps_AndASimulationFromElsewhere_AreRefused()
    {
        var chat = new ScriptedChatClient();
        await using var factory = Factory(chat);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();

        var tooLong = await client.PostAsJsonAsync($"/api/workspaces/{slug}/ai/turns", Ask(new string('a', 20_001)));
        var bigCode = await client.PostAsJsonAsync($"/api/workspaces/{slug}/ai/turns", Ask("Hi", new { code = "x = 1\n" + new string('#', 262_144) }));
        var tooMany = await client.PostAsJsonAsync($"/api/workspaces/{slug}/ai/turns",
            new { messages = Enumerable.Range(0, 41).Select(i => new { role = i % 2 == 0 ? "user" : "assistant", content = "Hi" }) });
        var huge = await client.PostAsync($"/api/workspaces/{slug}/ai/turns",
            new StringContent("{\"messages\": [], \"pad\": \"" + new string('a', 1_100_000) + "\"}", System.Text.Encoding.UTF8, "application/json"));
        var elsewhere = await client.PostAsJsonAsync($"/api/workspaces/{slug}/ai/turns", Ask("Hi", new { simulationId = Guid.NewGuid() }));

        tooLong.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        bigCode.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await bigCode.Content.ReadAsStringAsync()).Should().Contain("262,144 bytes");
        tooMany.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        huge.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        elsewhere.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await elsewhere.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("invalid-request");
        chat.Calls.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task WithoutTheAiFeature_ItIs402()
    {
        var chat = new ScriptedChatClient();
        await using var factory = Factory(chat);
        factory.Plan = TestClaims.Plan(["cloud"]);
        var client = factory.CreateClient();

        var (status, _, body) = await TurnAsync(client, Ask("A walk"));

        status.Should().Be(HttpStatusCode.PaymentRequired);
        JsonDocument.Parse(body).RootElement.GetProperty("type").GetString().Should().Be("feature-not-included");
    }

    [PostgresFact]
    public async Task TheContext_ReachesTheModel_AsFencedData_BeforeThePersonsMessage()
    {
        var chat = new ScriptedChatClient(_ => [Text("It failed at step 3 because x is negative.")]);
        await using var factory = Factory(chat);
        var client = factory.CreateClient();

        await TurnAsync(client, new
        {
            messages = new object[]
            {
                new { role = "user", content = "A walk" },
                new { role = "assistant", content = "Here it is." },
                new { role = "user", content = "Why did it fail?" }
            },
            context = new
            {
                code = Fixed,
                @params = new { n = 30 },
                settings = new { steps = 300, dt = 0.25, seed = 4 },
                lastRun = new { kind = "browser", status = "failed", error = new { phase = "step", message = "ValueError: negative", line = 12 } }
            }
        });

        var turn = chat.Calls.Single();
        var system = turn.Messages[0].Text;
        system.Should().NotContain("ValueError").And.NotContain("import chaox as cx\n\ncx.settings");
        var context = turn.Messages[^1];
        context.Role.Should().Be(ChatRole.User);
        var editor = context.Text;
        editor.Should().Contain("The player's run settings: steps 300, dt 0.25, seed 4.");
        editor.Should().Contain("""The player's parameter values: {"n":30}""");
        editor.Should().Contain("The person's last run (browser): failed. Error: ").And.Contain("ValueError: negative");
        editor.Should().Contain("```python\nimport chaox as cx");
        var boundary = System.Text.RegularExpressions.Regex.Match(editor, "CHAOX-DATA-[0-9A-F]{24}").Value;
        editor.Should().Contain(boundary + " BEGIN").And.Contain(boundary + " END\n\nThe person's message:\n\nWhy did it fail?");
        editor.Should().EndWith("Why did it fail?", "the person's own words come after the fence");
        editor.IndexOf(boundary + " END", StringComparison.Ordinal).Should().BeLessThan(editor.IndexOf("Why did it fail?", StringComparison.Ordinal));
        turn.Messages.Skip(1).Select(m => m.Role.Value).Should().Equal("user", "assistant", "user");
        turn.Messages[1].Text.Should().Be("A walk");
        turn.Messages[2].Text.Should().Be("Here it is.");
        Alternates(turn.Messages).Should().BeTrue();
        turn.Options!.ModelId.Should().Be("stub");
    }

    [PostgresFact]
    public async Task AChosenModel_AnswersTheTurn_AndItsTokensCountTimesItsMultiplier()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(_ => [Text("Here it is."), Tokens(1000, 50)]);
        await using var factory = Factory(chat, meter: meter, settings: new()
        {
            ["Ai:Models:0:Id"] = "large-stub",
            ["Ai:Models:0:UsageMultiplier"] = "2.5"
        });
        var client = factory.CreateClient();

        var (status, events, _) = await TurnAsync(client, new { messages = new[] { new { role = "user", content = "Hi" } }, model = "large-stub" });

        status.Should().Be(HttpStatusCode.OK);
        chat.Calls.Single().Options!.ModelId.Should().Be("large-stub");
        var usage = events.Last(e => e.Name == "usage");
        usage.Str("model").Should().Be("large-stub");
        usage.Data.GetProperty("promptTokens").GetInt64().Should().Be(1000, "the provider's own tokens");
        usage.Data.GetProperty("aiTokens").GetInt64().Should().Be(2625, "(1000 + 50) x 2.5");
        meter.Reserved.Single(r => r.Meter == UsageMeters.AiTokens).Quantity.Should().BeGreaterThan((long)(32_768 * 2.5),
            "the hold covers the largest output at the model's multiplier");
        var committed = meter.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens);
        committed.Quantity.Should().Be(2625);
    }

    [PostgresFact]
    public async Task WithoutAModel_TheDefaultAnswers_AndCountsItsOwnMultiplier()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(_ => [Text("Here it is."), Tokens(999, 1)]);
        await using var factory = Factory(chat, meter: meter, settings: new()
        {
            ["Ai:Models:0:Id"] = "stub",
            ["Ai:Models:0:UsageMultiplier"] = "1.5",
            ["Ai:Models:1:Id"] = "large-stub"
        });
        var client = factory.CreateClient();

        var (status, events, _) = await TurnAsync(client, Ask("Hi"));

        status.Should().Be(HttpStatusCode.OK);
        chat.Calls.Single().Options!.ModelId.Should().Be("stub");
        events.Last(e => e.Name == "usage").Data.GetProperty("aiTokens").GetInt64().Should().Be(1500);
        meter.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens).Quantity.Should().Be(1500);
    }

    [PostgresTheory]
    [InlineData(null, "Medium")]
    [InlineData("large-stub", "Low")]
    [InlineData("plain-stub", null)]
    public async Task EachModelThinks_AsMuchAsItsSettingSays(string? model, string? effort)
    {
        var chat = new ScriptedChatClient(_ => [Text("Here it is.")]);
        await using var factory = Factory(chat, settings: new()
        {
            ["Ai:ThinkingLevel"] = "medium",
            ["Ai:Models:0:Id"] = "large-stub",
            ["Ai:Models:0:ThinkingLevel"] = "low",
            ["Ai:Models:1:Id"] = "plain-stub"
        });
        var client = factory.CreateClient();

        var (status, _, _) = await TurnAsync(client, new { messages = new[] { new { role = "user", content = "Hi" } }, model });

        status.Should().Be(HttpStatusCode.OK);
        (chat.Calls.Single().Options!.Reasoning?.Effort?.ToString()).Should().Be(effort);
    }

    [PostgresFact]
    public async Task ACallsTokens_AreWeighed_ByInputCachedInputAndOutput()
    {
        var meter = new FakeUsageMeter();
        // 1000 input tokens, 800 of them from the provider's cache, and 50 output tokens (thinking included).
        var chat = new ScriptedChatClient(_ =>
            [Text("Here it is."), new UsageContent(new Microsoft.Extensions.AI.UsageDetails { InputTokenCount = 1000, CachedInputTokenCount = 800, OutputTokenCount = 50 })]);
        await using var factory = Factory(chat, meter: meter, settings: new()
        {
            ["Ai:Models:0:Id"] = "large-stub",
            ["Ai:Models:0:UsageMultiplier"] = "2",
            ["Ai:Models:0:OutputMultiplier"] = "10",
            ["Ai:Models:0:CachedInputMultiplier"] = "0.1"
        });
        var client = factory.CreateClient();

        var (status, events, _) = await TurnAsync(client, new { messages = new[] { new { role = "user", content = "Hi" } }, model = "large-stub" });

        status.Should().Be(HttpStatusCode.OK);
        var usage = events.Last(e => e.Name == "usage");
        usage.Data.GetProperty("promptTokens").GetInt64().Should().Be(1000);
        usage.Data.GetProperty("completionTokens").GetInt64().Should().Be(50);
        usage.Data.GetProperty("aiTokens").GetInt64().Should().Be(980, "200 x 2 + 800 x 0.1 + 50 x 10");
        var reserved = meter.Reserved.Single(r => r.Meter == UsageMeters.AiTokens).Quantity;
        reserved.Should().BeGreaterThan(32_768 * 10, "the hold covers the largest output at the output multiplier")
            .And.BeLessThan(32_768 * 10 + 1_000_000, "and the request at the usage multiplier, without a cache discount");
        ((reserved - 32_768 * 10) % 2).Should().Be(0, "its request part counts twice");
        var committed = meter.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens);
        committed.Quantity.Should().Be(980);
    }

    [PostgresFact]
    public async Task ACallThatReportsOnlyItsTotal_IsWeighedAsOutput()
    {
        var meter = new FakeUsageMeter();
        var chat = new ScriptedChatClient(_ => [Text("Here it is."), new UsageContent(new Microsoft.Extensions.AI.UsageDetails { TotalTokenCount = 300 })]);
        await using var factory = Factory(chat, meter: meter, settings: new()
        {
            ["Ai:Models:0:Id"] = "stub",
            ["Ai:Models:0:OutputMultiplier"] = "5"
        });
        var client = factory.CreateClient();

        var (status, events, _) = await TurnAsync(client, Ask("Hi"));

        status.Should().Be(HttpStatusCode.OK);
        events.Last(e => e.Name == "usage").Data.GetProperty("aiTokens").GetInt64().Should().Be(1500, "300 x 5, never below cost");
        meter.Committed.Single(c => c.Hold.Meter == UsageMeters.AiTokens).Quantity.Should().Be(1500);
    }

    [PostgresTheory]
    [InlineData("other-model")]
    [InlineData("two words")]
    public async Task AModelTheServerDoesntOffer_Is400(string model)
    {
        var chat = new ScriptedChatClient();
        await using var factory = Factory(chat, settings: new() { ["Ai:Models:0:Id"] = "large-stub" });
        var client = factory.CreateClient();

        var response = await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/ai/turns",
            new { messages = new[] { new { role = "user", content = "Hi" } }, model });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("invalid-request");
        chat.Calls.Should().BeEmpty();
    }

    // ---------------------------------------------------------------------------------------------------------------

    private static ChaoxApiFactory Factory(
        ScriptedChatClient chat, FakeCloudRunner? runner = null, InMemoryObjectStorage? storage = null, FakeUsageMeter? meter = null,
        Dictionary<string, string?>? settings = null, Action<IServiceCollection>? configure = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["Ai:Provider"] = "openai",
            ["Ai:BaseUrl"] = "http://127.0.0.1:1/v1",
            ["Ai:Model"] = "stub"
        };
        if (runner is not null)
        {
            all["CloudRunner:BaseUrl"] = "http://cloudrunner.test";
            all["Storage:Provider"] = "s3";
            all["Storage:Bucket"] = "chaox";
            all["Storage:S3:Endpoint"] = "http://127.0.0.1:1";
        }
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return new ChaoxApiFactory(all, services =>
        {
            if (runner is not null)
                RunsApiTests.Replace(services, runner, storage ?? new InMemoryObjectStorage());
            services.RemoveAll<IChatClient>();
            services.AddSingleton<IChatClient>(chat);
            if (meter is not null)
            {
                services.RemoveAll<IUsageMeter>();
                services.AddSingleton<IUsageMeter>(meter);
            }
            configure?.Invoke(services);
        });
    }

    /// <summary>
    /// The system message first and only there, the person next, and no role twice in a row: user and assistant
    /// alternate, tool results following the assistant's tool calls.
    /// </summary>
    private static bool Alternates(IReadOnlyList<ChatMessage> messages)
    {
        if (messages.Count < 2 || messages[0].Role != ChatRole.System || messages[1].Role != ChatRole.User)
            return false;
        for (var i = 2; i < messages.Count; i++)
        {
            var (before, role) = (messages[i - 1].Role, messages[i].Role);
            if (role == ChatRole.System || role == before && role != ChatRole.Tool)
                return false;
            if (role == ChatRole.Tool && before != ChatRole.Assistant && before != ChatRole.Tool)
                return false;
            if (role == ChatRole.User && before != ChatRole.Assistant)
                return false; // the person answers the assistant, never a tool result
        }
        return true;
    }

    private static AgentSweepPlan Approve(int runs, object? plan = null) => new(runs,
        JsonSerializer.SerializeToElement(plan ?? new { code = McpTools.Source, axes = new { n = Enumerable.Range(1, runs).ToArray() } }));

    private static object Ask(string message, object? context = null, AgentSweepPlan? approvedSweep = null) =>
        new { messages = new[] { new { role = "user", content = message } }, context, approvedSweep };

    private static async Task<(HttpStatusCode Status, List<SseEvent> Events, string Body)> TurnAsync(HttpClient client, object body)
    {
        var response = await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/ai/turns", body);
        var text = await response.Content.ReadAsStringAsync();
        if (!response.IsSuccessStatusCode)
            return (response.StatusCode, [], text);
        response.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");
        var events = SseEvent.Parse(text);
        if (events[^1].Name != "problem")
        {
            events[^1].Name.Should().Be("end");
            events.RemoveAt(events.Count - 1);
        }
        return (response.StatusCode, events, text);
    }

    private static async Task Eventually(Func<bool> condition, string because)
    {
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (!condition() && DateTime.UtcNow < deadline)
            await Task.Delay(50);
        condition().Should().BeTrue(because);
    }
}
