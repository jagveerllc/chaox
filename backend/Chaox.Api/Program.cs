using System.Text.Json.Serialization;
using Chaox.Api.Auth;
using Chaox.Api.Endpoints;
using Chaox.Api.Mcp;
using Chaox.Api.Middleware;
using Chaox.Api.Security;
using Chaox.Api.Startup;
using Chaox.Application.Ai.Agent;
using Chaox.Application.Authorization;
using Chaox.Application.Classes;
using Chaox.Application.Comments;
using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.EndNotices;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Simulations.Thumbnails;
using Chaox.Application.Sweeps;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Ai;
using Chaox.Infrastructure.Comments;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Reports;
using Chaox.Infrastructure.Resilience;
using Chaox.Infrastructure.Runs;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Storage;
using Chaox.Infrastructure.Sweeps;
using Chaox.Infrastructure.Usage;
using Chaox.Infrastructure.Users;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;
using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Ai;
using Jagveer.Platform.Runtime.Database;
using Jagveer.Platform.Runtime.Email;
using Jagveer.Platform.Runtime.Handlers;
using Jagveer.Platform.Runtime.Hosting;
using Jagveer.Platform.Runtime.Keys;
using Jagveer.Platform.Runtime.Measurement;
using Jagveer.Platform.Runtime.Problems;
using Jagveer.Platform.Runtime.Profiles;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.Reports;
using Jagveer.Platform.Runtime.Settings;
using Jagveer.Platform.Runtime.SignIn;
using Microsoft.Extensions.Options;

if (args is ["--healthcheck" or "--wait-for-api", ..])
{
    Environment.ExitCode = await ContainerProbe.RunAsync(args);
    return;
}

var builder = WebApplication.CreateBuilder(args);
var services = builder.Services;
var configuration = builder.Configuration;

// Free-form settings, loaded last so that they win. The Helm chart mounts config.extraAppSettings here.
configuration.AddJsonFile(
    Path.Combine(builder.Environment.ContentRootPath, "config", "appsettings.extra.json"), optional: true, reloadOnChange: false);

services.AddDatabase<ChaoxDbContext>(configuration, ChaoxDbContext.OnPostgres);
if (await builder.MigrateOnlyAsync())
    return;

// Access tokens carry the workspaces claim, about 12 KB for 50 workspaces, and nginx takes headers up to 32 KB each.
builder.WebHost.ConfigureKestrel(kestrel => kestrel.Limits.MaxRequestHeadersTotalSize = 64 * 1024);

services.ConfigureHttpJsonOptions(options => options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));
services.AddEndpointsApiExplorer().AddSwaggerGen();

// What every app has: accounts, sign-in, workspaces, plans, usage, limits, problems and health (docs/shared-settings.md)
var instance = InstanceConfigurationReader.ReadProduct(configuration, "chaox", ["apiKeys", "mcp", "connectors", "execution"]);
var execution = instance.Enabled("execution");
var mcp = instance.Enabled("mcp");
var connections = mcp && instance.Enabled("connectors");

services
    .AddSingleton(instance)
    .AddHosting<ChaoxDbContext>(configuration)
    .AddProblems(problems => problems
        .Map<UniqueConstraintException>(_ => new RuleException(409))
        .Map<ForeignKeyConstraintException>(_ => new RuleException(409))
        .Map<ConcurrencyConflictException>(_ => new RuleException(409)))
    .AddHandlers(typeof(CreateSimulationCommand).Assembly)
    .AddAccounts<ChaoxDbContext>(configuration, "chaox")
    .AddProfiles<PublicPeople>()
    .AddReports<ReportableContent>()
    .AddPurchases(configuration, part => part == "assistant")
    .AddRateLimits(configuration)
    .AddOutputCache();
services.AddSignIn()
    .AddApiKeys<ApiKeyRules>(ApiKeyRules.Prefix, AgentScopes.All)
    .AddConnections<ConnectorAccess>(instance.Instance.Name ?? "Chaox", connections, ConnectorAccess.Permissions);
services.AddAppSecret(configuration);
services.AddSingleton<SecretLinkAddresses>();
services.AddSingleton<SignedLinks>().AddSingleton<ISignedLinks>(provider => provider.GetRequiredService<SignedLinks>());
services.AddVisitors().AddHttpContextAccessor();
services.AddScoped<ISignInStore, SignInStore>();
services.AddScoped<IAccountEraser, AccountEraser>();
services.AddScoped<ITeamEraser, TeamEraser>();
services.AddAccountsWorker<ChaoxDbContext>();

// People, workspaces and API keys
services.AddScoped<IUserRepository, UserRepository>();
services.AddScoped<IWorkspaceRepository, WorkspaceRepository>();
services.AddScoped<ICallerScope, CallerScope>();
services.AddScoped<IAccessControlService, AccessControlService>();
services.AddScoped<Makers>().AddScoped<IMakers>(provider => provider.GetRequiredService<Makers>());
services.AddScoped<WorkspaceContentEraser>();

