using System.Diagnostics.CodeAnalysis;
using Chaox.Domain.Comments;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;

namespace Chaox.Application.Agents;

/// <summary>Drafts must never open another version. Only editors can follow an editor link.</summary>
public static class SimulationLinks
{
    public static string Draft(string root, string workspace, Guid id) =>
        $"{root.TrimEnd('/')}/w/{Uri.EscapeDataString(workspace)}/simulations/{id:D}";

    public static string? Version(string root, Simulation simulation, SimulationVersion version, string? editorSlug)
    {
        var viewer = $"{root.TrimEnd('/')}/simulations/{simulation.Id:D}";
        if (version.IsLocked)
            return $"{viewer}?version={version.VersionNumber}";
        if (!simulation.Versions.Any(v => v.IsLocked))
            return viewer;
        return editorSlug is null ? null : Draft(root, editorSlug, simulation.Id);
    }

    /// <summary>The page that opens a run. One without a simulation is on its workspace's page of agent runs.</summary>
    [return: NotNullIfNotNull(nameof(workspace))]
    public static string? Run(string root, Run run, string? workspace) =>
        run.SimulationId is { } simulation ? $"{root}/simulations/{simulation:D}?run={run.Id:D}"
        : AgentRuns(root, workspace) is { } page ? $"{page}?run={run.Id:D}" : null;

    /// <summary>The page that opens a sweep, or lists it with the workspace's agent runs when it has no simulation.</summary>
    [return: NotNullIfNotNull(nameof(workspace))]
    public static string? Sweep(string root, Sweep sweep, string? workspace) =>
        sweep.SimulationId is { } simulation ? $"{root}/simulations/{simulation:D}?sweep={sweep.Id:D}" : AgentRuns(root, workspace);

    /// <summary>The page with the comments on a draft, a run or a sweep, for a member of its workspace: an address within the app.</summary>
    public static string Comments(CommentPlace place, string workspace) =>
        place.RunId is { } run ? $"/simulations/{place.SimulationId:D}?run={run:D}&comments=1"
        : place.SweepId is { } sweep ? $"/simulations/{place.SimulationId:D}?sweep={sweep:D}&comments=1"
        : Draft("", workspace, place.SimulationId) + "?comments=1";

    [return: NotNullIfNotNull(nameof(workspace))]
    private static string? AgentRuns(string root, string? workspace) =>
        workspace is null ? null : $"{root}/w/{Uri.EscapeDataString(workspace)}/agent-runs";
}
