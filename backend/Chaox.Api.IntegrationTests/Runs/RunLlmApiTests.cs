using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.Endpoints;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Usage;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Http;
using Chaox.Infrastructure.Runs;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// <c>POST /api/runs/{runId}/llm</c> (C18): a server run's model calls, forwarded and signed by the cloudrunner. Who may
/// call (signature, an active server run, Ai:Llm:Enabled, the ai feature), the caps, provider failures, and the
/// ai_tokens: blocks reserved as the run uses them, and settled with the run however it ends.
/// </summary>
public class RunLlmApiTests
{
    private static readonly Dictionary<string, string?> Llm = new()
    {
        ["Ai:Provider"] = "openai",
        ["Ai:BaseUrl"] = "http://127.0.0.1:1/v1",
        ["Ai:Model"] = "big-model",
        ["Ai:Models:0:Id"] = "small-model",
        ["Ai:Llm:Enabled"] = "true",
        ["Ai:Llm:Model"] = "small-model"
    };

    // -- the endpoint ----------------------------------------------------------------------------------------------

    [PostgresFact]
    public async Task AOneTokenAnswerStillReservesWeightedGeminiThinkingBeforeAnyCalls()
    {
        foreach (var provider in new[] { "gemini", "vertex" })
        {
            var model = new FakeModel();
            await using var factory = Factory(model, settings: new()
            {
                ["Ai:Provider"] = provider, ["Ai:ApiKey"] = "test", ["Ai:ProjectId"] = "chaox-test",
                ["Ai:Models:0:OutputMultiplier"] = "13.3334", ["Ai:Llm:MaxTokensPerRun"] = "500000"
            });
            var client = factory.CreateClient();
            var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
            var response = await LlmAsync(client, run, new { runId = run, maxTokens = 1, prompts = Enumerable.Repeat("x", 64).ToArray() });
            response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
            model.Prompts.Should().BeEmpty();
        }
    }

