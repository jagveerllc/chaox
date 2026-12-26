using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Application.Ai.Agent;
using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Ai;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;

namespace Chaox.Api.Endpoints;

/// <summary>
/// The in-app AI agent: <c>POST /api/workspaces/{slug}/ai/turns</c>, one agent turn as server-sent events.
/// </summary>
public static class AiEndpoints
{
    /// <summary>
    /// <c>/api/workspaces/{slug}/ai/turns</c>: the turn's tokens and runs are metered to that workspace, so only members
    /// who can edit there may use it, and the workspace needs the <c>ai</c> feature.
    /// </summary>
    public static RouteGroupBuilder MapWorkspaceAiEndpoints(this RouteGroupBuilder workspace)
    {
        workspace.MapPost("/ai/turns", StartTurnAsync)
            // A turn holds a model, and maybe a run, for minutes.
            .Limit("assistant", perMinute: 30, atOnce: 2)
            .WithRequestBodyLimit(AgentTurnLimits.MaxRequestBytes)
            .WithTags("AI")
            .WithName("StreamAgentTurn")
            .WithSummary("Run one turn of the AI agent")
            .WithDescription("The agent writes, checks and runs a simulation and hands the code over. Server-sent events: text, step, " +
                             "run, code, usage and done, then end, or problem when the turn failed. A refusal comes before the stream starts.")
            .Accepts<AgentTurnRequest>("application/json")
            .Produces(StatusCodes.Status200OK, contentType: "text/event-stream");
        return workspace;
    }

    private static async Task<IResult> StartTurnAsync(
        string slug,
        AgentTurnRequest request,
        Caller caller,
        SimulationAgent agent,
        Purchases purchases,
        IAccessControlService access,
        AiModels models,
        TimeProvider time,
        CancellationToken ct)
    {
        if (!models.Enabled)
            throw new FeatureDisabledException("ai");

        // Members who can edit the workspace use metered features (Viewers can't), with the workspace's ai feature.
        var membership = await WorkspaceAccess.RequireMemberAsync(access, caller.Id, slug, WorkspacePermission.EditContent, ct);
        membership.Workspace.PlanAt(time).RequireAi();
        await purchases.RequireAsync("assistant", caller.User.Sub, ct);
        return new EventStream(EventsAsync(agent, await agent.StartAsync(caller.User, membership.Workspace, request, ct), ct));
    }

    private static async IAsyncEnumerable<StreamEvent> EventsAsync(
        SimulationAgent agent, AgentTurnSession session, [EnumeratorCancellation] CancellationToken ct)
    {
        var events = Channel.CreateUnbounded<AgentEvent>();
        var turn = RunAsync();
        try
        {
            await foreach (var e in events.Reader.ReadAllAsync(CancellationToken.None))
                yield return new StreamEvent(e.Name, e);
        }
        finally
        {
            // Also when the client is gone: the turn stops, cancels its runs and settles its tokens before the request ends.
            await turn;
        }

        async Task RunAsync()
        {
            try { await agent.RunAsync(session, e => events.Writer.TryWrite(e), ct); }
            finally { events.Writer.Complete(); }
        }
    }
}
