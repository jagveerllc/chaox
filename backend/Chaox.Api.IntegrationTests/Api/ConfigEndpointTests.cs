using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>
/// Chaox's part of <c>GET /api/config</c>: exactly what the web app reads, and no secret.
/// </summary>
public class ConfigEndpointTests
{
    [PostgresFact]
    public async Task Defaults_MatchTheContract()
    {
        using var config = await GetConfigAsync(new());
        var root = config.RootElement;

        // Everything but the settings is the shared packages', and tested there.
        PropertyNames(root).Should().Equal("app", "signIn", "account", "customization", "bugReports", "textOnlyBugReports", "supportAnswersBugReports", "settings");
        root.GetProperty("textOnlyBugReports").GetBoolean().Should().BeFalse();
        root.GetProperty("app").GetProperty("name").GetString().Should().Be("Chaox");
        root.GetProperty("signIn").GetProperty("clientId").GetString().Should().Be("chaox");

        var settings = root.GetProperty("settings");
        PropertyNames(settings).Should().Equal("ai", "runs", "data", "player");
        PropertyNames(settings.GetProperty("ai")).Should().Equal("models");
        settings.GetProperty("ai").GetProperty("models").GetArrayLength().Should().Be(0, "no model is offered while AI is off");
        PropertyNames(settings.GetProperty("player")).Should().Equal("url");
        settings.GetProperty("player").GetProperty("url").GetString().Should().Be("/player/", "the player page is on the app's origin by default");

        var runs = settings.GetProperty("runs");
        PropertyNames(runs).Should().Equal(
            "onServer", "saved", "quickTimeLimitSeconds", "maxCpuMillicores", "maxMemoryMb", "maxTimeLimitSeconds", "maxUploadBytes", "maxSweepRuns");
        runs.GetProperty("onServer").GetBoolean().Should().BeFalse("CloudRunner:BaseUrl is empty by default");
        runs.GetProperty("saved").GetBoolean().Should().BeFalse("Storage:Bucket is empty by default");
        runs.GetProperty("quickTimeLimitSeconds").GetInt32().Should().Be(60);
        runs.GetProperty("maxCpuMillicores").GetInt32().Should().Be(4000);
        runs.GetProperty("maxMemoryMb").GetInt32().Should().Be(8192);
        runs.GetProperty("maxTimeLimitSeconds").GetInt32().Should().Be(3600);
        runs.GetProperty("maxUploadBytes").GetInt64().Should().Be(30L * 1024 * 1024);
        runs.GetProperty("maxSweepRuns").GetInt32().Should().Be(10_000, "Runs:Sweeps:MaxRuns");

        var data = settings.GetProperty("data");
        PropertyNames(data).Should().Equal("enabled", "maxFileBytes", "maxFiles", "maxTotalBytes");
        data.GetProperty("enabled").GetBoolean().Should().BeFalse("data files need object storage, which isn't configured by default");
        data.GetProperty("maxFileBytes").GetInt64().Should().Be(25L * 1024 * 1024);
        data.GetProperty("maxFiles").GetInt32().Should().Be(20);
        data.GetProperty("maxTotalBytes").GetInt64().Should().Be(100L * 1024 * 1024);
    }

    [PostgresTheory]
    [InlineData("https://player.example.net", "https://player.example.net/player/")]
    [InlineData("https://player.example.net/", "https://player.example.net/player/")]
    [InlineData("http://localhost:8081", "http://localhost:8081/player/")]
    public async Task APlayerOrigin_IsWhereTheSpaFramesThePlayerPage(string origin, string url)
    {
        using var config = await GetConfigAsync(new() { ["App:PlayerOrigin"] = origin });

        Settings(config).GetProperty("player").GetProperty("url").GetString().Should().Be(url);
    }

    [PostgresTheory]
    [InlineData("player.example.net")]
    [InlineData("https://player.example.net/player/")]
    [InlineData("https://player.example.net?x=1")]
    [InlineData("https://user@player.example.net")]
    [InlineData("ftp://player.example.net")]
    [InlineData("http://localhost:8080")]
    public void APlayerOriginThatIsntOne_OrIsTheApps_FailsStartup(string origin)
    {
        using var factory = new ChaoxApiFactory(new Dictionary<string, string?> { ["App:PlayerOrigin"] = origin });

        var act = () => factory.CreateClient();

        act.Should().Throw<Exception>().Which.ToString().Should().Contain("App:PlayerOrigin");
    }

    [PostgresFact]
    public async Task EnabledIntegrations_AreReported_WithoutTheirSecrets()
    {
        var secrets = new[]
        {
            "ai-secret-key", "db-password", "s3-access-key-id", "s3-secret-access-key", ChaoxApiFactory.CallbackSecret
        };
        using var config = await GetConfigAsync(new()
        {
            ["Ai:Provider"] = "gemini",
            ["Ai:ApiKey"] = secrets[0],
            ["Database:Password"] = secrets[1],
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://minio:9000",
            ["Storage:S3:AccessKey"] = secrets[2],
            ["Storage:S3:SecretKey"] = secrets[3],
            ["CloudRunner:BaseUrl"] = "http://cloudrunner:8080"
        });

        var settings = Settings(config);
        settings.GetProperty("ai").GetProperty("models").GetArrayLength().Should().Be(1);
        settings.GetProperty("runs").GetProperty("onServer").GetBoolean().Should().BeTrue();
        settings.GetProperty("runs").GetProperty("saved").GetBoolean().Should().BeTrue();
        settings.GetProperty("data").GetProperty("enabled").GetBoolean().Should().BeTrue();

        var json = config.RootElement.GetRawText();
        foreach (var secret in secrets)
            json.Should().NotContain(secret);
        json.Should().NotContain("minio");
    }