    [PostgresFact]
    public async Task AdmissionRoundsFractionalWeightsUpForEachCall()
    {
        var model = new FakeModel();
        await using var factory = Factory(model, settings: new()
        {
            ["Ai:Models:0:OutputMultiplier"] = "1.5", ["Ai:Llm:MaxTokensPerRun"] = "5"
        });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 1, prompts = new[] { "a", "b" } });
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden, "each call costs up to ceil(1 + 1.5) tokens");
        model.Prompts.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task BothPromptAndSystemUtf8BytesCountTowardsAdmission()
    {
        var model = new FakeModel();
        await using var factory = Factory(model, settings: new() { ["Ai:Llm:MaxTokensPerRun"] = "8" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 1, system = "🌎", prompts = new[] { "🌍" } });
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        model.Prompts.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ABatchIsAnsweredOncePerPrompt_InOrder_WithTheCallCapsApplied()
    {
        var model = new FakeModel { Delay = TimeSpan.FromMilliseconds(50) };
        await using var factory = Factory(model, settings: new() { ["Ai:Llm:MaxOutputTokensPerCall"] = "100", ["Ai:Llm:MaxConcurrency"] = "2", ["Ai:Llm:TimeoutSeconds"] = "8" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await LlmAsync(client, run, new { runId = run, system = "be brief", maxTokens = 500, temperature = 0.3, prompts = new[] { "a", "b", "c", "d", "e" } });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var results = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results").EnumerateArray().ToList();
        results.Select(r => r.GetProperty("text").GetString()).Should().Equal("re: a", "re: b", "re: c", "re: d", "re: e");
        results[0].GetProperty("model").GetString().Should().Be("small-model");
        results[0].GetProperty("inputTokens").GetInt64().Should().Be(11);
        results[0].GetProperty("error").ValueKind.Should().Be(JsonValueKind.Null);
        model.Prompts.Should().HaveCount(5).And.OnlyContain(p => p.MaxTokens == 100 && p.System == "be brief" && p.Temperature == 0.3,
            "max_tokens is cut to Ai:Llm:MaxOutputTokensPerCall");
        model.MostAtOnce.Should().Be(2, "Ai:Llm:MaxConcurrency prompts run at once");
    }

    [PostgresFact]
    public async Task ADeletedWorkspace_CannotAdmitFurtherModelCallsFromAStillActiveRun()
    {
        var model = new FakeModel();
        await using var factory = Factory(model);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            (await db.Workspaces.SingleAsync()).MarkDeleted(null, DateTime.UtcNow);
            await db.SaveChangesAsync();
        }
        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "late" } });
        response.StatusCode.Should().Be(HttpStatusCode.Conflict);
        model.Prompts.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task OnlyTheCloudrunnersSignedRequestsAreServed()
    {
        var model = new FakeModel();
        await using var factory = Factory(model);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var other = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var body = JsonSerializer.Serialize(new { runId = run, maxTokens = 10, prompts = new[] { "x" } });

        (await SendAsync(client, $"/api/runs/{run}/llm", body, sign: false)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await SendAsync(client, $"/api/runs/{run}/llm", body, secret: "another-secret")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await SendAsync(client, $"/api/runs/{run}/llm", body, at: DateTimeOffset.UtcNow.AddSeconds(-70)))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized, "a signature more than one minute old can't be replayed");
        (await SendAsync(client, $"/api/runs/{run}/llm", body, signedPath: $"/api/runs/{other}/llm"))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized, "the signature covers the run's path");
        (await SendAsync(client, $"/api/runs/{run}/llm", body, tamper: b => b.Replace("\"x\"", "\"y\"")))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized, "and the body");
        var forOther = JsonSerializer.Serialize(new { runId = other, maxTokens = 10, prompts = new[] { "x" } });
        (await SendAsync(client, $"/api/runs/{run}/llm", forOther)).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        model.Prompts.Should().BeEmpty();

        (await SendAsync(client, $"/api/runs/{run}/llm", body)).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresTheory]
    [InlineData("disabled", 403, "llm-refused")]
    [InlineData("no-provider", 403, "llm-refused")]
    [InlineData("no-ai-feature", 402, "feature-not-included")]
    [InlineData("ended", 409, "run-not-active")]
    [InlineData("unknown", 404, "not-found")]
    public async Task ARunMayCallAModelOnlyWhenEverythingAllowsIt(string what, int status, string type)
    {
        var model = new FakeModel();
        var settings = what switch
        {
            "disabled" => new Dictionary<string, string?> { ["Ai:Llm:Enabled"] = "false" },
            "no-provider" => new() { ["Ai:Provider"] = "none" },
            _ => new()
        };
        await using var factory = Factory(model, settings: settings);
        if (what == "no-ai-feature")
            factory.Plan = TestClaims.Plan(["cloud"]);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        if (what == "ended")
            (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 })).EnsureSuccessStatusCode();
        if (what == "unknown")
            run = Guid.NewGuid();

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "x" } });

        ((int)response.StatusCode).Should().Be(status);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be(type);
        model.Prompts.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ABatchsSchema_GoesToTheModelWithEachPrompt()
    {
        var model = new FakeModel();
        await using var factory = Factory(model);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var schema = new { type = "object", properties = new { action = new { @enum = new[] { "buy", "sell" } } }, required = new[] { "action" } };

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, schema, prompts = new[] { "a", "b" } });
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, schema = (object?)null, prompts = new[] { "c" } }))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var prompts = model.Prompts.OrderBy(p => p.Prompt).ToList();
        prompts.Take(2).Should().OnlyContain(p => p.Schema.HasValue &&
            p.Schema.Value.GetRawText() == """{"type":"object","properties":{"action":{"enum":["buy","sell"]}},"required":["action"]}""");
        prompts[2].Schema.Should().BeNull("a null schema is none");
    }

    [PostgresTheory]
    [InlineData("[\"object\"]")]
    [InlineData("\"object\"")]
    [InlineData("TOO_LARGE")]
    public async Task ASchemaThatIsntAnObjectWithinTheCap_Is400(string schema)
    {
        var model = new FakeModel();
        await using var factory = Factory(model);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        if (schema == "TOO_LARGE")
            schema = $$"""{"description":"{{new string('x', RunLlmCommandValidator.MaxSchemaBytes)}}"}""";

        var response = await SendAsync(client, $"/api/runs/{run}/llm", $$"""{"runId":"{{run}}","maxTokens":10,"prompts":["a"],"schema":{{schema}}}""");

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain("must be a JSON object of at most 32768 bytes");
        model.Prompts.Should().BeEmpty();
    }

    [PostgresTheory]
    [InlineData(0, 10, "prompts")]
    [InlineData(65, 10, "prompts")]
    [InlineData(1, 0, "maxTokens")]
    public async Task AMalformedBatchIs400(int prompts, int maxTokens, string field)
    {
        await using var factory = Factory(new FakeModel());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var response = await LlmAsync(client, run, new { runId = run, maxTokens, prompts = Enumerable.Repeat("x", prompts).ToArray() });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain($"\"{field}\":[");
    }

    [PostgresFact]
    public async Task TextIsMeasuredInCodePoints_AsTheRuntimeTheWorkerAndTheCloudrunnerMeasureIt()
    {
        // An emoji is one code point and two UTF-16 units: 32,000 of them pass the runtime, the worker and the
        // cloudrunner, so they pass here too, and the estimates count them as 32,000 characters.
        const string emoji = "\U0001F600";
        var limit = string.Concat(Enumerable.Repeat(emoji, RunLlmCommandValidator.MaxTextChars));
        var model = new FakeModel { Answer = (_, _) => Task.FromResult(new LlmCompletion(string.Concat(Enumerable.Repeat(emoji, 8)), "m", null, null)) };
        await using var factory = Factory(model);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await LlmAsync(client, run, new { runId = run, system = limit, maxTokens = 10, prompts = new[] { limit } });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results")[0];
        result.GetProperty("inputTokens").GetInt64().Should().Be(16_000, "without a reported count, 64,000 code points at four per token");
        result.GetProperty("outputTokens").GetInt64().Should().Be(2, "and the answer's 8 code points");
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { limit + emoji } }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "32,001 code points are one too many");
        (await LlmAsync(client, run, new { runId = run, system = limit + "x", maxTokens = 10, prompts = new[] { "x" } }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
        model.Prompts.Should().ContainSingle();
    }

    [PostgresFact]
    public async Task ABatchTheWorkerTakes_IsTakenAsTheCloudrunnerReencodesIt()
    {
        // The worker sends at most 2 MiB of compact UTF-8 JSON: 21 prompts of 32,000 U+2028 are 2,016,000 bytes of it. The
        // cloudrunner re-encodes it without HTML escaping, but Go's encoding/json always writes U+2028 as \u2028, six
        // bytes for three: the forwarded body is twice as large, the most it can grow.
        var model = new FakeModel { Answer = (_, _) => Task.FromResult(new LlmCompletion("ok", "m", 1, 1)) };
        // Allow the full UTF-8 reservation plus 10 output tokens for each of the 21 prompts.
        await using var factory = Factory(model, settings: new() { ["Ai:Llm:MaxTokensPerRun"] = "2016210" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        const int prompts = 21;
        var prompt = new string('\u2028', RunLlmCommandValidator.MaxTextChars);
        var worker = JsonSerializer.Serialize(new { maxTokens = 10, prompts = Enumerable.Repeat(prompt, prompts) },
            new JsonSerializerOptions(JsonSerializerDefaults.Web) { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping })
            .Replace("\\u2028", "\u2028");
        Encoding.UTF8.GetByteCount(worker).Should().BeLessThanOrEqualTo(2 << 20, "a batch the worker sends");
        var asGo = string.Join(",", Enumerable.Repeat("\"" + string.Concat(Enumerable.Repeat("\\u2028", RunLlmCommandValidator.MaxTextChars)) + "\"", prompts));
        var body = $$"""{"runId":"{{run}}","maxTokens":10,"prompts":[{{asGo}}]}""";
        Encoding.UTF8.GetByteCount(body).Should().BeGreaterThan(4_000_000, "each U+2028 is six bytes now");

        var response = await SendAsync(client, $"/api/runs/{run}/llm", body);

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        model.Prompts.Should().HaveCount(prompts).And.OnlyContain(p => p.Prompt == prompt);
        (await SendAsync(client, $"/api/runs/{run}/llm", new string(' ', (int)RunsEndpoints.LlmBodyBytes + 1)))
            .StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge, "the route still has a cap");
    }

    [PostgresFact]
    public async Task AnUnsignedOrStaleModelCall_IsRefusedBeforeItsBodyIsRead()
    {
        var reads = new BodyReads();
        await using var factory = Factory(new FakeModel(), reads: reads);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var now = DateTimeOffset.UtcNow;

        foreach (var (timestamp, signature) in new (long?, string?)[]
                 {
                     (null, null), (now.ToUnixTimeSeconds(), null), (now.ToUnixTimeSeconds(), "deadbeef"),
                     (now.AddMinutes(-6).ToUnixTimeSeconds(), new string('a', 64))
                 })
        {
            reads.Reset();
            var request = new HttpRequestMessage(HttpMethod.Post, $"/api/runs/{run}/llm")
            {
                Content = new StringContent(new string(' ', 1 << 20), Encoding.UTF8, "application/json")
            };
            if (timestamp is not null)
                request.Headers.Add(ServiceRequestSigner.TimestampHeader, timestamp.Value.ToString(CultureInfo.InvariantCulture));
            if (signature is not null)
                request.Headers.Add(ServiceRequestSigner.SignatureHeader, signature);

            (await client.SendAsync(request)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
            reads.Bytes.Should().Be(0, "nothing of the body is read before the signature headers pass");
        }

        // A well-formed, current signature that is wrong: the body is read (within the cap) to check it.
        reads.Reset();
        (await SendAsync(client, $"/api/runs/{run}/llm", "{}", secret: "another-secret")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        reads.Bytes.Should().Be(2);
    }

    [PostgresFact]
    public async Task CallsAndTokensAreCappedPerRun()
    {
        var model = new FakeModel();
        await using var factory = Factory(model, settings: new() { ["Ai:Llm:MaxCallsPerRun"] = "3", ["Ai:Llm:MaxOutputTokensPerCall"] = "100" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a", "b" } })).StatusCode.Should().Be(HttpStatusCode.OK);
        var capped = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "c", "d" } });
        capped.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var problem = await capped.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("llm-cap");
        problem.GetProperty("detail").GetString().Should().Contain("made 2 of its 3 model calls");
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "c" } })).StatusCode.Should().Be(HttpStatusCode.OK);
        model.Prompts.Should().HaveCount(3);
        // The run says it reached its caps (the run lists' "capped"); a first batch refused shows it too, with no calls.
        var llm = (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("llm");
        llm.GetProperty("calls").GetInt32().Should().Be(3);
        llm.GetProperty("capped").GetBoolean().Should().BeTrue();
        var refusedFirst = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, refusedFirst, new { runId = refusedFirst, maxTokens = 10, prompts = new[] { "a", "b", "c", "d" } }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var first = (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{refusedFirst}")).GetProperty("llm");
        first.GetProperty("calls").GetInt32().Should().Be(0);
        first.GetProperty("capped").GetBoolean().Should().BeTrue();

        await using var tokens = Factory(model, settings: new() { ["Ai:Llm:MaxTokensPerRun"] = "300", ["Ai:Llm:MaxOutputTokensPerCall"] = "100" });
        var tokenClient = tokens.CreateClient();
        var second = await RunsApiTests.StartBatchAsync(tokenClient, await tokenClient.CreateSimulationIdAsync());
        (await LlmAsync(tokenClient, second, new { runId = second, maxTokens = 100, prompts = new[] { "a", "b" } })).StatusCode.Should().Be(HttpStatusCode.OK);
        // 30 used; three more prompts could use 3 x (1 + 100) = 303.
        var overTokens = await LlmAsync(tokenClient, second, new { runId = second, maxTokens = 100, prompts = new[] { "c", "d", "e" } });
        overTokens.StatusCode.Should().Be(HttpStatusCode.Forbidden, "the used tokens plus this batch's worst case pass 300");
        (await overTokens.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("detail").GetString().Should().Contain("Ai:Llm:MaxTokensPerRun");

        // A test run of the assistant may have less left than any run may use, and reserves no more than that.
        var third = await RunsApiTests.StartBatchAsync(tokenClient, await tokenClient.CreateSimulationIdAsync());
        await tokens.ExecuteDbContextAsync(db => db.Runs.Where(r => r.Id == third)
            .ExecuteUpdateAsync(set => set.SetProperty(r => r.LlmTokenLimit, 150)));
        (await LlmAsync(tokenClient, third, new { runId = third, maxTokens = 100, prompts = new[] { "a" } })).StatusCode.Should().Be(HttpStatusCode.OK);
        await tokens.ExecuteDbContextAsync(async db =>
            (await db.RunLlmUsages.SingleAsync(u => u.RunId == third)).ReservedTokens.Should().Be(150));
        var overWhatIsLeft = await LlmAsync(tokenClient, third, new { runId = third, maxTokens = 100, prompts = new[] { "b", "c" } });
        overWhatIsLeft.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await overWhatIsLeft.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("detail").GetString().Should()
            .Contain("of its 150 tokens (what the assistant's other test runs left of Ai:Llm:MaxTokensPerRun)");
    }

    [PostgresFact]
    public async Task ProviderFailuresAndTimeoutsAreAnsweredPerPrompt_AndChargedAsTheAgentsAre()
    {
        var model = new FakeModel
        {
            Answer = (prompt, ct) => prompt.Prompt switch
            {
                "bad-key" => throw new HttpRequestException("Unauthorized: incorrect API key sk-123", null, HttpStatusCode.Unauthorized),
                "down" => throw new HttpRequestException("connection refused"),
                "slow" => Task.Delay(TimeSpan.FromSeconds(10), ct).ContinueWith(_ => new LlmCompletion("late", null, 1, 1), ct),
                _ => Task.FromResult(new LlmCompletion("fine", "m", null, null))
            }
        };
        await using var factory = Factory(model, settings: new() { ["Ai:Llm:TimeoutSeconds"] = "1" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "bad-key", "down", "slow", "ok prompt" } });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var results = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results").EnumerateArray().ToList();
        results[0].GetProperty("error").GetProperty("code").GetString().Should().Be("refused");
        results[0].GetProperty("error").GetProperty("message").GetString().Should().NotContain("sk-123", "the provider's words go to the log only");
        results[1].GetProperty("error").GetProperty("code").GetString().Should().Be("unavailable");
        results[2].GetProperty("error").GetProperty("code").GetString().Should().Be("timeout");
        results[3].GetProperty("text").GetString().Should().Be("fine");
        results[3].GetProperty("inputTokens").GetInt64().Should().Be(3, "without a reported count, the prompt at four characters per token");

        var llm = (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("llm");
        llm.GetProperty("calls").GetInt32().Should().Be(4);
        llm.GetProperty("inputTokens").GetInt64().Should().Be(3, "a call that gave no answer costs nothing");
        llm.GetProperty("outputTokens").GetInt64().Should().Be(1);
    }

    [PostgresFact]
    public async Task TheCloudrunnerMayCallByServiceName()
    {
        await using var factory = Factory(new FakeModel());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var body = JsonSerializer.Serialize(new { runId = run, maxTokens = 10, prompts = new[] { "x" } });
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/runs/{run}/llm") { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        var timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        request.Headers.Host = "backend:8080";
        request.Headers.Add(ServiceRequestSigner.TimestampHeader, timestamp.ToString(CultureInfo.InvariantCulture));
        request.Headers.Add(ServiceRequestSigner.SignatureHeader,
            ServiceRequestSigner.Sign(ChaoxApiFactory.CallbackSecret, "POST", $"/api/runs/{run}/llm", timestamp, Encoding.UTF8.GetBytes(body)));
        (await client.SendAsync(request)).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresTheory]
    [InlineData("Ai:Llm:MaxConcurrency", "0")]
    [InlineData("Ai:Llm:TimeoutSeconds", "600")]
    [InlineData("Ai:Llm:MaxOutputTokensPerCall", "100000")]
    public async Task SettingsOutOfRangeStopStartup(string key, string value)
    {
        await using var factory = Factory(new FakeModel(), settings: new() { [key] = value });
        var start = () => factory.CreateClient();
        start.Should().Throw<Exception>().Where(e => e.ToString().Contains(key));
        await Task.CompletedTask;
    }

    // -- metering --------------------------------------------------------------------------------------------------

    [PostgresFact]
    public async Task TokensAreHeldInBlocks_AndTheUsedOnesCommittedWhenTheRunEnds()
    {
        var meter = new FakeUsageMeter();
        var model = new FakeModel { Usage = (10, 5) };
        await using var factory = Factory(model, meter, new() { ["Ai:Llm:ReserveTokens"] = "300", ["Ai:Llm:MaxOutputTokensPerCall"] = "50" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        // 2 x (1 + 50) = 102 tokens at most: a first block of 300.
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "a", "b" } })).EnsureSuccessStatusCode();
        Tokens(meter.Reserved).Select(r => r.Quantity).Should().Equal(300);
        // Used 30 so far; 4 more at most 204: within the 300 held.
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "c", "d", "e", "f" } })).EnsureSuccessStatusCode();
        Tokens(meter.Reserved).Should().HaveCount(1);
        // Used 90; 6 more at most 306: 90 + 306 - 300 = 96 short, so another block of 300.
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = Enumerable.Repeat("g", 6).ToArray() })).EnsureSuccessStatusCode();
        var reserved = Tokens(meter.Reserved).ToList();
        reserved.Select(r => r.Quantity).Should().Equal(300, 300);
        reserved.Select(r => r.Operation).Should().OnlyContain(id => id.StartsWith($"llm-run:{run}:")).And.OnlyHaveUniqueItems();
        // And a block the third batch didn't need: a fourth batch fits.
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "h" } })).EnsureSuccessStatusCode();
        Tokens(meter.Committed.Select(c => c.Hold)).Should().BeEmpty("nothing is committed while the run goes on");

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2, cpuMillicores = 1000 }))
            .EnsureSuccessStatusCode();

        // 13 calls of 15 tokens: 195 committed against the first block, the second released.
        var committed = meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).ToList();
        committed.Should().ContainSingle().Which.Quantity.Should().Be(195);
        committed[0].Hold.Operation.Should().Be(reserved[0].Operation);
        Tokens(meter.Released).Select(r => r.Operation).Should().Equal(reserved[1].Operation);
        meter.Committed.Should().Contain(c => c.Hold.Meter == UsageMeters.CloudCpuSeconds, "the run's CPU settles with it");
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
        var usage = await UsageAsync(factory, run);
        usage.Quantity.Should().Be(195);
        usage.SettledAtUtc.Should().NotBeNull();

        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "late" } })).StatusCode.Should().Be(HttpStatusCode.Conflict);
    }

    [PostgresFact]
    public async Task ARunMayNameAnOfferedModel_WhoseTokensCountTimesItsMultiplier()
    {
        var meter = new FakeUsageMeter();
        var model = new FakeModel { Usage = (10, 5) };
        await using var factory = Factory(model, meter, new()
        {
            ["Ai:Llm:ReserveTokens"] = "1000",
            ["Ai:Llm:MaxOutputTokensPerCall"] = "50",
            ["Ai:Models:0:Id"] = "large-model",
            ["Ai:Models:0:UsageMultiplier"] = "3",
            ["Ai:Models:1:Id"] = "small-model",
            ["Ai:Models:1:UsageMultiplier"] = "2"
        });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var named = await LlmAsync(client, run, new { runId = run, maxTokens = 50, model = "large-model", prompts = new[] { "a", "b" } });
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "c" } })).EnsureSuccessStatusCode();
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, model = "big-model", prompts = new[] { "d" } })).EnsureSuccessStatusCode();

        named.StatusCode.Should().Be(HttpStatusCode.OK);
        model.Prompts.Select(p => (p.Prompt, p.Model)).Should().BeEquivalentTo(new[]
        {
            ("a", "large-model"), ("b", "large-model"), ("c", "small-model"), ("d", "big-model")
        }, "a call without a model is the run's own (Ai:Llm:Model), and the default Ai:Model is offered too");
        // 2 x (1 + 50) = 102 at most, x 3: the first block held 306 of its 1000.
        Tokens(meter.Reserved).Select(r => r.Quantity).Should().Equal(1000);

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        // large-model: 2 x 15 x 3 = 90; the run's own small-model, offered at 2: 30; the default big-model: 15.
        var committed = meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).ToList();
        committed.Should().ContainSingle().Which.Quantity.Should().Be(135);
        var usage = await UsageAsync(factory, run);
        usage.Quantity.Should().Be(135);
        (usage.InputTokens, usage.OutputTokens).Should().Be((40L, 20L), "the provider's own tokens are kept as they were");
    }

    [PostgresFact]
    public async Task ARunsCalls_AreWeighed_ByInputCachedInputAndOutput()
    {
        var meter = new FakeUsageMeter();
        // 100 input tokens, 60 of them from the provider's cache, and 20 output tokens (thinking included); then a call
        // that reported only its total.
        var model = new FakeModel
        {
            Answer = (prompt, _) => Task.FromResult(prompt.Prompt == "total"
                ? new LlmCompletion("ok", "small-model", null, null, TotalTokens: 30)
                : new LlmCompletion("ok", "small-model", 100, 20, CachedInputTokens: 60))
        };
        await using var factory = Factory(model, meter, new()
        {
            ["Ai:Llm:ReserveTokens"] = "10000",
            ["Ai:Llm:MaxOutputTokensPerCall"] = "50",
            // The run's own model takes its weights from its entry.
            ["Ai:Models:0:Id"] = "small-model",
            ["Ai:Models:0:UsageMultiplier"] = "2",
            ["Ai:Models:0:OutputMultiplier"] = "10",
            ["Ai:Models:0:CachedInputMultiplier"] = "0.1"
        });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var answer = await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = new[] { "a", "total" } });
        answer.EnsureSuccessStatusCode();
        var results = (await answer.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results");
        (results[0].GetProperty("inputTokens").GetInt64(), results[0].GetProperty("outputTokens").GetInt64()).Should().Be((100L, 20L));
        (results[1].GetProperty("inputTokens").GetInt64(), results[1].GetProperty("outputTokens").GetInt64()).Should().Be((0L, 30L),
            "a bare total counts as output");

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        // 40 x 2 + 60 x 0.1 + 20 x 10 = 286, and 30 x 10 = 300.
        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Should().ContainSingle().Which.Quantity.Should().Be(586);
        var usage = await UsageAsync(factory, run);
        (usage.Quantity, usage.ChargedTokens, usage.InputTokens, usage.OutputTokens).Should().Be((586L, 586L, 100L, 50L));
    }

    [PostgresTheory]
    [InlineData("other-model", 400, "invalid-request")]
    [InlineData("two words", 400, "invalid-request")]
    public async Task AModelTheServerDoesntOffer_IsRefused(string name, int status, string type)
    {
        var model = new FakeModel();
        await using var factory = Factory(model, settings: new() { ["Ai:Models:1:Id"] = "large-model" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, model = name, prompts = new[] { "x" } });

        ((int)response.StatusCode).Should().Be(status);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be(type);
        model.Prompts.Should().BeEmpty();
    }

    [PostgresTheory]
    [InlineData("failed")]
    [InlineData("error")]
    [InlineData("canceled")]
    public async Task TokensAreSettledHoweverTheRunEnds(string end)
    {
        var meter = new FakeUsageMeter();
        var runner = new FakeCloudRunner();
        await using var factory = Factory(new FakeModel { Usage = (7, 3) }, meter, runner: runner);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a", "b" } })).EnsureSuccessStatusCode();

        if (end == "canceled")
            (await client.PostAsync($"/api/runs/{run}/cancel", null)).EnsureSuccessStatusCode();
        else
            (await Callbacks.PostAsync(client, run, new
            {
                runId = run, status = end, stepsCompleted = 1, durationSeconds = 1,
                error = end == "failed" ? (object)new { phase = "step", message = "boom" } : new { message = "the pod was evicted" }
            })).EnsureSuccessStatusCode();

        // The tokens were spent whatever happened to the run (even an infrastructure error, whose CPU isn't charged).
        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(20);
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
        (await UsageAsync(factory, run)).SettledAtUtc.Should().NotBeNull();
    }

    [PostgresFact]
    public async Task ABatchInFlightWhenTheRunEnds_HoldsSettlementUntilItIsCounted()
    {
        var meter = new FakeUsageMeter();
        var gate = new TaskCompletionSource();
        var started = new TaskCompletionSource();
        var model = new FakeModel
        {
            Answer = async (prompt, _) =>
            {
                started.TrySetResult();
                await gate.Task;
                return new LlmCompletion("done", "m", 40, 2);
            }
        };
        await using var factory = Factory(model, meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var inFlight = LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "think" } });
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 })).EnsureSuccessStatusCode();

        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().BeNull("a batch is still being answered");
        (await UsageAsync(factory, run)).IsClosed.Should().BeFalse();
        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Should().BeEmpty();

        gate.SetResult();
        (await inFlight).StatusCode.Should().Be(HttpStatusCode.OK);
        await RetrySettlementAsync(factory, run);

        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(42);
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
    }

    [PostgresFact]
    public async Task ARunEndingWhileItsFirstBatchIsAdmitted_RefusesTheBatch_AndHoldsNothing()
    {
        var meter = new FakeUsageMeter();
        var model = new FakeModel();
        var race = new RunLlmRace();
        await using var factory = Factory(model, meter, race: race);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        // The batch was checked against the active run; the run ends, and is settled, before its usage is added.
        race.BeforeFirstAdd = async () =>
            (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } });

        race.Fired.Should().BeTrue();
        response.StatusCode.Should().Be(HttpStatusCode.Conflict, "the settlement closed the run's usage first");
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("run-not-active");
        model.Prompts.Should().BeEmpty();
        Tokens(meter.Reserved).Should().BeEmpty("no block may be held past the run's settlement");
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
        var usage = await UsageAsync(factory, run);
        (usage.IsClosed, usage.SettledAtUtc is not null, usage.Calls, usage.ReservedTokens).Should().Be((true, true, 0, 0L));
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("llm").ValueKind
            .Should().Be(JsonValueKind.Null, "the run made no calls");
    }

    [PostgresFact]
    public async Task ARunsModelUsage_IsDeletedWithTheRun()
    {
        var meter = new FakeUsageMeter();
        await using var factory = Factory(new FakeModel { Usage = (7, 3) }, meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } })).EnsureSuccessStatusCode();
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();
        (await UsageAsync(factory, run)).SettledAtUtc.Should().NotBeNull();

        (await client.DeleteAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        // Its usage held who it was charged to (each block's user) and where: nothing of it stays.
        await factory.ExecuteDbContextAsync(async db =>
            (await db.RunLlmUsages.CountAsync(u => u.RunId == run)).Should().Be(0));
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "late" } })).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ARunDeletedWhileItsFirstBatchIsAdmitted_RefusesTheBatch_AndLeavesNoUsage()
    {
        var meter = new FakeUsageMeter();
        var model = new FakeModel();
        var race = new RunLlmRace();
        await using var factory = Factory(model, meter, race: race);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        // The batch was checked against the active run; the run ends, is settled and deleted (its closed usage with it)
        // before the batch adds its usage.
        race.BeforeFirstAdd = async () =>
        {
            (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
                .EnsureSuccessStatusCode();
            (await client.DeleteAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        };

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } });

        race.Fired.Should().BeTrue();
        response.StatusCode.Should().Be(HttpStatusCode.Conflict, "the run is gone: nothing could settle a usage added now");
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("run-not-active");
        model.Prompts.Should().BeEmpty();
        Tokens(meter.Reserved).Should().BeEmpty("no block may be held for a run that is gone");
        await factory.ExecuteDbContextAsync(async db =>
            (await db.RunLlmUsages.CountAsync(u => u.RunId == run)).Should().Be(0));
    }

    [PostgresFact]
    public async Task ABatchAdmittedWhileTheRunIsSettled_HoldsSettlementUntilItIsCounted()
    {
        var meter = new FakeUsageMeter();
        var race = new RunLlmRace();
        await using var factory = Factory(new FakeModel(), meter, race: race);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var active = await RunAsync(factory, run);
        // The settlement found no usage; a batch checked against the active run adds and admits one before the
        // settlement adds its closed one.
        race.BeforeFirstAdd = async () =>
        {
            using var scope = factory.Services.CreateScope();
            var workspace = await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Workspaces.IWorkspaceRepository>()
                .GetByIdAsync(active.WorkspaceId);
            await scope.ServiceProvider.GetRequiredService<RunLlmMetering>().AdmitAsync(active, workspace!, 1, 20, CancellationToken.None);
        };

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        race.Fired.Should().BeTrue();
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().BeNull("the batch is still in flight");
        (await UsageAsync(factory, run)).IsClosed.Should().BeFalse();
        Tokens(meter.Reserved).Should().ContainSingle();

        using (var scope = factory.Services.CreateScope())
            await scope.ServiceProvider.GetRequiredService<RunLlmMetering>().CompleteAsync(run, 20, 7, 3);
        await RetrySettlementAsync(factory, run);

        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(10);
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
        (await UsageAsync(factory, run)).SettledAtUtc.Should().NotBeNull();
    }

    [PostgresFact]
    public async Task ABatchThatNeverCompletes_IsFreeOnceStale()
    {
        var meter = new FakeUsageMeter();
        await using var factory = Factory(new FakeModel(), meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } })).EnsureSuccessStatusCode();
        // As if an API replica admitted a batch and stopped before it counted it, 11 minutes ago.
        await factory.ExecuteDbContextAsync(async db =>
        {
            var usage = await db.RunLlmUsages.SingleAsync(u => u.RunId == run);
            usage.Admit(1, 410).Should().BeTrue();
            db.Entry(usage).Property(u => u.LastAdmittedAtUtc).CurrentValue = DateTime.UtcNow.AddMinutes(-11);
            await db.SaveChangesAsync();
        });

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 })).EnsureSuccessStatusCode();

        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(15);
    }

    [PostgresFact]
    public async Task ACommitTheMeterCantTakeYet_IsRetried()
    {
        var meter = new FakeUsageMeter { LosesCharge = _ => true };
        await using var factory = Factory(new FakeModel(), meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } })).EnsureSuccessStatusCode();
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 })).EnsureSuccessStatusCode();

        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().BeNull("the charge was neither sent nor stored");
        meter.LosesCharge = _ => false;
        await RetrySettlementAsync(factory, run);
        (await RunAsync(factory, run)).UsageSettledAtUtc.Should().NotBeNull();
        meter.Committed.Where(c => c.Hold.Meter == UsageMeters.AiTokens).Select(c => c.Quantity).Should().Equal(15);
    }

    [PostgresFact]
    public async Task WithoutBudget_TheBatchIsRefused_AndNothingIsCounted()
    {
        var meter = new FakeUsageMeter { Refuse = r => r.Meter == UsageMeters.AiTokens ? new UsageLimitException("Nothing is left.") : null };
        var model = new FakeModel();
        await using var factory = Factory(model, meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } });

        response.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("usage-limit");
        model.Prompts.Should().BeEmpty();
        (await UsageAsync(factory, run)).Calls.Should().Be(0);
    }

    [PostgresFact]
    public async Task TheRunsDetailAndListsShowItsModelCalls_AndItsTokensAreCharged()
    {
        await using var factory = Factory(new FakeModel { Usage = (10, 5) });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var quiet = await RunsApiTests.StartBatchAsync(client, simulation);
        var run = await RunsApiTests.StartBatchAsync(client, simulation);
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a", "b", "c" } })).EnsureSuccessStatusCode();

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        detail.GetProperty("llm").GetProperty("calls").GetInt32().Should().Be(3);
        detail.GetProperty("llm").GetProperty("inputTokens").GetInt64().Should().Be(30);
        detail.GetProperty("llm").GetProperty("outputTokens").GetInt64().Should().Be(15);
        // The lists have it too (one lookup for the page), and null for a run that made no calls.
        foreach (var list in new[] { $"/api/simulations/{simulation}/runs", $"/api/workspaces/{await client.PersonalSlugAsync()}/runs" })
        {
            var listed = (await client.GetItemsAsync(list)).EnumerateArray()
                .ToDictionary(r => r.GetProperty("id").GetGuid(), r => r.GetProperty("llm"));
            listed.Keys.Should().BeEquivalentTo([run, quiet], list);
            listed[run].GetProperty("calls").GetInt32().Should().Be(3, list);
            listed[run].GetProperty("inputTokens").GetInt64().Should().Be(30, list);
            listed[run].GetProperty("outputTokens").GetInt64().Should().Be(15, list);
            listed[run].GetProperty("capped").GetBoolean().Should().BeFalse(list);
            listed[quiet].ValueKind.Should().Be(JsonValueKind.Null, list);
        }

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 })).EnsureSuccessStatusCode();
        factory.Meter.Charged("ai_tokens").Should().Equal(45);
    }

    [PostgresFact]
    public async Task ThePollerKeepsTheBlocksHeldWhileTheRunGoes()
    {
        var meter = new FakeUsageMeter();
        await using var factory = Factory(new FakeModel(), meter);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 10, prompts = new[] { "a" } })).EnsureSuccessStatusCode();
        await factory.ExecuteDbContextAsync(async db =>
        {
            var usage = await db.RunLlmUsages.SingleAsync(u => u.RunId == run);
            db.Entry(usage).Property(u => u.ReservationRenewedAtUtc).CurrentValue = DateTime.UtcNow.AddMinutes(-11);
            await db.SaveChangesAsync();
        });

        await new RunStatusPollingService(factory.Services.GetRequiredService<IServiceScopeFactory>(), TimeProvider.System,
            NullLogger<RunStatusPollingService>.Instance)
            .PollOnceAsync(CancellationToken.None);

        meter.Extended.Should().ContainSingle(e => e.Operation.StartsWith($"llm-run:{run}:"));
        (await UsageAsync(factory, run)).ReservationRenewedAtUtc.Should().BeCloseTo(DateTime.UtcNow, TimeSpan.FromMinutes(1));
    }

    [PostgresFact]
    public async Task ABlockThatLapsed_DoesntStopThePollerExtendingTheOthers()
    {
        // Two blocks; the first can't be kept any longer. The second is still extended,
        // now and on later polls, and the first is never asked again.
        var meter = new FakeUsageMeter();
        var model = new FakeModel { Usage = (10, 5) };
        await using var factory = Factory(model, meter, new() { ["Ai:Llm:ReserveTokens"] = "300", ["Ai:Llm:MaxOutputTokensPerCall"] = "50" });
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = Enumerable.Repeat("a", 5).ToArray() })).EnsureSuccessStatusCode();
        (await LlmAsync(client, run, new { runId = run, maxTokens = 50, prompts = Enumerable.Repeat("b", 5).ToArray() })).EnsureSuccessStatusCode();
        var blocks = Tokens(meter.Reserved).Select(r => r.Operation).ToList();
        blocks.Should().HaveCount(2);
        meter.Lapsed = held => held.Operation == blocks[0];
        var poller = new RunStatusPollingService(factory.Services.GetRequiredService<IServiceScopeFactory>(), TimeProvider.System,
            NullLogger<RunStatusPollingService>.Instance);

        foreach (var poll in new[] { 1, 2 })
        {
            await factory.ExecuteDbContextAsync(async db =>
            {
                var usage = await db.RunLlmUsages.SingleAsync(u => u.RunId == run);
                db.Entry(usage).Property(u => u.ReservationRenewedAtUtc).CurrentValue = DateTime.UtcNow.AddMinutes(-11);
                await db.SaveChangesAsync();
            });
            meter.Extended.Clear();

            await poller.PollOnceAsync(CancellationToken.None);

            var asked = meter.Extended.Select(e => e.Operation).Where(o => o.StartsWith($"llm-run:{run}:", StringComparison.Ordinal)).ToList();
            asked.Should().Contain(blocks[1], $"poll {poll}");
            if (poll == 2)
                asked.Should().NotContain(blocks[0], "a refused block is never asked again");
            var after = await UsageAsync(factory, run);
            after.ReservationExtendRefusedAtUtc.Should().BeNull($"poll {poll}: the second block is still held");
            after.ReservationRenewedAtUtc.Should().BeCloseTo(DateTime.UtcNow, TimeSpan.FromMinutes(1));
            after.Blocks.Select(b => b.ExtendRefused).Should().Equal(true, false);
        }
    }

    // -- helpers ---------------------------------------------------------------------------------------------------

    private static ChaoxApiFactory Factory(
        FakeModel model, IUsageMeter? meter = null, Dictionary<string, string?>? settings = null, FakeCloudRunner? runner = null,
        RunLlmRace? race = null, BodyReads? reads = null)
    {
        var all = new Dictionary<string, string?>(Llm);
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return RunsApiTestsFactory(runner ?? new FakeCloudRunner(), all, services =>
        {
            services.RemoveAll<IRunLlmModel>();
            services.AddSingleton<IRunLlmModel>(model);
            if (meter is not null)
            {
                services.RemoveAll<IUsageMeter>();
                services.AddSingleton<IUsageMeter>(meter);
            }
            race?.Install(services);
            reads?.Install(services);
        });
    }

    private static ChaoxApiFactory RunsApiTestsFactory(FakeCloudRunner runner, Dictionary<string, string?> settings, Action<IServiceCollection> more)
    {
        var all = new Dictionary<string, string?>
        {
            ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
        };
        foreach (var (key, value) in settings)
            all[key] = value;
        return new ChaoxApiFactory(all, services =>
        {
            RunsApiTests.Replace(services, runner, new InMemoryObjectStorage());
            more(services);
        });
    }

    private static Task<HttpResponseMessage> LlmAsync(HttpClient client, Guid run, object body) =>
        SendAsync(client, $"/api/runs/{run}/llm", JsonSerializer.Serialize(body, new JsonSerializerOptions(JsonSerializerDefaults.Web)));

    /// <summary>A request as the cloudrunner signs it (method, target, timestamp, body), with what a test changes.</summary>
    private static Task<HttpResponseMessage> SendAsync(
        HttpClient client, string path, string body, bool sign = true, string secret = ChaoxApiFactory.CallbackSecret,
        DateTimeOffset? at = null, string? signedPath = null, Func<string, string>? tamper = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new StringContent(tamper?.Invoke(body) ?? body, Encoding.UTF8, "application/json")
        };
        if (sign)
        {
            var timestamp = (at ?? DateTimeOffset.UtcNow).ToUnixTimeSeconds();
            request.Headers.Add(ServiceRequestSigner.TimestampHeader, timestamp.ToString(CultureInfo.InvariantCulture));
            request.Headers.Add(ServiceRequestSigner.SignatureHeader,
                ServiceRequestSigner.Sign(secret, "POST", signedPath ?? path, timestamp, Encoding.UTF8.GetBytes(body)));
        }
        return client.SendAsync(request);
    }

    private static async Task<Run> RunAsync(ChaoxApiFactory factory, Guid id)
    {
        Run? run = null;
        await factory.ExecuteDbContextAsync(async db => run = await db.Runs.AsNoTracking().SingleAsync(r => r.Id == id));
        return run!;
    }

    private static IEnumerable<Held> Tokens(IEnumerable<Held> requests) => requests.Where(r => r.Meter == UsageMeters.AiTokens);

    private static async Task<RunLlmUsage> UsageAsync(ChaoxApiFactory factory, Guid id)
    {
        RunLlmUsage? usage = null;
        await factory.ExecuteDbContextAsync(async db =>
            usage = await db.RunLlmUsages.AsNoTracking().SingleOrDefaultAsync(u => u.RunId == id) ?? new RunLlmUsage(id, Guid.NewGuid()));
        return usage!;
    }

    private static async Task RetrySettlementAsync(ChaoxApiFactory factory, Guid id)
    {
        using var scope = factory.Services.CreateScope();
        var run = await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(id);
        await scope.ServiceProvider.GetRequiredService<RunTransitions>().RetrySettlementAsync(run!, CancellationToken.None);
    }

    /// <summary>The model: answers "re: {prompt}" (or <see cref="Answer"/>), and remembers what it was asked.</summary>
    private sealed class FakeModel : IRunLlmModel
    {
        private int _inFlight;
        private int _most;

        public ConcurrentQueue<LlmPrompt> Prompts { get; } = new();
        public TimeSpan Delay { get; init; }
        public (long Input, long Output)? Usage { get; init; }
        public Func<LlmPrompt, CancellationToken, Task<LlmCompletion>>? Answer { get; init; }
        public int MostAtOnce => Volatile.Read(ref _most);

        public async Task<LlmCompletion> CompleteAsync(LlmPrompt prompt, CancellationToken cancellationToken)
        {
            Prompts.Enqueue(prompt);
            var now = Interlocked.Increment(ref _inFlight);
            int most;
            while (now > (most = Volatile.Read(ref _most)) && Interlocked.CompareExchange(ref _most, now, most) != most)
            {
            }
            try
            {
                if (Delay > TimeSpan.Zero)
                    await Task.Delay(Delay, cancellationToken);
                if (Answer is not null)
                    return await Answer(prompt, cancellationToken);
                return new LlmCompletion("re: " + prompt.Prompt, "small-model", Usage?.Input ?? 11, Usage?.Output ?? 4);
            }
            finally
            {
                Interlocked.Decrement(ref _inFlight);
            }
        }
    }
}
