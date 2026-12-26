using Chaox.Domain.Comments;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Comments;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Usage;
using Chaox.Infrastructure.Users;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Downloads;
using Jagveer.Platform.Runtime.Profiles;
using Microsoft.EntityFrameworkCore;
using Npgsql.EntityFrameworkCore.PostgreSQL.Infrastructure;

namespace Chaox.Infrastructure.Database;

public sealed class ChaoxDbContext(DbContextOptions<ChaoxDbContext> options) : DbContext(options)
{
    /// <summary>Where EF notes the migrations a database has. The name is from when there were several contexts.</summary>
    public const string MigrationsHistoryTable = "__EFMigrationsHistory_SimulationsDbContext";

    /// <summary>
    /// How it uses PostgreSQL. A simulation has versions, and each version data files: in one query every file would repeat
    /// its version's code.
    /// </summary>
    public static void OnPostgres(NpgsqlDbContextOptionsBuilder postgres) => postgres
        .MigrationsHistoryTable(MigrationsHistoryTable)
        .UseQuerySplittingBehavior(QuerySplittingBehavior.SplitQuery);

    // People and workspaces, as Accounts said they are
    public DbSet<User> Users => Set<User>();
    public DbSet<Workspace> Workspaces => Set<Workspace>();
    public DbSet<WorkspaceMember> WorkspaceMembers => Set<WorkspaceMember>();
    public DbSet<WorkspaceClaimState> WorkspaceClaimStates => Set<WorkspaceClaimState>();

    // Simulations and what hangs off them
    public DbSet<ComputeReview> ComputeReviews => Set<ComputeReview>();
    public DbSet<Simulation> Simulations => Set<Simulation>();
    public DbSet<SimulationVersion> SimulationVersions => Set<SimulationVersion>();
    public DbSet<VersionCode> VersionCodes => Set<VersionCode>();
    public DbSet<Run> Runs => Set<Run>();
    public DbSet<Sweep> Sweeps => Set<Sweep>();
    public DbSet<SweepResult> SweepResults => Set<SweepResult>();
    public DbSet<SecretLink> SecretLinks => Set<SecretLink>();
    public DbSet<SimulationClass> Classes => Set<SimulationClass>();
    public DbSet<EndNotice> EndNotices => Set<EndNotice>();
    public DbSet<Comment> Comments => Set<Comment>();
    public DbSet<CommentNotice> CommentNotices => Set<CommentNotice>();

    /// <summary>Server runs' language-model calls (C18): counts, held tokens and settlement.</summary>
    public DbSet<RunLlmUsage> RunLlmUsages => Set<RunLlmUsage>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        // Charges on their way to Accounts, and what was read of its lists of deleted people.
        modelBuilder.AddAccountTables();
        modelBuilder.AddDownloadTable();
        // Copies of the profiles, follows and blocks that Accounts keeps.
        modelBuilder.AddProfileTables();
        UsersModel.Configure(modelBuilder);
        WorkspacesModel.Configure(modelBuilder);
        SimulationsModel.Configure(modelBuilder);
        CommentsModel.Configure(modelBuilder);
        UsageModel.Configure(modelBuilder);
    }
}
