using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs.Services;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// The runs API (C11) through HTTP with a fake cloudrunner: quick runs waited for, batch runs answered at once,
/// callbacks, cancel, delete, and who may read and change runs.
/// </summary>
public class RunsApiTests
{
    private static readonly Dictionary<string, string?> ServerRuns = new()
    {
        ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
        ["Storage:Provider"] = "s3",
        ["Storage:Bucket"] = "chaox",
        ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
    };

    [PostgresFact]
    public async Task AQuickRun_ThatEndsWithinTheWait_Is201_WithTheEndedRun()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        // The cloudrunner reports the end in a callback a moment after it took the run.
        var reported = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        runner.AfterRunCreated = id =>
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    await Task.Delay(300);
                    storage.PutRecording(id, runtime: "0.3.1");
                    using var callback = await Callbacks.PostAsync(factory.CreateClient(), id, new
                    {
                        runId = id, status = "completed", stepsCompleted = 600, durationSeconds = 2, cpuMillicores = 1000,
                        outputUri = $"s3://chaox/runs/{id}", summary = new { mean_height = 31.5 }
                    });
                    callback.EnsureSuccessStatusCode();
                    reported.SetResult(Stopwatch.GetTimestamp());
                }
                catch (Exception ex)
                {
                    reported.SetException(ex);
                }
            });
            return Task.CompletedTask;
        };

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new
        {
            kind = "quick", seed = 3, @params = new { n = 10 }, changes = new[] { new { step = 4, @params = new { n = 12 } } }
        });
        var answered = Stopwatch.GetTimestamp();

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        // Timed from the callback, not from the request: the first requests to a cold host can take seconds on a busy machine.
        var reportedAt = await reported.Task.WaitAsync(TimeSpan.FromSeconds(30));
        Stopwatch.GetElapsedTime(reportedAt, answered).Should().BeLessThan(TimeSpan.FromSeconds(4), "the callback wakes the wait");
        var run = await response.Content.ReadFromJsonAsync<JsonElement>();
        response.Headers.Location!.ToString().Should().Be($"/api/runs/{run.GetProperty("id").GetGuid()}");
        run.GetProperty("status").GetString().Should().Be("completed");
        run.GetProperty("kind").GetString().Should().Be("quick");
        run.GetProperty("origin").GetString().Should().Be("web");
        run.GetProperty("seed").GetInt64().Should().Be(3);
        run.GetProperty("params").GetProperty("n").GetInt32().Should().Be(10);
        run.GetProperty("changes").GetRawText().Should().Be("""[{"step":4,"params":{"n":12}}]""");
        run.GetProperty("stepsCompleted").GetInt32().Should().Be(600);
        run.GetProperty("summary").GetProperty("mean_height").GetDouble().Should().Be(31.5);
        run.GetProperty("hasRecording").GetBoolean().Should().BeTrue();
        run.GetProperty("resources").GetProperty("timeLimitSeconds").GetInt32().Should().Be(60);
        run.GetProperty("codeSha256").GetString().Should().HaveLength(64);
        run.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.String);
        // What the recording's run.json says is in the answer already, as in a later GET.
        run.GetProperty("runtimeVersion").GetString().Should().Be("0.3.1");
        run.GetProperty("params").GetProperty("wrap").GetBoolean().Should().BeTrue("a parameter left at its default is recorded");
        run.GetProperty("steps").GetInt32().Should().Be(10);
        run.GetProperty("dt").GetDouble().Should().Be(0.5);
        run.GetProperty("recordEvery").GetInt32().Should().Be(2);
    }

    [PostgresFact]
    public async Task AQuickRunWhoseCallbackIsLost_IsFoundByAskingTheCloudrunner()
    {
        var runner = new FakeCloudRunner { CompleteOnSubmit = true };
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { });

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetString().Should().Be("completed");
    }

    [PostgresFact]
    public async Task AQuickRunThatOutlivesTheWait_Is202_WithTheRunSoFar()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner, new() { ["Runs:Quick:WaitSeconds"] = "1" });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "quick" });

        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var run = await response.Content.ReadFromJsonAsync<JsonElement>();
        run.GetProperty("status").GetString().Should().Be("queued");
        var id = run.GetProperty("id").GetGuid();

        // It ends later, by callback, and the run says so.
        (await Callbacks.PostAsync(client, id, new { runId = id, status = "running" })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{id}")).GetProperty("status").GetString().Should().Be("running");
        (await Callbacks.PostAsync(client, id, new { runId = id, status = "time_limit", stepsCompleted = 10, durationSeconds = 60, outputUri = $"s3://chaox/runs/{id}" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var ended = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{id}");
        ended.GetProperty("status").GetString().Should().Be("time_limit");
        ended.GetProperty("durationSeconds").GetDouble().Should().Be(60);
    }

    [PostgresFact]
    public async Task ABatchRun_IsAnswered202AtOnce_WithTheResourcesItAskedFor()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new
        {
            kind = "batch", steps = 5000, dt = 0.05, recordEvery = 10, timeLimitSeconds = 1200, cpuMillicores = 2000, memoryMb = 4096,
            source = "import chaox as cx\ndef setup(sim): pass\ndef step(sim, dt): pass\n"
        });

        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var run = await response.Content.ReadFromJsonAsync<JsonElement>();
        run.GetProperty("kind").GetString().Should().Be("batch");
        run.GetProperty("steps").GetInt32().Should().Be(5000);
        run.GetProperty("dt").GetDouble().Should().Be(0.05);
        run.GetProperty("recordEvery").GetInt32().Should().Be(10);
        run.GetProperty("resources").GetProperty("cpuMillicores").GetInt32().Should().Be(2000);
        run.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.Null, "it ran other code than the version's");
        var submitted = runner.Submitted.Values.Single();
        submitted.TimeLimitSeconds.Should().Be(1200);
        submitted.MemoryMb.Should().Be(4096);
        submitted.Source.Should().StartWith("import chaox");
    }

    [PostgresTheory]
    [InlineData("""{"kind":"sweep"}""", "kind")]
    [InlineData("""{"kind":"quick","cpuMillicores":2000}""", "fixed resources")]
    [InlineData("""{"steps":0}""", "Steps")]
    [InlineData("""{"params":[1,2]}""", "params")]
    [InlineData("""{"changes":[{"step":0,"params":{"n":1}}]}""", "changes")]
    [InlineData("""{"seed":-1}""", "Seed")]
    public async Task InvalidRunRequests_Are400(string body, string field)
    {
        await using var factory = Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs", new StringContent(body, System.Text.Encoding.UTF8, "application/json"));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain(field);
    }

    [PostgresFact]
    public async Task ListAndGet_ShowTheSimulationsRuns_NewestFirst()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var other = await client.CreateSimulationIdAsync();
        var first = await StartBatchAsync(client, simulation);
        await Task.Delay(20);
        var second = await StartBatchAsync(client, simulation);
        await StartBatchAsync(client, other);

        var list = $"/api/simulations/{simulation}/runs";
        (await client.GetIdsAsync(list)).Should().Equal(second, first);
        (await client.GetIdsOneByOneAsync(list)).Should().Equal(second, first);
        (await client.GetAsync($"{list}?cursor=2")).StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // The next page is what comes after the last run shown, also when that one has been deleted.
        var next = (await client.GetFromJsonAsync<JsonElement>($"{list}?limit=1")).GetProperty("nextCursor").GetString();
        await client.PostAsync($"/api/runs/{second}/cancel", null);
        (await client.DeleteAsync($"/api/runs/{second}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await client.GetIdsAsync($"{list}?cursor={next}")).Should().Equal(first);

        (await client.GetAsync($"/api/runs/{Guid.NewGuid()}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task Cancel_StopsTheRun_AndAnEndedRunStaysAsItEnded()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var run = await StartBatchAsync(client, simulation);

        var cancelled = await client.PostAsync($"/api/runs/{run}/cancel", null);

        cancelled.StatusCode.Should().Be(HttpStatusCode.OK);
        (await cancelled.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetString().Should().Be("canceled");
        runner.CancelledRuns.Should().Contain(run);
        (await client.PostAsync($"/api/runs/{run}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", outputUri = $"s3://chaox/runs/{run}" }))
            .StatusCode.Should().Be(HttpStatusCode.OK, "a late callback is accepted and ignored");
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("status").GetString().Should().Be("canceled");
    }

    [PostgresFact]
    public async Task ACancelTheCloudrunnerCantCarryOut_Is503_AndTheRunGoesOn()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var run = await StartBatchAsync(client, await client.CreateSimulationIdAsync());
        runner.FailCancels = true;

        var response = await client.PostAsync($"/api/runs/{run}/cancel", null);

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        response.Headers.RetryAfter.Should().NotBeNull();
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("run-not-stopped");
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("status").GetString().Should().Be("queued");
    }

    [PostgresFact]
    public async Task Delete_RemovesAnEndedRunAndItsRecording_ButNotAnActiveOne()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var run = await StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(run);

        var active = await client.DeleteAsync($"/api/runs/{run}");
        active.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await active.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("run-not-ended");

        await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", durationSeconds = 5, outputUri = $"s3://chaox/runs/{run}" });
        (await client.DeleteAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await client.GetAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task DeletingARunWhoseRecordingCantBeDeleted_Is503_AndKeepsTheRun()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var run = await StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(run);
        await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", durationSeconds = 5, outputUri = $"s3://chaox/runs/{run}" });
        storage.FailDeletes = true;

        var refused = await client.DeleteAsync($"/api/runs/{run}");

        refused.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        refused.Headers.RetryAfter.Should().NotBeNull();
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("recording-not-deleted");
        (await client.GetAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.OK, "its record is what lets a retry delete the recording");
        storage.Objects.Should().NotBeEmpty();

        storage.FailDeletes = false;
        (await client.DeleteAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ErasingASimulationWhoseRecordingsCantBeDeleted_KeepsThem_ForTheNextAttempt()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var run = await StartBatchAsync(client, simulation);
        await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", durationSeconds = 5, outputUri = $"s3://chaox/runs/{run}" });
        storage.PutRecording(run);
        await client.DeleteForGoodAsync(simulation);
        storage.FailDeletes = true;
        (await factory.EraseSimulationsAsync()).Should().Be(0);
        storage.Objects.Should().NotBeEmpty();

        storage.FailDeletes = false;
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ARunWhoseClientGoesAway_IsStillSubmitted()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        using var gone = new CancellationTokenSource();
        var created = new TaskCompletionSource<Guid>(TaskCreationOptions.RunContinuationsAsynchronously);
        runner.AfterRunCreated = async id =>
        {
            // The client gives up while the cloudrunner is taking the run.
            await gone.CancelAsync();
            await Task.Delay(200);
            created.TrySetResult(id);
        };

        var post = () => client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" }, gone.Token);
        await post.Should().ThrowAsync<OperationCanceledException>();

        var run = await created.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Run? saved = null;
        for (var i = 0; i < 50 && saved?.SubmittedAtUtc is null; i++)
        {
            await Task.Delay(100);
            using var scope = factory.Services.CreateScope();
            saved = await scope.ServiceProvider.GetRequiredService<IRunRepository>().GetByIdAsync(run);
        }
        saved!.Status.Should().Be(RunStatus.Queued);
        saved.SubmittedAtUtc.Should().NotBeNull("the submission went on without the client");
    }

    [PostgresFact]
    public async Task DeletingASimulation_CancelsItsRuns_AndErasingItDeletesThem()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var active = await StartBatchAsync(client, simulation);
        var ended = await StartBatchAsync(client, simulation);
        await Callbacks.PostAsync(client, ended, new { runId = ended, status = "completed", durationSeconds = 5, outputUri = $"s3://chaox/runs/{ended}" });
        storage.PutRecording(ended);

        (await client.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        runner.CancelledRuns.Should().Contain(active);
        (await client.GetAsync($"/api/runs/{active}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/runs/{ended}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        storage.Objects.Should().NotBeEmpty("it can be restored with its runs");

        (await client.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task WithServerRunsTurnedOff_ARunInFlight_DoesntBlockErasingItsSimulation()
    {
        await using var factory = new ChaoxApiFactory(new Dictionary<string, string?>
        {
            ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
        }, services =>
        {
            services.RemoveAll<IObjectStorage>();
            services.AddSingleton<IObjectStorage>(new InMemoryObjectStorage());
        });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        Guid runId = Guid.Empty;
        await factory.ExecuteDbContextAsync(async db =>
        {
            var sim = await db.Simulations.FindAsync(simulation);
            var run = new Chaox.Domain.Runs.Run(sim!.WorkspaceId, sim.CreatedByUserId, simulation, null, Chaox.Domain.Runs.RunKind.Batch,
                Chaox.Domain.Runs.RunOrigin.Web, new string('a', 64), "{}", 1, null, null, null, 1000, 1024, 600, null);
            run.MarkSubmitted();
            run.MarkRunning();
            db.Runs.Add(run);
            await db.SaveChangesAsync();
            runId = run.Id;
        });

        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}")).GetProperty("status").GetString().Should().Be("running");
        await client.DeleteForGoodAsync(simulation);
        (await factory.EraseSimulationsAsync()).Should().Be(1);
    }

    [PostgresFact]
    public async Task AFailedRun_IsChargedItsCpuSeconds()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch", cpuMillicores = 500 });
        var run = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        await Callbacks.PostAsync(client, run, new
        {
            runId = run, status = "failed", stepsCompleted = 3, durationSeconds = 41, cpuMillicores = 500, outputUri = $"s3://chaox/runs/{run}",
            error = new { phase = "step", message = "ZeroDivisionError: division by zero", line = 12, step = 3 }
        });

        var ended = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        ended.GetProperty("error").GetProperty("line").GetInt32().Should().Be(12);
        factory.Meter.Charged("cloud_cpu_seconds").Should().Equal([21], "half a core for 41 seconds, rounded up");
    }

    /// <summary>The count and the insert hold the workspace's lock, so runs started at once can't pass the limit.</summary>
    [PostgresFact]
    public async Task ConcurrentCloudRuns_LimitsActiveServerRuns_EvenWhenStartedAtOnce()
    {
        await using var factory = Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 1);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var responses = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ =>
            factory.CreateClient().PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })));

        responses.Count(r => r.StatusCode == HttpStatusCode.Accepted).Should().Be(1);
        var refused = responses.Where(r => r.StatusCode == HttpStatusCode.PaymentRequired).ToList();
        refused.Should().HaveCount(5);
        var problem = await refused[0].Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("limit-reached");
        problem.GetProperty("limit").GetString().Should().Be("concurrent_cloud_runs");
        (await factory.Database.ScalarAsync("SELECT count(*) FROM \"Runs\"")).Should().Be(1);

        var first = (await responses.Single(r => r.StatusCode == HttpStatusCode.Accepted).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("id").GetGuid();
        await client.PostAsync($"/api/runs/{first}/cancel", null);
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
    }

    [PostgresFact]
    public async Task RunRetentionDays_SetsTheExpiry()
    {
        await using var factory = Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("run_retention_days", 30);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var run = await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).Content.ReadFromJsonAsync<JsonElement>();

        run.GetProperty("expiresAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow.AddDays(30), TimeSpan.FromMinutes(1));
    }

    [PostgresFact]
    public async Task AHugeRunRetention_KeepsRuns()
    {
        await using var factory = Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("run_retention_days", 2147483647);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });

        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("expiresAtUtc").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [PostgresFact]
    public async Task ABatchRunWithoutATimeLimit_GetsTheDefault_CutToMaxRunMinutes()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner);
        factory.Plan = TestClaims.Limited("max_run_minutes", 5);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });

        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("resources").GetProperty("timeLimitSeconds").GetInt32().Should().Be(300);
        runner.Submitted.Values.Single().TimeLimitSeconds.Should().Be(300);
        // Asked for explicitly, a longer one is still refused.
        var tooLong = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch", timeLimitSeconds = 301 });
        tooLong.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
    }

    [PostgresFact]
    public async Task DraftRuns_RemainWorkspaceOnly_EvenAfterPublishingTheirVersion()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>(ServerRuns),
            services =>
            {
                Replace(services, runner, storage);
            });
        var alice = factory.SignedIn("user|alice");
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        var simulation = await alice.CreateSimulationIdAsync(source: "import chaox as cx\n\ndef setup(sim):\n    pass\n", isPublic: true);
        var source = (await alice.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("currentSourceCode").GetString()!;

        var ofSaved = await StartAsync(new { kind = "batch" });
        var ofSameText = await StartAsync(new { kind = "batch", source });
        var ofDraft = await StartAsync(new { kind = "batch", source = source + "\n# a draft\n" });
        foreach (var run in new[] { ofSaved, ofSameText, ofDraft })
        {
            await Callbacks.PostAsync(alice, run, new { runId = run, status = "completed", durationSeconds = 1, outputUri = $"s3://chaox/runs/{run}" });
            storage.PutRecording(run);
        }

        (await alice.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        foreach (var reader in new[] { anonymous, bob })
        {
            (await reader.GetAsync($"/api/runs/{ofSaved}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetAsync($"/api/runs/{ofSameText}")).StatusCode.Should().Be(HttpStatusCode.NotFound, "it ran against mutable draft files");
            (await reader.GetAsync($"/api/runs/{ofDraft}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetAsync($"/api/runs/{ofDraft}/files/sim.py")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetItemsAsync($"/api/simulations/{simulation}/runs")).EnumerateArray()
                .Select(r => r.GetProperty("id").GetGuid()).Should().BeEmpty();
        }
        (await alice.GetAsync($"/api/runs/{ofDraft}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await alice.GetAsync($"/api/runs/{ofDraft}/files/sim.py")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await alice.GetItemsAsync($"/api/simulations/{simulation}/runs")).GetArrayLength().Should().Be(3);

        async Task<Guid> StartAsync(object body)
        {
            var response = await alice.PostAsJsonAsync($"/api/simulations/{simulation}/runs", body);
            response.StatusCode.Should().Be(HttpStatusCode.Accepted);
            return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        }
    }

    [PostgresFact]
    public async Task OnlyServerRunsOfAnExplicitPublicRelease_ArePublicUntilVisibilityChanges()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>(ServerRuns),
            services =>
            {
                Replace(services, runner, storage);
            });
        var alice = factory.SignedIn("user|alice");
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        var open = await alice.CreateSimulationIdAsync(isPublic: true);
        var closed = await alice.CreateSimulationIdAsync(isPublic: false);
        foreach (var id in new[] { open, closed })
            (await alice.PostAsync($"/api/simulations/{id}/versions", null)).EnsureSuccessStatusCode();
        async Task<Guid> ReleaseRun(Guid id)
        {
            var response = await alice.PostAsJsonAsync($"/api/simulations/{id}/runs", new { kind = "batch", version = 1 });
            response.EnsureSuccessStatusCode();
            var json = await response.Content.ReadFromJsonAsync<JsonElement>();
            json.GetProperty("publicationVerified").GetBoolean().Should().Be(id == open);
            return json.GetProperty("id").GetGuid();
        }
        var openRun = await ReleaseRun(open);
        var closedRun = await ReleaseRun(closed);
        foreach (var run in new[] { openRun, closedRun })
        {
            await Callbacks.PostAsync(alice, run, new { runId = run, status = "completed", durationSeconds = 1, outputUri = $"s3://chaox/runs/{run}" });
            storage.PutRecording(run);
        }

        foreach (var reader in new[] { anonymous, bob })
        {
            (await reader.GetAsync($"/api/runs/{openRun}")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await reader.GetItemsAsync($"/api/simulations/{open}/runs")).EnumerateArray()
                .Select(r => r.GetProperty("id").GetGuid()).Should().Equal(openRun);
            (await reader.GetAsync($"/api/runs/{openRun}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await reader.GetAsync($"/api/runs/{closedRun}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetAsync($"/api/simulations/{closed}/runs")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetAsync($"/api/runs/{closedRun}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }

        // Reading isn't changing: only members who can edit cancel, delete and start runs.
        (await anonymous.PostAsync($"/api/runs/{openRun}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await bob.PostAsync($"/api/runs/{openRun}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.DeleteAsync($"/api/runs/{openRun}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.PostAsJsonAsync($"/api/simulations/{open}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.PostAsJsonAsync($"/api/simulations/{open}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await alice.GetAsync($"/api/runs/{closedRun}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.OK);

        (await alice.PutAsJsonAsync($"/api/simulations/{open}/visibility", new { isPublic = false })).EnsureSuccessStatusCode();
        (await alice.PutAsJsonAsync($"/api/simulations/{closed}/visibility", new { isPublic = true })).EnsureSuccessStatusCode();
        foreach (var id in new[] { openRun, closedRun })
        {
            (await anonymous.GetAsync($"/api/runs/{id}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await bob.GetAsync($"/api/runs/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
    }

    [PostgresFact]
    public async Task AViewer_ReadsRuns_ButCantStartOrCancelThem()
    {
        var runner = new FakeCloudRunner();
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>(ServerRuns),
            services =>
            {
                Replace(services, runner, new InMemoryObjectStorage());
            });
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var simulation = (await (await alice.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Private", isPublic = false }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var run = await StartBatchAsync(alice, simulation);

        (await vera.GetAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await vera.PostAsync($"/api/runs/{run}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await vera.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await vera.PostAsJsonAsync($"/api/simulations/{simulation}/check", new { })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    internal static async Task<Guid> StartBatchAsync(HttpClient client, Guid simulation)
    {
        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });
        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    internal static ChaoxApiFactory Factory(
        FakeCloudRunner runner, Dictionary<string, string?>? settings = null, InMemoryObjectStorage? storage = null)
    {
        var all = new Dictionary<string, string?>(ServerRuns);
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return new ChaoxApiFactory(all, services => Replace(services, runner, storage ?? new InMemoryObjectStorage()));
    }

    internal static void Replace(IServiceCollection services, FakeCloudRunner runner, InMemoryObjectStorage storage)
    {
        services.RemoveAll<ICloudRunnerService>();
        services.AddSingleton<ICloudRunnerService>(runner);
        services.RemoveAll<IObjectStorage>();
        services.AddSingleton<IObjectStorage>(storage);
    }
}
