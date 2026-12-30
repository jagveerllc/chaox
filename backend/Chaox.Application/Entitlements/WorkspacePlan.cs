using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Workspaces;

namespace Chaox.Application.Entitlements;

/// <summary>A workspace's plan, and what Chaox says when something isn't in it.</summary>
public static class WorkspacePlan
{
    /// <summary>The plan Accounts last named for the workspace, as it is now.</summary>
    public static WorkspaceEntitlements PlanAt(this Workspace workspace, TimeProvider time) =>
        WorkspaceEntitlements.Read(workspace.Plan, time.GetUtcNow());

    public static void RequireAi(this WorkspaceEntitlements plan) =>
        plan.RequireFeature(EntitlementKeys.Features.Ai, "Chaox AI isn't included in this workspace's plan.");

    public static void RequireServerRuns(this WorkspaceEntitlements plan)
    {
        plan.RequireFeature(EntitlementKeys.Features.Cloud, "Server runs aren't included in this workspace's plan.");
        if (plan.Limit(EntitlementKeys.Limits.ConcurrentCloudRuns) == 0)
            throw new LimitReachedException(EntitlementKeys.Limits.ConcurrentCloudRuns, 0,
                "This workspace's plan has no slots for server runs.");
    }

    /// <summary>Leave a slot for interactive runs whenever the workspace has more than one.</summary>
    internal static int SweepCapacity(int slots) => slots >= 2 ? slots - 1 : slots;

    /// <param name="count">How many simulations the workspace has, before the new one.</param>
    public static void RequireRoomForSimulation(this WorkspaceEntitlements plan, int count) =>
        plan.RequireBelowLimit(EntitlementKeys.Limits.Simulations, count,
            $"This workspace has reached its limit of {plan.Limit(EntitlementKeys.Limits.Simulations)} simulations. Delete a simulation or upgrade.");

    /// <summary>
    /// A run's time limit, within <c>max_run_minutes</c>. A plan that leaves less than the shortest time limit a run may
    /// have includes no run at all.
    /// </summary>
    public static void RequireTimeLimit(this WorkspaceEntitlements plan, int seconds)
    {
        if (plan.Limit(EntitlementKeys.Limits.MaxRunMinutes) is { } max && (seconds > (long)max * 60 || seconds < Run.MinTimeLimitSeconds))
            throw new LimitReachedException(EntitlementKeys.Limits.MaxRunMinutes, max,
                $"Server runs in this workspace can run for at most {max} minutes. Choose a shorter time limit, or upgrade.");
    }

    public static void RequireSweepRuns(this WorkspaceEntitlements plan, int runs)
    {
        if (plan.Limit(EntitlementKeys.Limits.MaxSweepRuns) is { } max && runs > max)
            throw new LimitReachedException(EntitlementKeys.Limits.MaxSweepRuns, max,
                $"A sweep in this workspace may have at most {max} runs (points × seeds). Use fewer values or seeds, or upgrade.");
    }

    /// <summary>
    /// <c>concurrent_cloud_runs</c> is reached. When a sweep holds the slots, the sentence names it and <c>sweepId</c> goes
    /// along, so that the person can cancel it.
    /// </summary>
    public static LimitReachedException NoFreeRun(int max, RunningSweep? sweep)
    {
        const string limit = EntitlementKeys.Limits.ConcurrentCloudRuns;
        if (sweep is null)
            return new LimitReachedException(limit, max,
                $"This workspace already has {max} server runs in progress, its limit. Wait for one to finish, cancel one, or upgrade.");
        var name = sweep.SimulationName is { Length: > 0 } simulation ? $"The sweep of “{simulation}”" : "A sweep";
        var holds = max == 1
            ? "is using this workspace's only server run"
            : $"is using {sweep.Active} of this workspace's {max} server runs, and none is free";
        return new LimitReachedException(limit, max, $"{name} {holds}. Wait for it to finish, cancel it, or upgrade.")
        {
            Extensions = new Dictionary<string, object?> { ["limit"] = limit, ["max"] = max, [SweepIdExtension] = sweep.Id }
        };
    }

    public const string SweepIdExtension = "sweepId";
}
