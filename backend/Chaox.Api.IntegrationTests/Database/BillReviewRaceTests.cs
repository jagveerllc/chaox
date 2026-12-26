using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Runs;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Sweeps;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// BILL review (wave 6) reproductions on PostgreSQL. Each test asserts the CORRECT behaviour, so it fails while the
/// finding stands (REVIEW.md on branch review-bill).
/// </summary>
public class BillReviewRaceTests : IAsyncLifetime
{
    private TemporaryDatabase _database = null!;

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        return Task.CompletedTask;
    }

    public async Task DisposeAsync() => await _database.DisposeAsync();

    private ChaoxApiFactory Factory(FakeCloudRunner runner, IObjectStorage storage, IUsageMeter meter, Dictionary<string, string?>? settings = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://127.0.0.1:1",
            ["ConnectionStrings:Database"] = _database.ConnectionString
        };
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return new ChaoxApiFactory(all, services =>
        {
            services.RemoveAll<Chaox.Application.Runs.Services.ICloudRunnerService>();
            services.AddSingleton<Chaox.Application.Runs.Services.ICloudRunnerService>(runner);
            services.RemoveAll<IObjectStorage>();
            services.AddSingleton(storage);
            services.RemoveAll<IUsageMeter>();
            services.AddSingleton(meter);
        });
    }

    /// <summary>
    /// F1: a run that was being created while its simulation was deleted starts, because the delete couldn't see it. The
    /// status poller stops it and gives its usage back.
    /// </summary>
    [PostgresFact]
    public async Task F1_ARunCreatedDuringASimulationDelete_IsStoppedAndSettled()
    {
        var runner = new FakeCloudRunner();
        var meter = new FakeUsageMeter();
        await using var factory = Factory(runner, new HookedStorage(), meter);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        meter.BeforeReserve = async (_, _) =>
            (await client.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).EnsureSuccessStatusCode();

        meter.BeforeReserve = null;
        var late = runner.Submitted.Keys.Should().ContainSingle().Subject;
        await _database.ExecuteAsync("UPDATE \"Runs\" SET \"CreatedAtUtc\" = \"CreatedAtUtc\" - interval '1 minute'");
        await ActivatorUtilities.CreateInstance<Chaox.Infrastructure.Runs.RunStatusPollingService>(factory.Services)
            .PollOnceAsync(CancellationToken.None);

        runner.CancelledRuns.Should().Contain(late);
        meter.Settled($"cloud-run:{late}").Should().BeTrue();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" }))
            .StatusCode.Should().Be(HttpStatusCode.NotFound, "no more runs of a deleted simulation");
    }

    /// <summary>
    /// F1: a run that appears while its simulation is being erased keeps the simulation and its files. The next attempt
    /// stops and settles it, then erases everything.
    /// </summary>
    [PostgresFact]
    public async Task F1_ARunThatAppearsWhileItsSimulationIsErased_KeepsIt_UntilTheNextAttempt()
    {
        var runner = new FakeCloudRunner();
        var storage = new HookedStorage();
        await using var factory = Factory(runner, storage, new FakeUsageMeter());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await client.PutAsync($"/api/simulations/{simulation}/data/a.csv", new ByteArrayContent("x,y\n1,2\n"u8.ToArray())))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        (await Gallery.GalleryApiTests.PutThumbnailAsync(client, simulation, TestPng.Create(64, 40))).StatusCode.Should().Be(HttpStatusCode.OK);
        var first = await RunsApiTests.StartBatchAsync(client, simulation);
        var (workspace, user) = await OwnerAsync(simulation);
        await client.DeleteForGoodAsync(simulation);

        Guid? late = null;
        storage.BeforeDeletePrefix = async prefix =>
        {
            if (late is null && prefix.Contains($"runs/{first}/", StringComparison.Ordinal))
                late = await AddRunAsync(factory, workspace, user, simulation);
        };
        (await factory.EraseSimulationsAsync()).Should().Be(0);

        late.Should().NotBeNull();
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Simulations\" WHERE \"Id\" = '{simulation}'")).Should().Be(1);
        storage.Inner.Objects.Keys.Should().Contain(k => k.Contains($"simulations/{simulation}/data/"));
        storage.Inner.Objects.Keys.Should().Contain(k => k.Contains($"simulations/{simulation}/thumbnail/"));

        (await factory.EraseSimulationsAsync()).Should().Be(1);
        runner.CancelledRuns.Should().Contain(late!.Value);
        (await _database.ScalarAsync("SELECT (SELECT count(*) FROM \"Runs\") + (SELECT count(*) FROM \"Simulations\")")).Should().Be(0);
        storage.Inner.Objects.Should().BeEmpty();
    }

    private async Task<(Guid Workspace, Guid User)> OwnerAsync(Guid simulation) => (
        Guid.Parse((await _database.TextAsync($"SELECT \"WorkspaceId\" FROM \"Simulations\" WHERE \"Id\" = '{simulation}'"))!),
        Guid.Parse((await _database.TextAsync($"SELECT \"CreatedByUserId\" FROM \"Simulations\" WHERE \"Id\" = '{simulation}'"))!));

    private static async Task<Guid> AddRunAsync(ChaoxApiFactory factory, Guid workspace, Guid user, Guid simulation)
    {
        await using var scope = factory.Services.CreateAsyncScope();
        var runs = scope.ServiceProvider.GetRequiredService<Chaox.Domain.Runs.IRunRepository>();
        var run = new Chaox.Domain.Runs.Run(workspace, user, simulation, null, Chaox.Domain.Runs.RunKind.Batch,
            Chaox.Domain.Runs.RunOrigin.Web, new string('0', 64), "{}", 1, null, null, null, 1000, 512, 60, null);
        await runs.AddAsync(run);
        await runs.SaveChangesAsync();
        return run.Id;
    }

    /// <summary>F1, after the fix: once a simulation is gone, no run can be added to it (it would never be listed or deleted).</summary>
    [PostgresFact]
    public async Task F1_NoRunCanBeAddedToAnErasedSimulation()
    {
        await using var factory = Factory(new FakeCloudRunner(), new HookedStorage(), new FakeUsageMeter());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var (workspace, user) = await OwnerAsync(simulation);
        await client.DeleteForGoodAsync(simulation);
        (await factory.EraseSimulationsAsync()).Should().Be(1);

        var add = () => AddRunAsync(factory, workspace, user, simulation);

        await add.Should().ThrowAsync<Chaox.Domain.ForeignKeyConstraintException>();
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Runs\" WHERE \"SimulationId\" = '{simulation}'")).Should().Be(0);
    }

    /// <summary>
    /// The sibling of the "sweep restarts a deleted run's index" find: a child run that ended and was settled, then
    /// deleted before the scheduler recorded it, must not be started again.
    /// </summary>
    [PostgresFact]
    public async Task F3_ASweepChildDeletedBeforeItIsRecorded_IsNotStartedAgain()
    {
        var runner = new FakeCloudRunner();
        var storage = new HookedStorage();
        var meter = new FakeUsageMeter();
        await using var factory = Factory(runner, storage, meter, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "1" });
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();

        var created = await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 1, 2 } } });
        created.StatusCode.Should().Be(HttpStatusCode.Created, await created.Content.ReadAsStringAsync());
        var sweep = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        await SweepTestSupport.PassAsync(factory); // starts index 0
        var children = await client.GetItemsAsync($"/api/workspaces/{slug}/runs?scratch=true&sweep={sweep}");
        children.GetArrayLength().Should().Be(1);
        var child = children[0].GetProperty("id").GetGuid();

        // It ends (settled in the callback) and the person deletes it before the next pass records it.
        (await Callbacks.PostAsync(client, child, new
        {
            runId = child, status = "failed", stepsCompleted = 0, durationSeconds = 1, cpuMillicores = 1000,
            error = new { phase = "step", message = "boom" }
        })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.DeleteAsync($"/api/runs/{child}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        await SweepTestSupport.PassAsync(factory);

        (await _database.ScalarAsync($"SELECT count(*) FROM \"Runs\" WHERE \"SweepId\" = '{sweep}' AND \"SweepIndex\" = 0"))
            .Should().Be(0, "index 0 already ran (and was charged); the scheduler must not start it again");
        meter.Reserved.Count(r => r.Meter == UsageMeters.CloudCpuSeconds).Should().Be(2,
            "two runs in all: index 0 once, then index 1");
    }

    [PostgresTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AChildReservedDuringSweepDeletionOrCancellation_NeverDispatches(bool delete)
    {
        var runner = new FakeCloudRunner();
        var meter = new FakeUsageMeter();
        await using var factory = Factory(runner, new HookedStorage(), meter);
        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 2);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var created = await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 1, 2 } } });
        created.EnsureSuccessStatusCode();
        var sweep = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        // Another API instance ends the parent after the scheduler asked to reserve, before it can save the child.
        HttpStatusCode? outcome = null;
        meter.BeforeReserve = async (_, _) =>
        {
            var response = delete
                ? await client.DeleteAsync($"/api/sweeps/{sweep}")
                : await client.PostAsync($"/api/sweeps/{sweep}/cancel", null);
            outcome = response.StatusCode;
        };
        await SweepTestSupport.PassAsync(factory);
        await SweepTestSupport.PassAsync(factory);

        outcome.Should().Be(delete ? HttpStatusCode.NoContent : HttpStatusCode.OK);
        meter.Reserved.Should().ContainSingle();
        meter.Released.Should().ContainSingle().Which.Operation.Should().Be(meter.Reserved.Single().Operation);
        runner.Submissions.Should().Be(0);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Runs\" WHERE \"SweepId\" = '{sweep}'")).Should().Be(0);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Sweeps\" WHERE \"Id\" = '{sweep}' AND \"NextIndex\" = 0"))
            .Should().Be(1);
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(delete ? 1 : 0);
    }

    [PostgresFact]
    public async Task ASweepIndexIsDurableBeforeDispatch_EvenIfTheSchedulerStopsDuringSubmission()
    {
        var runner = new FakeCloudRunner();
        var meter = new FakeUsageMeter();
        await using var factory = Factory(runner, new HookedStorage(), meter);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var created = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } });
        created.EnsureSuccessStatusCode();
        var sweep = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var admitted = new List<long>();
        runner.BeforeRunCreated = async id =>
        {
            // A callback, user deletion or host restart can happen before the submit call returns.
            admitted.Add(await _database.ScalarAsync(
                $"SELECT s.\"NextIndex\" FROM \"Sweeps\" s JOIN \"Runs\" r ON r.\"SweepId\" = s.\"Id\" WHERE s.\"Id\" = '{sweep}' AND r.\"Id\" = '{id}'"));
        };
        await SweepTestSupport.PassAsync(factory);
        admitted.Should().Equal(1L, 2L);
    }

    [PostgresFact]
    public async Task AnOvertakenSchedulerCannotSpendOrReleaseTheSuccessorsLease()
    {
        var runner = new FakeCloudRunner();
        var meter = new FakeUsageMeter();
        await using var factory = Factory(runner, new HookedStorage(), meter);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var created = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } });
        created.EnsureSuccessStatusCode();
        var sweep = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        // Model a successor acquiring the lease while dispatch was waiting for the cloudrunner.
        runner.BeforeRunCreated = _ => _database.ExecuteAsync(
            $"UPDATE \"Sweeps\" SET \"LeaseUntilUtc\" = NOW() + interval '5 minutes' WHERE \"Id\" = '{sweep}'");
        await SweepTestSupport.PassAsync(factory);
        await SweepTestSupport.PassAsync(factory);

        meter.Reserved.Should().ContainSingle();
        runner.Submissions.Should().Be(1);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Sweeps\" WHERE \"Id\" = '{sweep}' AND \"LeaseUntilUtc\" > NOW()"))
            .Should().Be(1);
    }

    [PostgresFact]
    public async Task AFullBatchOfFailedSweepDeletes_DoesNotStarveTheRest_AndIsRetried()
    {
        var storage = new HookedStorage();
        await using var factory = Factory(new FakeCloudRunner(), storage, new FakeUsageMeter());
        var sweeper = factory.Services.GetRequiredService<SweepRetentionSweeper>();
        var expired = DateTime.UtcNow.AddDays(-1);
        var entries = Enumerable.Range(0, SweepRetentionSweeper.BatchSize + 1).Select(_ =>
        {
            var sweep = new Sweep(Guid.NewGuid(), Guid.NewGuid(), null, null, RunOrigin.Web, RunKind.Quick,
                "x = 1", RunCode.Sha256("x = 1"), "{}", 1, expired, []);
            sweep.End(SweepStatus.Canceled);
            return sweep;
        }).ToList();
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            context.Sweeps.AddRange(entries);
            await context.SaveChangesAsync();
        }

        await CheckBlockedBatchAsync(storage, SweepRetentionSweeper.BatchSize, sweeper.SweepAsync);
    }

    [PostgresFact]
    public async Task AFullBatchOfFailedRunDeletes_DoesNotStarveTheRest_AndIsRetried()
    {
        var storage = new HookedStorage();
        await using var factory = Factory(new FakeCloudRunner(), storage, new FakeUsageMeter());
        using var sweeper = ActivatorUtilities.CreateInstance<RunRetentionSweeper>(factory.Services);
        var expired = DateTime.UtcNow.AddDays(-1);
        var entries = Enumerable.Range(0, RunRetentionSweeper.BatchSize + 1).Select(_ =>
        {
            var run = new Run(Guid.NewGuid(), Guid.NewGuid(), null, null, RunKind.Quick, RunOrigin.Web,
                RunCode.Sha256("x = 1"), "{}", 42, null, null, null, 1000, 2048, 600, expired);
            run.MarkCanceled();
            run.MarkUsageSettled();
            return run;
        }).ToList();
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            context.Runs.AddRange(entries);
            await context.SaveChangesAsync();
        }

        await CheckBlockedBatchAsync(storage, RunRetentionSweeper.BatchSize, sweeper.SweepAsync);
    }

    private static async Task CheckBlockedBatchAsync(
        HookedStorage storage, int batchSize, Func<CancellationToken, Task<int>> sweepAsync)
    {
        // Even identical expiry timestamps must have a stable page boundary.
        var blocked = new HashSet<string>();
        storage.BeforeDeletePrefix = prefix =>
        {
            if (blocked.Count < batchSize)
                blocked.Add(prefix);
            if (blocked.Contains(prefix))
                throw new IOException("Earlier storage objects unavailable");
            return Task.CompletedTask;
        };
        (await sweepAsync(CancellationToken.None)).Should().Be(0);
        blocked.Should().HaveCount(batchSize);
        (await sweepAsync(CancellationToken.None)).Should().Be(1);

        storage.BeforeDeletePrefix = null;
        (await sweepAsync(CancellationToken.None)).Should().Be(batchSize);
        (await sweepAsync(CancellationToken.None)).Should().Be(0);
    }

    /// <summary><see cref="InMemoryObjectStorage"/> with a hook before each prefix delete.</summary>
    private sealed class HookedStorage : IObjectStorage
    {
        public InMemoryObjectStorage Inner { get; } = new();
        public Func<string, Task>? BeforeDeletePrefix { get; set; }

        public StorageProvider Provider => Inner.Provider;
        public Task UploadAsync(string uri, Stream content, string? contentType = null, CancellationToken cancellationToken = default) =>
            Inner.UploadAsync(uri, content, contentType, cancellationToken);
        public Task<byte[]?> DownloadAsync(string uri, CancellationToken cancellationToken = default) => Inner.DownloadAsync(uri, cancellationToken);
        public Task<string?> DownloadStringAsync(string uri, CancellationToken cancellationToken = default) => Inner.DownloadStringAsync(uri, cancellationToken);
        public Task<StoredObjectInfo?> GetInfoAsync(string uri, CancellationToken cancellationToken = default) => Inner.GetInfoAsync(uri, cancellationToken);
        public Task<bool> DownloadToAsync(string uri, Stream destination, CancellationToken cancellationToken = default) =>
            Inner.DownloadToAsync(uri, destination, cancellationToken);
        public Task<byte[]?> DownloadHeadAsync(string uri, int maxBytes, CancellationToken cancellationToken = default) =>
            Inner.DownloadHeadAsync(uri, maxBytes, cancellationToken);
        public Task DeleteAsync(string uri, CancellationToken cancellationToken = default) => Inner.DeleteAsync(uri, cancellationToken);
        public Task<bool> CopyAsync(string sourceUri, string destinationUri, CancellationToken cancellationToken = default) =>
            Inner.CopyAsync(sourceUri, destinationUri, cancellationToken);

        public Task<long> SizeOfPrefixAsync(string prefixUri, CancellationToken cancellationToken = default) =>
            Inner.SizeOfPrefixAsync(prefixUri, cancellationToken);

        public async Task<int> DeletePrefixAsync(string prefixUri, CancellationToken cancellationToken = default)
        {
            if (BeforeDeletePrefix is { } hook)
                await hook(prefixUri);
            return await Inner.DeletePrefixAsync(prefixUri, cancellationToken);
        }
    }
}
