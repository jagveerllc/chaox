using Chaox.Api.Auth;
using Chaox.Application.Authorization;
using Chaox.Application.Storage;
using Chaox.Application.Workspaces;
using Chaox.Application.Workspaces.Queries;
using Chaox.Domain.Users;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>
/// The caller's workspaces, and the group their content routes hang from. People, roles, invitations, names and usage are
/// managed in Accounts (docs/workspaces.md).
/// </summary>
public static class WorkspaceEndpoints
{
    /// <summary>Maps <c>/workspaces</c> and returns the <c>/workspaces/{slug}</c> group for content routes.</summary>
    public static RouteGroupBuilder MapWorkspaceEndpoints(this IEndpointRouteBuilder app)
    {
        var workspaces = app.MapGroup("/workspaces").RequireAuthorization().WithTags("Workspaces");
        workspaces.MapGet("", (Caller caller, ISender sender, CancellationToken ct) => sender.Send(new ListMyWorkspacesQuery(caller.Id), ct))
            .AllowKeys(AgentScopes.Read)
            .WithName("ListWorkspaces")
            .Produces<IReadOnlyList<WorkspaceView>>();

        var workspace = workspaces.MapGroup("/{slug}").AddEndpointFilter(RequireMemberAsync);
        workspace.MapGet("/files/usage", (string slug, Caller caller, ISender sender, CancellationToken ct) =>
                sender.Send(new GetFilesUsageQuery(caller.Id, slug), ct))
            .AllowKeys(AgentScopes.Read)
            .WithName("GetFilesUsage")
            .WithSummary("What its data files and recordings take together, and what was downloaded of them this month, in bytes.")
            .Produces<FilesUsage>();
        return workspace;
    }

    /// <summary>A workspace the caller isn't in is not found, and nothing in one works while its plan doesn't include Chaox.</summary>
    private static async ValueTask<object?> RequireMemberAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var http = context.HttpContext;
        var access = http.RequestServices.GetRequiredService<IAccessControlService>();
        if (await Caller.BindAsync(http) is not { } caller ||
            await access.GetMembershipAsync(caller.Id, (string)http.GetRouteValue("slug")!, http.RequestAborted) is not { } membership)
            throw new RuleException(404, "Workspace not found.");
        access.EnsureUsable(membership.Workspace);
        return await next(context);
    }
}