    [PostgresTheory]
    [InlineData("openai")]
    [InlineData("vertex")]
    public async Task AnyAiProvider_OffersItsModel(string provider)
    {
        using var config = await GetConfigAsync(new()
        {
            ["Ai:Provider"] = provider,
            ["Ai:BaseUrl"] = "http://localhost:11434/v1",
            ["Ai:ProjectId"] = "some-project"
        });

        Settings(config).GetProperty("ai").GetProperty("models").GetArrayLength().Should().Be(1);
    }

    [PostgresFact]
    public async Task TheModelsToChooseFrom_AreListed_TheDefaultFirst()
    {
        using var config = await GetConfigAsync(new()
        {
            ["Ai:Provider"] = "openai",
            ["Ai:BaseUrl"] = "http://localhost:11434/v1",
            ["Ai:Model"] = "gemini-helium",
            ["Ai:Models:0:Id"] = "gemini-4-neon",
            ["Ai:Models:0:UsageMultiplier"] = "2",
            ["Ai:Models:1:Id"] = "gemini-4-carbon",
            ["Ai:Models:1:Name"] = "Carbon",
            ["Ai:Models:1:UsageMultiplier"] = "3.5",
            ["Ai:Models:2:Id"] = "gemini-helium",
            ["Ai:Models:2:Name"] = "Helium"
        });

        var models = Settings(config).GetProperty("ai").GetProperty("models").EnumerateArray().ToList();
        models.Should().HaveCount(3);
        PropertyNames(models[0]).Should().Equal("id", "name", "usageMultiplier", "default");
        models.Select(m => m.GetProperty("id").GetString()).Should().Equal("gemini-helium", "gemini-4-neon", "gemini-4-carbon");
        models.Select(m => m.GetProperty("name").GetString()).Should().Equal(["Helium", "Gemini 4 Neon", "Carbon"],
            "a name defaults to the id with each part capitalized");
        models.Select(m => m.GetProperty("usageMultiplier").GetDecimal()).Should().Equal(1m, 2m, 3.5m);
        models.Select(m => m.GetProperty("default").GetBoolean()).Should().Equal(true, false, false);
    }

    [PostgresFact]
    public async Task NoModelIsListed_WhileAiIsOff()
    {
        using var config = await GetConfigAsync(new() { ["Ai:Provider"] = "none", ["Ai:Models:0:Id"] = "gemini-4-neon" });

        Settings(config).GetProperty("ai").GetProperty("models").GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task WithoutExecution_ThereIsNoAiEither()
    {
        using var config = await GetConfigAsync(new()
        {
            ["Features:execution"] = "false",
            ["Ai:Provider"] = "gemini",
            ["Ai:ApiKey"] = "ai-secret-key",
            ["CloudRunner:BaseUrl"] = "http://cloudrunner:8080"
        });

        Settings(config).GetProperty("ai").GetProperty("models").GetArrayLength().Should().Be(0, "it runs what it writes");
        Settings(config).GetProperty("runs").GetProperty("onServer").GetBoolean().Should().BeFalse();
    }

    private static JsonElement Settings(JsonDocument config) => config.RootElement.GetProperty("settings");

    [PostgresFact]
    public async Task SupportIntakeExposesTextOnlyModeWithoutPrivateCredentials()
    {
        const string origin = "https://private.example.test";
        var key = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        using var config = await GetConfigAsync(new()
        {
            ["AdministrationSupport:Enabled"] = "true",
            ["AdministrationSupport:Origin"] = origin,
            ["AdministrationSupport:ServiceKey"] = key
        });
        var root = config.RootElement;
        root.GetProperty("bugReports").GetBoolean().Should().BeTrue();
        root.GetProperty("textOnlyBugReports").GetBoolean().Should().BeTrue();
        root.GetProperty("supportAnswersBugReports").GetBoolean().Should().BeTrue();
        root.GetRawText().Should().NotContain(origin).And.NotContain(key);
    }

    private static async Task<JsonDocument> GetConfigAsync(Dictionary<string, string?> settings)
    {
        await using var factory = new ChaoxApiFactory(settings);
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = null;

        var response = await client.GetAsync("/api/config");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Content.Headers.ContentType!.MediaType.Should().Be("application/json");
        return JsonDocument.Parse(await response.Content.ReadAsStringAsync());
    }

    private static IEnumerable<string> PropertyNames(JsonElement element) =>
        element.EnumerateObject().Select(p => p.Name).ToList();
}
