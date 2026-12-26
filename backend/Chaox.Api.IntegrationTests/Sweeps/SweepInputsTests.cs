using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Sweeps;
using FluentAssertions;
using FluentValidation;
using MediatR;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Sweeps;

public sealed class SweepInputsTests
{
    private static readonly byte[] Original = "cost\n123\n"u8.ToArray();
    private static readonly byte[] Changed = "cost\n999\n"u8.ToArray();

    private static async Task<Guid> StartAsync(HttpClient client, Guid simulation, string? source = null, int? version = null)
    {
        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { source, version, axes = new { n = new[] { 1, 2 } }, seeds = 2 });
        response.StatusCode.Should().Be(HttpStatusCode.Created, await response.Content.ReadAsStringAsync());
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("inputsPinned").GetBoolean().Should().BeTrue();
        return body.GetProperty("id").GetGuid();
    }

    private static async Task PutAsync(HttpClient client, Guid simulation, byte[] content) =>
        (await DataFilesApiTests.PutAsync(client, simulation, "cost.csv", content)).EnsureSuccessStatusCode();

    [PostgresTheory]
    [InlineData(1_000_000_000_000d, 1_000_000_000_001d, 2, 1, 2)]
    [InlineData(1, 3, 10, 10, 3)]
    [InlineData(1, 2, 2, null, 2)]
    public async Task EditorApproval_MustMatchTheResolvedIntegerGrid_BeforeSaving(
        double low, double high, int count, int? previewPoints, int resolvedPoints)
    {
        var runner = new FakeCloudRunner
        {
            CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"n","kind":"integer","default":5}]""")
        };
        await using var factory = RunsApiTests.Factory(runner);
        var simulation = await factory.CreateClient().CreateSimulationIdAsync(McpTools.Source);
        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        var owner = db.Simulations.Single(s => s.Id == simulation).CreatedByUserId;
        var sender = scope.ServiceProvider.GetRequiredService<ISender>();
        var spec = JsonSerializer.SerializeToNode(new
        {
            axes = new { n = new { from = low, to = high, count } }, seeds = 2
        })!.AsObject();
        if (previewPoints is { } points)
            SweepSpec.Parse(spec, null, null, null).Total.Should().Be(points * 2);

        var command = new CreateSweepCommand(owner, simulation, spec, RunOrigin.Ai, ExpectedRuns: previewPoints * 2);
        var submit = async () => await sender.Send(command);
        var failure = await submit.Should().ThrowAsync<ValidationException>();
        failure.Which.Errors.Should().ContainSingle(error => error.PropertyName == "axes");
        db.Sweeps.Any(s => s.SimulationId == simulation).Should().BeFalse();
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(0);

        var approved = await sender.Send(command with { ExpectedRuns = resolvedPoints * 2 });
        approved.Total.Should().Be(resolvedPoints * 2);
    }

    [PostgresTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task EveryChildAndExport_UseTheSubmittedFiles_AfterReplacingADraft(bool saved)
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "1" }, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);
        await PutAsync(client, simulation, Original);
        var source = saved ? McpTools.Source : McpTools.Source + "\n# unsaved\n";
        var sweep = await StartAsync(client, simulation, saved ? null : source);
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(1);

        await PutAsync(client, simulation, Changed);
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/cost.csv")).EnsureSuccessStatusCode();
        var result = await SweepTestSupport.DriveAsync(factory, client, sweep);
        result.GetProperty("status").GetString().Should().Be("completed");
        runner.Submissions.Should().Be(4);
        var key = $"simulations/{simulation}/data/{RunCode.Sha256(Original)}";
        foreach (var submitted in runner.Submitted.Values)
        {
            submitted.Source.Should().Be(source);
            submitted.Data.Should().ContainSingle();
            submitted.Data!.Single().Key.Should().Be(key);
        }

        var export = await client.GetAsync($"/api/sweeps/{sweep}/inputs.zip");
        export.StatusCode.Should().Be(HttpStatusCode.OK);
        export.Headers.CacheControl!.NoStore.Should().BeTrue();
        export.Content.Headers.ContentDisposition!.DispositionType.Should().Be("attachment");
        using var archive = new ZipArchive(await export.Content.ReadAsStreamAsync());
        string Text(string name)
        {
            using var reader = new StreamReader(archive.GetEntry(name)!.Open());
            return reader.ReadToEnd();
        }
        Text("sim.py").Should().Be(source);
        Text("data/cost.csv").Should().Be(Encoding.UTF8.GetString(Original));
        var manifest = JsonSerializer.Deserialize<JsonElement>(Text("manifest.json"));
        manifest.GetProperty("files")[0].GetProperty("sha256").GetString().Should().Be(RunCode.Sha256(Original));
        manifest.GetProperty("specSha256").GetString().Should().Be(RunCode.Sha256(Text("spec.json")));
        Text("spec.json").Should().Be(result.GetProperty("spec").GetRawText());

        (await client.DeleteAsync($"/api/sweeps/{sweep}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        await SweepTestSupport.EraseAsync(factory);
        storage.Objects.Keys.Should().NotContain($"s3://chaox/{key}");
        storage.Objects.Keys.Should().Contain($"s3://chaox/simulations/{simulation}/data/{RunCode.Sha256(Changed)}",
            "the published version still uses the replacement");
    }

    [PostgresFact]
    public async Task AnExportWithDataFiles_CountsAsADownload()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("monthly_delivery_mb", 0);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var alone = await StartAsync(client, simulation);
        await PutAsync(client, simulation, Original);
        var withFiles = await StartAsync(client, simulation);

        (await client.GetAsync($"/api/sweeps/{alone}/inputs.zip")).StatusCode.Should().Be(HttpStatusCode.OK, "code doesn't count");
        var refused = await client.GetAsync($"/api/sweeps/{withFiles}/inputs.zip");
        refused.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("download-limit");
    }

    [PostgresFact]
    public async Task AnEmptyManifest_RemainsEmpty_AfterAnUpload()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var sweep = await StartAsync(client, simulation);
        await PutAsync(client, simulation, Changed);
        await SweepTestSupport.DriveAsync(factory, client, sweep);
        runner.Submissions.Should().Be(4);
        foreach (var submission in runner.Submitted.Values)
            submission.Data.Should().BeNullOrEmpty();
    }

    [PostgresFact]
    public async Task AnUnsavedOverride_UsesTheExplicitVersionsFiles_NotTheCurrentVersions()
    {
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        await PutAsync(client, simulation, Original);
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        await PutAsync(client, simulation, Changed);
        await StartAsync(client, simulation, McpTools.Source + "\n# unsaved", version: 1);
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().BePositive();
        foreach (var submission in runner.Submitted.Values)
            submission.Data!.Single().Sha256.Should().Be(RunCode.Sha256(Original));
    }

    [PostgresFact]
    public async Task AFileChangeDuringValidation_RefusesSubmission()
    {
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        await PutAsync(client, simulation, Original);
        runner.DuringCheck = _ => PutAsync(client, simulation, Changed);
        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { source = McpTools.Source + "\n# check this", axes = new { n = new[] { 1 } } });
        response.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await response.Content.ReadAsStringAsync()).Should().Contain("sweep-inputs-changed");
        (await client.GetItemsAsync($"/api/simulations/{simulation}/sweeps")).GetArrayLength().Should().Be(0);
        runner.Submissions.Should().Be(0);
    }

    [PostgresTheory]
    [InlineData("add")]
    [InlineData("replace")]
    [InlineData("remove")]
    public async Task AChangedDataFileInvalidatesTheCheckedSchemaBeforeASweep(string change)
    {
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);
        var url = $"/api/simulations/{simulation}";
        if (change != "add")
            await PutAsync(client, simulation, Original);
        (await client.PostAsJsonAsync($"{url}/check", new { })).EnsureSuccessStatusCode();
        if (change != "add")
        {
            await PutAsync(client, simulation, Original);
            (await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("currentParamsSchema").GetArrayLength().Should().Be(1);
        }

        if (change == "remove")
            (await client.DeleteAsync($"{url}/data/cost.csv")).EnsureSuccessStatusCode();
        else
            await PutAsync(client, simulation, Changed);

        // Source can derive parameter names or bounds from the files it reads during load.
        runner.CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"k","kind":"integer","default":3}]""");
        var response = await client.PostAsJsonAsync($"{url}/sweeps", new { axes = new { n = new[] { 1, 2 } } });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        runner.Checks.Should().HaveCount(2);
        (await client.GetItemsAsync($"{url}/sweeps")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task ExportRefusesMissingOrCorruptBytes_AndNeverSubstitutesTheDraft()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        await PutAsync(client, simulation, Original);
        var sweep = await StartAsync(client, simulation);
        await PutAsync(client, simulation, Changed);
        var uri = $"s3://chaox/simulations/{simulation}/data/{RunCode.Sha256(Original)}";
        var url = $"/api/sweeps/{sweep}/inputs.zip";
        storage.Objects[uri] = (Changed, null); // same size
        (await client.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        storage.Objects.TryRemove(uri, out _);
        (await client.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
    }

    [PostgresFact]
    public async Task OnlyWorkspaceEditors_CanDownloadInputs()
    {
        await using var factory = ApiKeyTests.OidcFactory(new FakeCloudRunner(), storage: new InMemoryObjectStorage());
        var owner = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var viewer = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var outsider = factory.SignedIn("user|bob");
        const string team = "lab";
        var created = await owner.PostAsJsonAsync($"/api/workspaces/{team}/simulations", new { name = "Model" });
        var simulation = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var sweep = await StartAsync(owner, simulation);
        var url = $"/api/sweeps/{sweep}/inputs.zip";
        (await factory.Anonymous().GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await outsider.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await viewer.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var token = factory.CreateClient();
        token.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue(
            "Bearer", await ApiKeyTests.MakeKeyAsync(owner, "read", "run"));
        (await token.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await owner.GetAsync(url)).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task ASharedObjectStaysUntilTheLastSweepIsDeleted_AndTheReferencesCascade()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        await PutAsync(client, simulation, Original);
        var one = await StartAsync(client, simulation);
        var two = await StartAsync(client, simulation);
        await PutAsync(client, simulation, Changed);
        var uri = $"s3://chaox/simulations/{simulation}/data/{RunCode.Sha256(Original)}";
        (await factory.Database.ScalarAsync("SELECT count(*) FROM \"SweepDataFiles\"")).Should().Be(2);
        (await client.DeleteAsync($"/api/sweeps/{one}")).EnsureSuccessStatusCode();
        await SweepTestSupport.EraseAsync(factory);
        storage.Objects.Keys.Should().Contain(uri);
        (await client.GetAsync($"/api/sweeps/{two}/inputs.zip")).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/sweeps/{two}")).EnsureSuccessStatusCode();
        await SweepTestSupport.EraseAsync(factory);
        storage.Objects.Keys.Should().NotContain(uri);
        (await factory.Database.ScalarAsync("SELECT count(*) FROM \"SweepDataFiles\"")).Should().Be(0);
    }

    [PostgresFact]
    public async Task AFailedInputDeletion_RetriesThroughRetentionAfterARestart()
    {
        await using var db = TemporaryDatabase.Create();
        var storage = new InMemoryObjectStorage();
        ChaoxApiFactory Factory() => RunsApiTests.Factory(new FakeCloudRunner(),
            new() { ["ConnectionStrings:Database"] = db.ConnectionString }, storage);
        var key = string.Empty;
        await using (var factory = Factory())
        {
            var client = factory.CreateClient();
            var simulation = await client.CreateSimulationIdAsync();
            await PutAsync(client, simulation, Original);
            var sweep = await StartAsync(client, simulation);
            key = $"s3://chaox/simulations/{simulation}/data/{RunCode.Sha256(Original)}";
            (await client.DeleteAsync($"/api/simulations/{simulation}/data/cost.csv")).EnsureSuccessStatusCode();
            // Storage becomes unavailable only after the results prefix was removed.
            storage.AfterDeletePrefix = prefix =>
            {
                if (prefix.Contains($"/sweeps/{sweep}/", StringComparison.Ordinal))
                    storage.FailDeletes = true;
            };
            (await client.DeleteAsync($"/api/sweeps/{sweep}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
            (await SweepTestSupport.EraseAsync(factory)).Should().Be(0);
            storage.Objects.Keys.Should().Contain(key);
            (await db.ScalarAsync("SELECT count(*) FROM \"SweepDataFiles\"")).Should().Be(1);
        }
        storage.AfterDeletePrefix = null;
        storage.FailDeletes = false;
        await using var restarted = Factory();
        (await SweepTestSupport.EraseAsync(restarted)).Should().Be(1);
        (await SweepTestSupport.EraseAsync(restarted)).Should().Be(0);
        storage.Objects.Keys.Should().NotContain(key);
        (await db.ScalarAsync("SELECT count(*) FROM \"SweepDataFiles\"")).Should().Be(0);
    }

    [PostgresFact]
    public async Task MissingManifestRowsAndDigests_StopBeforeAnyNewReservation()
    {
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner, storage: new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var undigested = await StartAsync(client, simulation);
        await PutAsync(client, simulation, Original);
        var damaged = await StartAsync(client, simulation);
        await factory.Database.ExecuteAsync($"UPDATE \"Sweeps\" SET \"InputsSha256\" = NULL WHERE \"Id\" = '{undigested}'; " +
                              $"DELETE FROM \"SweepDataFiles\" WHERE \"SweepId\" = '{damaged}'");
        await SweepTestSupport.PassAsync(factory);
        foreach (var sweep in new[] { undigested, damaged })
        {
            var body = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweep}");
            body.GetProperty("status").GetString().Should().Be("failed");
            body.GetProperty("inputsPinned").GetBoolean().Should().BeFalse();
            body.GetProperty("error").GetProperty("code").GetString().Should().Be("sweep-inputs-unverified");
            (await client.GetAsync($"/api/sweeps/{sweep}/inputs.zip")).StatusCode.Should().Be(HttpStatusCode.Conflict);
        }
        runner.Submissions.Should().Be(0);
    }
}
