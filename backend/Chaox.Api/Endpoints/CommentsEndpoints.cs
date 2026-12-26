using Chaox.Api.Auth;
using Chaox.Application.Comments;
using Chaox.Domain;
using Chaox.Domain.Comments;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;
using Jagveer.Platform.Runtime.RateLimits;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>
/// Comments on a draft, a run or a sweep (docs/CONTRACTS.md, "Comments"), for its workspace and for whoever has its secret link in
/// the <c>X-Chaox-Link</c> header. Writing needs sign-in. API keys and assistants have no part in it.
/// </summary>
public static class CommentsEndpoints
{
    public static IEndpointRouteBuilder MapCommentEndpoints(this IEndpointRouteBuilder app)
    {
        MapOn("/simulations/{id:guid}/comments", CommentTargetKind.Draft, "a simulation's draft");
        MapOn("/runs/{id:guid}/comments", CommentTargetKind.Run, "a run");
        MapOn("/sweeps/{id:guid}/comments", CommentTargetKind.Sweep, "a sweep");

        var comments = app.MapGroup("/comments").WithTags("Comments").RequireAuthorization();

        comments.MapGet("", async (Caller caller, ISender sender, string? cursor, int? limit, CancellationToken ct) =>
            {
                var page = await sender.Send(new ListOwnCommentsQuery(caller.Id, cursor, limit), ct);
                return page.With(page.Items.Select(OwnCommentResponse.From).ToList());
            })
            .WithName("ListOwnComments")
            .WithSummary("Everything the caller commented, newest first, with where it is while they can open that.")
            .Produces<ListPage<OwnCommentResponse>>();

        comments.MapDelete("/{commentId:guid}", async (Guid commentId, Caller caller, ISender sender, CancellationToken ct) =>
            {
                await sender.Send(new DeleteCommentCommand(caller.Id, commentId), ct);
                return Results.NoContent();
            })
            .WithName("DeleteComment")
            .WithSummary("Delete a comment for good: the caller's own, or any on a simulation that they can edit.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound);
        return app;

        void MapOn(string route, CommentTargetKind kind, string what)
        {
            var on = app.MapGroup(route).WithTags("Comments").WelcomeVisitors();

            on.MapGet("", async (Guid id, Caller? caller, ISender sender, string? cursor, int? limit, CancellationToken ct) =>
                {
                    var (page, editor) = await sender.Send(new ListCommentsQuery(new CommentTarget(kind, id), caller?.Id, cursor, limit), ct);
                    return page.With(page.Items.Select(c => CommentResponse.From(c, editor)).ToList());
                })
                .WithName($"List{kind}Comments")
                .WithSummary($"The comments on {what}, newest first.")
                .Produces<ListPage<CommentResponse>>()
                .Produces(StatusCodes.Status404NotFound);

            on.MapPost("", async (Guid id, PostCommentRequest body, Caller caller, ISender sender, CancellationToken ct) =>
                    CommentResponse.From(await sender.Send(new PostCommentCommand(new CommentTarget(kind, id), caller.Id, body.Text, body.Step), ct), editor: false))
                .RequireAuthorization()
                .Limit("comments", 15)
                .WithName($"CommentOn{kind}")
                .WithSummary($"Comment on {what}.")
                .Produces<CommentResponse>()
                .Produces(StatusCodes.Status404NotFound)
                .ProducesProblem(StatusCodes.Status409Conflict);
        }
    }

    /// <param name="Text">Plain text, up to 1,000 characters.</param>
    /// <param name="Step">The step of the run that it points to.</param>
    public sealed record PostCommentRequest(string? Text, int? Step = null);

    /// <param name="Author">Without a handle when they have no page here.</param>
    /// <param name="CanDelete">The caller wrote it, or can edit the simulation.</param>
    /// <param name="Hidden">A moderator hid it: only its author still gets it.</param>
    public sealed record CommentResponse(
        Guid Id, ProfileSummary? Author, string Text, int? Step, DateTime CreatedAt, bool Mine, bool CanDelete, bool Hidden)
    {
        internal static CommentResponse From(CommentView view, bool editor) => new(
            view.Comment.Id, view.Author, view.Comment.Text, view.Comment.Step, view.Comment.CreatedAtUtc,
            view.Mine, view.Mine || editor, view.Comment.HiddenAtUtc is not null);
    }

    /// <param name="On"><c>draft</c>, <c>run</c> or <c>sweep</c>.</param>
    /// <param name="Simulation">Its name; null when the caller can't open it any more, such as after the secret link was switched off.</param>
    /// <param name="Url">The page within the app, or null as well.</param>
    public sealed record OwnCommentResponse(
        Guid Id, string On, string? Simulation, string? Url, string Text, int? Step, DateTime CreatedAt, bool Hidden)
    {
        internal static OwnCommentResponse From(OwnComment own) => new(
            own.Comment.Id, KindOf(own.Comment), own.Location?.Name, own.Location?.Url, own.Comment.Text, own.Comment.Step,
            own.Comment.CreatedAtUtc, own.Comment.HiddenAtUtc is not null);

        private static string KindOf(Comment comment) => comment.RunId is not null ? "run" : comment.SweepId is not null ? "sweep" : "draft";
    }
}
