using Chaox.Application.Authorization;
using Chaox.Domain;
using Chaox.Domain.Comments;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.Comments;

/// <summary>The comments on a draft, a run or a sweep, newest first.</summary>
public sealed record ListCommentsQuery(CommentTarget Target, Guid? UserId, string? Cursor = null, int? Limit = null)
    : IRequest<CommentList>;

/// <param name="Editor">Whether the reader may delete all of them.</param>
public sealed record CommentList(ListPage<CommentView> Page, bool Editor);

public sealed class ListCommentsQueryHandler(ICommentRepository comments, CommentAccess access) : IRequestHandler<ListCommentsQuery, CommentList>
{
    public async Task<CommentList> Handle(ListCommentsQuery request, CancellationToken cancellationToken)
    {
        var reader = await access.RequireAsync(request.Target, request.UserId, cancellationToken);
        return new CommentList(
            await comments.ListAsync(reader.Place, request.UserId, reader.Editor, request.Cursor, request.Limit, cancellationToken), reader.Editor);
    }
}

/// <summary>Comments on a draft, a run or a sweep. The author's name is on it, so they need a handle first.</summary>
/// <param name="Step">The step of the run that the comment is about.</param>
public sealed record PostCommentCommand(CommentTarget Target, Guid UserId, string? Text, int? Step) : IRequest<CommentView>;

public sealed class PostCommentCommandValidator : AbstractValidator<PostCommentCommand>
{
    public PostCommentCommandValidator()
    {
        RuleFor(x => Comment.Clean(x.Text)).NotEmpty().MaximumLength(Comment.MaxLength).OverridePropertyName("text");
        RuleFor(x => x.Step).GreaterThanOrEqualTo(0);
        RuleFor(x => x.Step).Null().When(x => x.Target.Kind is not CommentTargetKind.Run).WithMessage("Only a run has steps.");
    }
}

public sealed class PostCommentCommandHandler(
    ICommentRepository comments, CommentAccess commentAccess, IAccessControlService access, IMakers makers, TimeProvider time)
    : IRequestHandler<PostCommentCommand, CommentView>
{
    public async Task<CommentView> Handle(PostCommentCommand request, CancellationToken cancellationToken)
    {
        var reader = await commentAccess.RequireAsync(request.Target, request.UserId, cancellationToken);
        // A link opens the page also with a block between them. It doesn't let them write there.
        if (reader.LinkId is not null && !await access.SeesMakerAsync(request.UserId, reader.Simulation, cancellationToken))
            throw new RuleException(403, "You can't comment here.");
        await makers.RequirePublicPersonAsync(request.UserId, cancellationToken);
        var comment = new Comment(reader.Place, request.UserId, reader.LinkId, request.Text!, request.Step, time.GetUtcNow().UtcDateTime);
        await comments.AddAsync(comment, reader.MakerId, cancellationToken);
        return await comments.ViewAsync(comment, request.UserId, cancellationToken);
    }
}

/// <summary>
/// Deletes a comment for good. Its author always may, also when they can't open what it is about any more, and so may whoever
/// can edit the simulation.
/// </summary>
public sealed record DeleteCommentCommand(Guid UserId, Guid CommentId) : IRequest;

public sealed class DeleteCommentCommandHandler(ICommentRepository comments, ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<DeleteCommentCommand>
{
    public async Task Handle(DeleteCommentCommand request, CancellationToken cancellationToken)
    {
        var comment = await comments.FindAsync(request.CommentId, cancellationToken) ?? throw new RuleException(404);
        if (comment.AuthorUserId != request.UserId)
            await ContentAccess.RequireSimulationAsync(
                simulations, access, request.UserId, comment.SimulationId, WorkspacePermission.EditContent, cancellationToken);
        await comments.DeleteAsync(comment, cancellationToken);
    }
}

/// <summary>Everything that a person commented, newest first, for the page where they can delete it.</summary>
public sealed record ListOwnCommentsQuery(Guid UserId, string? Cursor = null, int? Limit = null) : IRequest<ListPage<OwnComment>>;

public sealed class ListOwnCommentsQueryHandler(ICommentRepository comments) : IRequestHandler<ListOwnCommentsQuery, ListPage<OwnComment>>
{
    public Task<ListPage<OwnComment>> Handle(ListOwnCommentsQuery request, CancellationToken cancellationToken)
    {
        return comments.ListByAuthorAsync(request.UserId, request.Cursor, request.Limit, cancellationToken);
    }
}
