using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Services;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// Server checks (<c>POST /api/simulations/{id}/check</c>, <c>POST /api/workspaces/{slug}/check</c>) and a version's
/// parameter schema and runtime version: what clients send when they save, and what a check of the saved code stores.
/// </summary>
public class CheckAndSchemaApiTests
{
    private const string Schema = """[{"name":"n","kind":"integer","default":5,"min":1,"max":10}]""";

    [PostgresFact]
    public async Task ANewSimulationWithoutSource_StartsFromTheStarter_WithItsSchema()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();

        var id = await client.CreateSimulationIdAsync(source: null);

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentSourceCode").GetString().Should().Contain("def setup(sim)").And.Contain("cx.points(");
        detail.GetProperty("currentParamsSchema").EnumerateArray().Select(p => p.GetProperty("name").GetString())
            .Should().Equal("n", "gravity", "bounce");
        detail.GetProperty("currentRuntimeVersion").ValueKind.Should().Be(JsonValueKind.Null);
        detail.GetProperty("currentVersionId").GetGuid().Should().NotBeEmpty();
    }

    [PostgresFact]
    public async Task SavingSource_StoresTheClientsSchemaAndRuntime_AndANewSourceWithoutOneClearsIt()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var created = await client.CreateSimulationAsync(new
        {
            name = "S", sourceCode = "a = 1", isPublic = false,
            paramsSchema = JsonDocument.Parse(Schema).RootElement, runtimeVersion = "0.3.0"
        });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentParamsSchema")[0].GetProperty("max").GetInt32().Should().Be(10);
        detail.GetProperty("currentRuntimeVersion").GetString().Should().Be("0.3.0");

        (await client.PutAsJsonAsync($"/api/simulations/{id}/current", new { sourceCode = "a = 2" })).StatusCode.Should().Be(HttpStatusCode.NoContent);
        detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentParamsSchema").ValueKind.Should().Be(JsonValueKind.Null, "it described the old source");