// Simulations, their pictures and their data files (C16)
services.AddChaoxStorage(configuration);
services.AddDownloads();
services.AddScoped<ISimulationRepository, SimulationRepository>();
services.AddScoped<ISecretLinkRepository, SecretLinkRepository>();
services.AddScoped<IClassRepository, ClassRepository>();
services.AddScoped<ClassAccess>();
services.AddScoped<ICommentRepository, CommentRepository>();
services.AddScoped<IVisibilityVersion, VisibilityVersion>();
services.AddScoped<CommentAccess>();
services.AddNotificationEmails<UnseenNotifications>();
services.AddScoped<SimulationDeletion>();
services.AddSingleton<SimulationDeletionSignal>();
services.AddSingleton<SimulationRetentionSweeper>();
services.AddHostedService(provider => provider.GetRequiredService<SimulationRetentionSweeper>());
services.AddScoped<ThumbnailObjects>();
services.AddScoped<Audience>();
services.AddOptions<DataFilesOptions>().Bind(configuration.GetSection(DataFilesOptions.SectionName)).ValidateOnStart();
services.AddSingleton<IValidateOptions<DataFilesOptions>, DataFilesOptionsValidator>();
services.AddScoped<DataFileObjects>();
services.AddOptions<PlayerOptions>().Bind(configuration.GetSection(PlayerOptions.SectionName)).ValidateOnStart();
services.AddSingleton<IValidateOptions<PlayerOptions>, PlayerOptionsValidator>();

// Runs: their states, usage, submission, reconciliation with the cloudrunner, checks, model calls (C18) and deletion
services.AddOptions<RunsOptions>().Bind(configuration.GetSection(RunsOptions.SectionName)).ValidateOnStart();
services.AddSingleton<IValidateOptions<RunsOptions>, RunsOptionsValidator>();
services.AddScoped<IRunRepository, RunRepository>();
services.AddScoped<IRunLlmUsageRepository, RunLlmUsageRepository>();
services.AddScoped<RunUsageSettlement>();
services.AddScoped<RunLlmMetering>();
services.AddScoped<RunManifests>();
services.AddScoped<RunTransitions>();
services.AddScoped<RunSubmitter>();
services.AddScoped<RunReconciler>();
services.AddScoped<RunCanceller>();
services.AddScoped<RunWaiter>();
services.AddScoped<RunChecks>();
services.AddScoped<RunDeletion>();
services.AddScoped<IEndNoticeRepository, EndNoticeRepository>();
services.AddScoped<EndNoticeSender>();
services.AddHostedService<EndNoticeService>();
services.AddSingleton<RunSignals>();
services.AddSingleton<IRunInputRelease, RunInputRelease>();
services.AddHostedService<RunRetentionSweeper>();

// Sweeps (C15) and the scheduler that starts their runs
services.AddChaoxSweeps(configuration);

// The cloudrunner, for checks and server runs. Without CloudRunner:BaseUrl there are none.
services.AddChaoxCallbackAuth(configuration);
services.Configure<CloudRunnerServiceOptions>(configuration.GetSection(CloudRunnerServiceOptions.SectionName))
    .PostConfigure<CloudRunnerServiceOptions>(options => options.ExecutionEnabled = execution);
if ((configuration.GetSection(CloudRunnerServiceOptions.SectionName).Get<CloudRunnerServiceOptions>() ?? new()).IsConfigured)
{
    // Only GETs are tried again: a second check would run the code twice. Signing comes last, so a retry is signed again.
    services.AddHttpClient<ICloudRunnerService, HttpCloudRunnerService>()
        .AddPolicyHandler((provider, _) => ResiliencePolicies.GetRetryPolicy(provider.GetService<ILogger<HttpCloudRunnerService>>()))
        .AddServiceRequestSigning();
    services.AddHostedService<RunStatusPollingService>();
}
else
{
    services.AddSingleton<ICloudRunnerService, DisabledCloudRunnerService>();
}

// Chaox AI and assistants, which share the tools
services.AddChaoxAi(configuration);
if (!execution)
    // It checks and runs what it writes, and a run's own model calls need a run.
    services.PostConfigure<AiOptions>(ai => ai.Provider = AiProvider.None);
services.AddScoped<SimulationAgent>();
services.AddScoped<IComputeReviewRepository, ComputeReviewRepository>();
services.AddChaoxMcp(instance, execution);

var app = builder.Build();

await app.MigrateAtStartAsync();
app.LogOptionalIntegrations();

if (app.Environment.IsDevelopment())
    app.UseSwagger().UseSwaggerUI(options => options.DocumentTitle = "Chaox API");
app.UseHosting();
app.UseProblems();
app.UseMiddleware<RequestBodyLimit>();
app.UseAccounts();
app.UseOutputCache();

app.MapHealth();
app.MapConfig("Chaox", instance, AppSettings.Read);
app.MapProfiles();
app.MapReports();
app.MapApiKeys();
app.MapSettings();
app.MapBrowserActions("execution_completed");
app.MapPages();

var api = app.MapGroup("/api");
api.MapAuthEndpoints();
api.MapSimulationsEndpoints();
api.MapRunsEndpoints();
api.MapDataFilesEndpoints();
api.MapSecretLinkEndpoints();
api.MapClassEndpoints();
api.MapCommentEndpoints();
api.MapNotificationEndpoints();
api.MapSweepsEndpoints();
api.MapEndNoticeEndpoints();

// A workspace's lists. What is in them keeps its own address, since it can be public.
var workspace = api.MapWorkspaceEndpoints();
workspace.MapWorkspaceSimulationEndpoints();
workspace.MapWorkspaceRunEndpoints();
workspace.MapWorkspaceSweepEndpoints();
workspace.MapWorkspaceAiEndpoints();

if (mcp)
    app.MapChaoxMcp();
app.MapConnections();
if (connections)
    api.MapComputeReviews();

app.Run();

public partial class Program;
