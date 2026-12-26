using Jagveer.Platform.Runtime.Workspaces;
using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace Chaox.Application.Tests.TestSupport;

/// <summary>
/// A workspace with one member, and what content handlers ask about it: access (the member's role), its plan and the
/// usage meter. Every feature is on and nothing is limited unless a test changes it.
/// </summary>
public sealed class TestWorkspace
{
    public TestWorkspace(WorkspaceRole role = WorkspaceRole.Owner)
    {
        User = new User("sub-" + Guid.NewGuid().ToString("N")[..8], "Tester");
        Workspace = new Workspace("ws_tester", WorkspaceKind.Personal, "Tester", "tester", Allowed().Serialize());
        Role = role;

        Access.Setup(a => a.GetSimulationAccessAsync(It.IsAny<Guid>(), It.IsAny<Simulation>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((Guid userId, Simulation s, CancellationToken _) =>
                userId == User.Id && s.WorkspaceId == Workspace.Id ? new SimulationMembership(s, Workspace, Role) : null);
        Access.Setup(a => a.GetMembershipAsync(User.Id, Workspace.Slug, It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => new WorkspaceMembership(Workspace, Role));
        Users.Setup(u => u.GetByIdAsync(User.Id, It.IsAny<CancellationToken>())).ReturnsAsync(User);
    }

    public User User { get; }
    public Workspace Workspace { get; }
    public WorkspaceRole Role { get; set; }

    /// <summary>What the workspace's plan includes, as Accounts would name it next.</summary>
    public WorkspaceEntitlements Plan
    {
        set => Workspace.Update(Workspace.Kind, Workspace.Name, Workspace.Slug, value.Serialize(), Workspace.Revision + 1);
    }

    public Mock<IAccessControlService> Access { get; } = new();
    public Mock<IUserRepository> Users { get; } = new();
    public FakeUsageMeter Meter { get; } = new();

    /// <summary>Every feature unless <paramref name="features"/> names some, and no limits but <paramref name="limits"/>.</summary>
    public static WorkspaceEntitlements Allowed(IReadOnlyDictionary<string, int?>? limits = null, params string[] features) =>
        new("pro",
            new HashSet<string>(features.Length == 0 ? [EntitlementKeys.Features.Ai, EntitlementKeys.Features.Cloud] : features),
            EntitlementKeys.Limits.All.ToDictionary(limit => limit, limit => limits?.GetValueOrDefault(limit)));

    public RunUsageSettlement Settlement() =>
        new(Meter, NullLogger<RunUsageSettlement>.Instance);

    /// <summary>Transitions without object storage (so no run.json is read) over <paramref name="runs"/>.</summary>
    public RunTransitions Transitions(IRunRepository runs, ISimulationRepository? simulations = null) =>
        new(runs, simulations ?? Mock.Of<ISimulationRepository>(), Settlement(),
            new RunManifests(Mock.Of<IObjectStorage>(), Microsoft.Extensions.Options.Options.Create(new StorageOptions()), NullLogger<RunManifests>.Instance),
            NullLogger<RunTransitions>.Instance);

    public Simulation Simulation(string source = "def setup(sim): pass\ndef step(sim, dt): pass") =>
        new(Workspace.Id, User.Id, "Test Simulation", "Test description", source);

    /// <summary>A Queued server run of a simulation in this workspace.</summary>
    public Run Run(int cpuMillicores = 1000, int timeLimitSeconds = 600, RunKind kind = RunKind.Batch, DateTime? expiresAtUtc = null) =>
        new(Workspace.Id, User.Id, Guid.NewGuid(), null, kind, RunOrigin.Web, new string('a', 64), "{}", 1, 100, 0.1, null,
            cpuMillicores, 1024, timeLimitSeconds, expiresAtUtc);
}
