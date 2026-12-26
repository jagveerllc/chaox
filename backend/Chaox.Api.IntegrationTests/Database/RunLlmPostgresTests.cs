using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs.Llm;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Http;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// A run's model calls on PostgreSQL (C18): its batches admitted at once by several writers stay within the caps (the
/// row version makes each decide on the current counts), the usage records of its settlement are unique, and a run
/// ending while its first batch is admitted leaves no usage unsettled (the primary key decides who adds it).
/// </summary>
public class RunLlmPostgresTests : IAsyncLifetime
{
    private readonly RunLlmRace _race = new();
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
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1",
                ["Ai:Provider"] = "openai",
                ["Ai:BaseUrl"] = "http://127.0.0.1:1/v1",
                ["Ai:Llm:Enabled"] = "true",
                ["Ai:Llm:MaxCallsPerRun"] = "20",
                ["Ai:Llm:ReserveTokens"] = "100"
            },
            services =>
            {
                RunsApiTests.Replace(services, new FakeCloudRunner(), new InMemoryObjectStorage());
                services.RemoveAll<IRunLlmModel>();
                services.AddSingleton<IRunLlmModel, SlowModel>();
                _race.Install(services);
            });
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task BatchesAdmittedAtOnce_StayWithinTheCaps_AndSettleOnce()
    {
        var client = _factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        // Eight batches of three at once: 18 calls fit in 20, so six are answered and two refused, whatever the order.
        var answers = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            SendAsync(client, run, new { runId = run, maxTokens = 40, prompts = new[] { $"a{i}", $"b{i}", $"c{i}" } })));

        answers.Count(a => a.StatusCode == HttpStatusCode.OK).Should().Be(6);
        answers.Count(a => a.StatusCode == HttpStatusCode.Forbidden).Should().Be(2);
        var usage = await _factory.Services.CreateScope().ServiceProvider.GetRequiredService<ChaoxDbContext>()
            .RunLlmUsages.AsNoTracking().SingleAsync(u => u.RunId == run);
        usage.Calls.Should().Be(18);
        usage.PendingTokens.Should().Be(0);
        (usage.InputTokens, usage.OutputTokens).Should().Be((18 * 9L, 18 * 2L));
        usage.Blocks.Should().HaveCountGreaterThan(1, "blocks of 100 tokens are reserved as the batches need them");
        usage.ReservedTokens.Should().BeGreaterThanOrEqualTo(usage.UsedTokens);

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();
        // Settled again (as the poller would): nothing is charged twice.
        using (var scope = _factory.Services.CreateScope())
        {
            var settlement = scope.ServiceProvider.GetRequiredService<RunLlmMetering>();
            var stored = await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Runs.IRunRepository>().GetByIdAsync(run);
            (await settlement.SettleAsync(stored!, CancellationToken.None)).Should().BeTrue();
        }
        _factory.Meter.Charged("ai_tokens").Sum().Should().Be(18 * 11L);
        // The run lists read the page's calls in one query.
        var listed = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/runs"))
            .EnumerateArray().Single();
        listed.GetProperty("llm").GetProperty("calls").GetInt32().Should().Be(18);
    }

    [PostgresFact]
    public async Task ARunEndingWhileItsFirstBatchIsAdmitted_RefusesTheBatch_AndLeavesNothingUnsettled()
    {
        var client = _factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        // The batch was checked against the active run; the run ends, and is settled, before its usage is added.
        _race.BeforeFirstAdd = async () =>
            (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        var response = await SendAsync(client, run, new { runId = run, maxTokens = 40, prompts = new[] { "a" } });

        _race.Fired.Should().BeTrue();
        response.StatusCode.Should().Be(HttpStatusCode.Conflict, "the settlement added the run's usage closed first");
        var usage = await UsageAsync(run);
        (usage.IsClosed, usage.SettledAtUtc is not null, usage.Calls, usage.Blocks.Count).Should().Be((true, true, 0, 0));
        (await RunAsync(run)).UsageSettledAtUtc.Should().NotBeNull();
        _factory.Meter.Charged("ai_tokens").Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ABatchAdmittedWhileTheRunIsSettled_IsSettledOnceItIsCounted()
    {
        var client = _factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var active = await RunAsync(run);
        // The settlement found no usage; a batch checked against the active run adds and admits one before the
        // settlement's own add, which then fails on the primary key.
        _race.BeforeFirstAdd = async () =>
        {
            using var scope = _factory.Services.CreateScope();
            var workspace = await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Workspaces.IWorkspaceRepository>()
                .GetByIdAsync(active.WorkspaceId);
            await scope.ServiceProvider.GetRequiredService<RunLlmMetering>().AdmitAsync(active, workspace!, 1, 50, CancellationToken.None);
        };

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 5, durationSeconds = 2 }))
            .EnsureSuccessStatusCode();

        _race.Fired.Should().BeTrue();
        (await RunAsync(run)).UsageSettledAtUtc.Should().BeNull("the batch is still in flight");
        (await UsageAsync(run)).IsClosed.Should().BeFalse();
        using (var scope = _factory.Services.CreateScope())
        {
            await scope.ServiceProvider.GetRequiredService<RunLlmMetering>().CompleteAsync(run, 50, 9, 2);
            var ended = await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Runs.IRunRepository>().GetByIdAsync(run);
            await scope.ServiceProvider.GetRequiredService<Chaox.Application.Runs.RunTransitions>().RetrySettlementAsync(ended!, CancellationToken.None);
        }
        (await RunAsync(run)).UsageSettledAtUtc.Should().NotBeNull();
        (await UsageAsync(run)).SettledAtUtc.Should().NotBeNull();
        _factory.Meter.Charged("ai_tokens").Sum().Should().Be(11);
    }

    private async Task<Chaox.Domain.Usage.RunLlmUsage> UsageAsync(Guid run)
    {
        using var scope = _factory.Services.CreateScope();
        return await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().RunLlmUsages.AsNoTracking().SingleAsync(u => u.RunId == run);
    }

    private async Task<Chaox.Domain.Runs.Run> RunAsync(Guid run)
    {
        using var scope = _factory.Services.CreateScope();
        return (await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Runs.IRunRepository>().GetByIdAsync(run))!;
    }

    private static Task<HttpResponseMessage> SendAsync(HttpClient client, Guid run, object value)
    {
        var body = JsonSerializer.Serialize(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/runs/{run}/llm") { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        var timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        request.Headers.Add(ServiceRequestSigner.TimestampHeader, timestamp.ToString(System.Globalization.CultureInfo.InvariantCulture));
        request.Headers.Add(ServiceRequestSigner.SignatureHeader,
            ServiceRequestSigner.Sign(ChaoxApiFactory.CallbackSecret, "POST", $"/api/runs/{run}/llm", timestamp, Encoding.UTF8.GetBytes(body)));
        return client.SendAsync(request);
    }

    private sealed class SlowModel : IRunLlmModel
    {
        public async Task<LlmCompletion> CompleteAsync(LlmPrompt prompt, CancellationToken cancellationToken)
        {
            await Task.Delay(20, cancellationToken);
            return new LlmCompletion("ok", "m", 9, 2);
        }
    }
}