        (await client.PutAsJsonAsync($"/api/simulations/{id}/current", new
        {
            sourceCode = "a = 3", paramsSchema = JsonDocument.Parse("[]").RootElement, runtimeVersion = "0.3.1"
        })).StatusCode.Should().Be(HttpStatusCode.NoContent);
        var version = detail.GetProperty("currentVersionId").GetGuid();
        var versionDetail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}/versions/{version}");
        versionDetail.GetProperty("paramsSchema").GetArrayLength().Should().Be(0);
        versionDetail.GetProperty("runtimeVersion").GetString().Should().Be("0.3.1");
        versionDetail.GetProperty("sourceCode").GetString().Should().Be("a = 3");
    }

    [PostgresTheory]
    [InlineData("""{"name":"n"}""", "paramsSchema must be a JSON array")]
    [InlineData("""[{"name":"n","kind":"integer","default":1.5}]""", "whole number")]
    [InlineData("""[{"name":"n","kind":"text","default":"a"}]""", "kind")]
    public async Task AnInvalidSchema_Is400(string schema, string reason)
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync(source: "a = 1");

        var response = await client.PutAsJsonAsync($"/api/simulations/{id}/current", new
        {
            sourceCode = "a = 2", paramsSchema = JsonDocument.Parse(schema).RootElement
        });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").GetProperty("paramsSchema")[0].GetString()
            .Should().Contain(reason);
    }

    [PostgresFact]
    public async Task AnInvalidRuntimeVersion_Is400()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync(source: "a = 1");

        var response = await client.PutAsJsonAsync($"/api/simulations/{id}/current", new { sourceCode = "a = 2", runtimeVersion = "<b>1</b>" });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [PostgresFact]
    public async Task StaleDraftOrFilesRefuseACheckBeforeDispatchEvenWithLocalSource()
    {
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync("original = 1");
        var url = $"/api/simulations/{id}";
        var original = await client.GetFromJsonAsync<JsonElement>(url);
        var revision = original.GetProperty("draftRevision").GetString();
        var bytes = "new"u8.ToArray();
        (await DataFilesApiTests.PutAsync(client, id, "k.csv", bytes)).EnsureSuccessStatusCode();
        var files = new Dictionary<string, string> { ["k.csv"] = DataFilesApiTests.Sha(bytes) };

        async Task ConflictAsync(object body)
        {
            var response = await client.PostAsJsonAsync($"{url}/check", body);
            response.StatusCode.Should().Be(HttpStatusCode.Conflict);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("draft-conflict");
        }

        await ConflictAsync(new { expectedRevision = revision, expectedFiles = new { } });
        await ConflictAsync(new { source = "local = 3", expectedFiles = new Dictionary<string, string>
        {
            ["k.csv"] = DataFilesApiTests.Sha("old"u8.ToArray())
        } });
        var update = await client.PutAsJsonAsync($"{url}/current", new { sourceCode = "saved = 2" });
        update.EnsureSuccessStatusCode();
        await ConflictAsync(new { expectedRevision = revision, expectedFiles = files });
        await ConflictAsync(new { source = "local = 3", expectedRevision = revision });
        runner.Checks.Should().BeEmpty();

        (await client.PostAsJsonAsync($"{url}/check", new { source = "local = 3", expectedFiles = files })).EnsureSuccessStatusCode();
        var fresh = update.Headers.GetValues("X-Chaox-Revision").Single();
        (await client.PostAsJsonAsync($"{url}/check", new { expectedRevision = fresh, expectedFiles = files })).EnsureSuccessStatusCode();
        runner.Checks.Select(c => c.Source).Should().Equal("local = 3", "saved = 2");
        runner.Checks.Should().OnlyContain(c => c.Data!.Single().Sha256 == files["k.csv"]);
    }

    [PostgresFact]
    public async Task CheckingTheSavedSource_StoresTheServersSchemaAndRuntime()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"k","kind":"number","default":2.5}]""", "0.3.2") };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var created = await client.CreateSimulationAsync(new
        {
            name = "S", sourceCode = "k = 1", isPublic = false, paramsSchema = JsonDocument.Parse(Schema).RootElement, runtimeVersion = "0.3.0"
        });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        var response = await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { @params = new { k = 3 }, seed = 9 });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        result.GetProperty("ok").GetBoolean().Should().BeTrue();
        result.GetProperty("settings").GetProperty("steps").GetInt32().Should().Be(10, "the C5 result is passed on whole");
        var check = runner.Checks.Single();
        check.Source.Should().Be("k = 1");
        check.ParamsJson.Should().Be("""{"k":3}""");
        check.Seed.Should().Be(9);
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentParamsSchema")[0].GetProperty("name").GetString().Should().Be("k", "the server's reading wins");
        detail.GetProperty("currentRuntimeVersion").GetString().Should().Be("0.3.2");
    }

    /// <summary>
    /// The check of "k = 1" waits for the cloudrunner; meanwhile the editor saves "k = 2" with its own schema. The
    /// check's answer (for the old code) must not replace it.
    /// </summary>
    [PostgresFact]
    public async Task ASaveMadeWhileTheCheckRuns_KeepsItsSchema()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"old","kind":"number","default":1}]""", "0.3.2") };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var created = await client.CreateSimulationAsync(new { name = "S", sourceCode = "k = 1", isPublic = false });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        runner.DuringCheck = async _ =>
        {
            var saved = await factory.CreateClient().PutAsJsonAsync($"/api/simulations/{id}/current", new
            {
                sourceCode = "k = 2", paramsSchema = JsonDocument.Parse("""[{"name":"new","kind":"integer","default":2}]""").RootElement,
                runtimeVersion = "0.3.0"
            });
            saved.StatusCode.Should().Be(HttpStatusCode.NoContent);
        };

        (await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { })).StatusCode.Should().Be(HttpStatusCode.OK);

        var detail = await factory.CreateClient().GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentSourceCode").GetString().Should().Be("k = 2");
        detail.GetProperty("currentParamsSchema")[0].GetProperty("name").GetString().Should().Be("new", "the check read the old code");
        detail.GetProperty("currentRuntimeVersion").GetString().Should().Be("0.3.0");

        // A check of the code as it is now does store its result.
        runner.DuringCheck = null;
        runner.CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"checked","kind":"integer","default":2}]""", "0.3.2");
        (await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { })).StatusCode.Should().Be(HttpStatusCode.OK);
        detail = await factory.CreateClient().GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("currentParamsSchema")[0].GetProperty("name").GetString().Should().Be("checked");
        detail.GetProperty("currentRuntimeVersion").GetString().Should().Be("0.3.2");
    }

    [PostgresTheory]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task CheckFinishingAfterFileEditOrPublication_CannotUpdateMetadata(bool changeFile, bool publish)
    {
        var runner = new FakeCloudRunner
        {
            CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"stale","kind":"number","default":1}]""", "0.3.2")
        };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync("k = 1", isPublic: true);
        var url = $"/api/simulations/{id}";
        var original = await client.GetFromJsonAsync<JsonElement>(url);
        var versionId = original.GetProperty("currentVersionId").GetGuid();
        runner.DuringCheck = async _ =>
        {
            var other = factory.CreateClient();
            if (changeFile)
                (await DataFilesApiTests.PutAsync(other, id, "k.csv", "k"u8.ToArray())).EnsureSuccessStatusCode();
            if (publish)
                (await other.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        };

        (await client.PostAsJsonAsync($"{url}/check", new { })).EnsureSuccessStatusCode();

        var version = await client.GetFromJsonAsync<JsonElement>($"{url}/versions/{versionId}");
        version.GetProperty("isLocked").GetBoolean().Should().Be(publish);
        version.GetProperty("paramsSchema").ValueKind.Should().Be(JsonValueKind.Null);
        version.GetProperty("runtimeVersion").ValueKind.Should().Be(JsonValueKind.Null);
        var current = await client.GetFromJsonAsync<JsonElement>(url);
        current.GetProperty("currentParamsSchema").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [PostgresFact]
    public async Task CheckingOtherSource_ChangesNothingStored()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Ok("""[{"name":"k","kind":"number","default":2.5}]""") };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var created = await client.CreateSimulationAsync(new
        {
            name = "S", sourceCode = "k = 1", isPublic = false, paramsSchema = JsonDocument.Parse(Schema).RootElement
        });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        (await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { source = "k = 2" })).StatusCode.Should().Be(HttpStatusCode.OK);

        runner.Checks.Single().Source.Should().Be("k = 2");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}")).GetProperty("currentParamsSchema")[0]
            .GetProperty("name").GetString().Should().Be("n");
    }

    [PostgresFact]
    public async Task CheckingSourceInAWorkspace_ReturnsTheResult()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Failed("NameError: name 'x' is not defined", 4) };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();

        var response = await client.PostAsJsonAsync($"/api/workspaces/{slug}/check", new { source = "def setup(sim): x" });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        result.GetProperty("ok").GetBoolean().Should().BeFalse();
        result.GetProperty("problems")[0].GetProperty("line").GetInt32().Should().Be(4);
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/check", new { source = "" })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.PostAsJsonAsync("/api/workspaces/nobody-here/check", new { source = "a = 1" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ACheckTheCloudrunnerTimedOut_IsAFailedResult()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => throw new CheckTimedOutException() };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync(source: "while True: pass");

        var response = await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        result.GetProperty("ok").GetBoolean().Should().BeFalse();
        result.GetProperty("timedOut").GetBoolean().Should().BeTrue();
        result.GetProperty("problems")[0].GetProperty("phase").GetString().Should().Be("limit");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}")).GetProperty("currentParamsSchema")
            .ValueKind.Should().Be(JsonValueKind.Null, "a timed-out check reports no parameters");
    }

    [PostgresTheory]
    [InlineData("busy", "checks-busy")]
    [InlineData("down", "cloud-runner-unavailable")]
    [InlineData("not started", "check-not-started")]
    public async Task ABusyOrUnreachableCloudrunner_Is503_WithACode(string failure, string code)
    {
        var runner = new FakeCloudRunner
        {
            CheckResponse = _ => failure switch
            {
                "busy" => throw new CheckBusyException(),
                "not started" => throw new CheckNotStartedException(),
                _ => throw new CloudRunnerUnavailableException("connection refused")
            }
        };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { });

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        response.Headers.RetryAfter.Should().NotBeNull();
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("code").GetString().Should().Be(code);
        problem.GetRawText().Should().NotContain("connection refused", "internals stay in the log");
    }

    [PostgresFact]
    public async Task SomeoneWhoseChecksUsedUpTheirTime_IsToldWhenThereIsTimeAgain()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => throw new CheckTimeUsedException(TimeSpan.FromSeconds(95)) };
        await using var factory = RunsApiTests.Factory(runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{id}/check", new { });

        response.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        response.Headers.RetryAfter!.Delta.Should().Be(TimeSpan.FromSeconds(95));
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("check-time-used");
        var other = await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/check", new { source = "a = 1" });
        other.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        runner.Checks.Select(c => c.PersonId).Distinct().Should().ContainSingle("both are the same person's").Which.Should().NotBeEmpty();
    }
}
