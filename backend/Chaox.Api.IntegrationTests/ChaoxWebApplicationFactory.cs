using System.Net.Http.Headers;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Tests.TestSupport;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.OutputCaching;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;

namespace Chaox.Api.IntegrationTests;

/// <summary>
/// Hosts the real API in memory with the shipped defaults (<c>appsettings.json</c>; the "Testing" environment skips
/// <c>appsettings.Development.json</c>): AI none, no cloudrunner. Settings are applied with <c>UseSetting</c>, so
/// Program.cs sees them while it registers services.
/// <para>
/// Accounts and its sign-in are in memory (<see cref="Accounts"/>, <see cref="Meter"/>, <see cref="OidcTestTokens"/>). Its
/// clients are signed in as one person (<see cref="OidcTestTokens.DefaultSub"/>) whose Personal workspace has
/// <see cref="Plan"/>.
/// </para>
/// <para>
/// Each host has a PostgreSQL database of its own (<see cref="TemporaryDatabase"/>), so its tests are
/// <see cref="PostgresFactAttribute"/>s. A test that needs two hosts on one database gives both its
/// <c>ConnectionStrings:Database</c>.
/// </para>
/// </summary>
public class ChaoxApiFactory : WebApplicationFactory<Program>
{
    public const string CallbackSecret = "test-callback-secret";
    public const string PublicUrl = "http://localhost:8080";

    private readonly IReadOnlyDictionary<string, string?> _settings;
    private readonly Action<IServiceCollection>? _configureServices;
    private TemporaryDatabase? _database;

    public ChaoxApiFactory(
        IReadOnlyDictionary<string, string?>? settings = null,
        Action<IServiceCollection>? configureServices = null)
    {
        _settings = settings ?? new Dictionary<string, string?>();
        _configureServices = configureServices;
    }

    /// <summary>What the signed-in person's Personal workspace may do; set it before creating a client.</summary>
    public string Plan { get; set; } = TestClaims.FullPlan;

    /// <summary>Where answers that visitors share are kept: nowhere, so that every test sees what is there now.</summary>
    public IOutputCacheStore Answers { get; init; } = new NothingKept();

    /// <summary>This host's own database.</summary>
    public TemporaryDatabase Database => _database ??= TemporaryDatabase.Create();

    /// <summary>Accounts' service API as the app sees it.</summary>
    public FakeAccounts Accounts { get; } = new();

    /// <summary>What is held and charged for the runs and model calls.</summary>
    public FakeUsageMeter Meter { get; } = new();

    protected override void ConfigureClient(HttpClient client)
    {
        base.ConfigureClient(client);
        var token = OidcTestTokens.Token(OidcTestTokens.DefaultSub, TestClaims.Workspaces(OidcTestTokens.DefaultSub, Plan));
        Accounts.Remember(token);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Testing");
        builder.UseSetting("Database:Migrate", "skip");
        if (!_settings.ContainsKey("ConnectionStrings:Database"))
            builder.UseSetting("ConnectionStrings:Database", Database.ConnectionString);
        builder.UseSetting("CallbackAuth:SharedSecret", CallbackSecret);
        builder.UseSetting("App:PublicUrl", PublicUrl);
        builder.UseSetting("App:SigningSecret", "test-signing-secret-0123456789abcdef");
        builder.UseSetting("Accounts:Url", FakeAccounts.Url);
        builder.UseSetting("Accounts:ApiUrl", FakeAccounts.ApiUrl);
        builder.UseSetting("Accounts:Issuer", OidcTestTokens.Issuer);
        builder.UseSetting("Accounts:ClientSecret", "test-only");

        foreach (var (key, value) in _settings)
            builder.UseSetting(key, value);

        builder.ConfigureTestServices(services =>
        {
            services.AddSingleton(OidcTestTokens.Discovery());
            services.AddHttpClient("accounts").ConfigurePrimaryHttpMessageHandler(() => Accounts);
            services.AddSingleton<IUsageMeter>(Meter);

            services.AddSingleton(Answers);

            // The pollers would only add log noise in tests.
            services.RemoveAll<IHostedService>();

            // A handler's lifetime is a timer of two minutes that would hold the host as long.
            services.ConfigureHttpClientDefaults(http => http.SetHandlerLifetime(Timeout.InfiniteTimeSpan));
            _configureServices?.Invoke(services);
        });
    }

    public override async ValueTask DisposeAsync()
    {
        await base.DisposeAsync();
        if (_database is { } database)
        {
            _database = null;
            await database.DisposeAsync();
        }
        GC.SuppressFinalize(this);
    }

    private sealed class NothingKept : IOutputCacheStore
    {
        public ValueTask EvictByTagAsync(string tag, CancellationToken cancellationToken) => ValueTask.CompletedTask;

        public ValueTask<byte[]?> GetAsync(string key, CancellationToken cancellationToken) => ValueTask.FromResult<byte[]?>(null);

        public ValueTask SetAsync(string key, byte[] value, string[]? tags, TimeSpan validFor, CancellationToken cancellationToken) =>
            ValueTask.CompletedTask;
    }

    /// <summary>
    /// Executes an action within a scoped service provider.
    /// Useful for seeding test data.
    /// </summary>
    public async Task ExecuteDbContextAsync(Func<ChaoxDbContext, Task> action)
    {
        using var scope = Services.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        await action(context);
    }
}

/// <summary>
/// The default test host, shared by a test class through <c>IClassFixture</c>.
/// </summary>
public sealed class ChaoxWebApplicationFactory : ChaoxApiFactory
{
}
