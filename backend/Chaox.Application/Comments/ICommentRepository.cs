using Chaox.Domain;
using Chaox.Domain.Comments;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;

namespace Chaox.Application.Comments;

/// <param name="Author">Without a handle when they have no page here, so that a link to them doesn't say so.</param>
/// <param name="Mine">The reader wrote it.</param>
public sealed record CommentView(Comment Comment, ProfileSummary? Author, bool Mine);

/// <summary>Where a comment is, for someone who can open it.</summary>
/// <param name="Name">The simulation's name.</param>
/// <param name="Url">The page within the app.</param>
/// <param name="Class">The class through which they open it.</param>
public sealed record CommentLocation(string Name, string Url, string? Class = null);

/// <summary>A comment that its reader wrote.</summary>
/// <param name="Location">Null when they can't open it any more, such as after its secret link was switched off.</param>
public sealed record OwnComment(Comment Comment, CommentLocation? Location);

/// <summary>A comment that a person is told about.</summary>
/// <param name="TheirWork">They made what it is about. Else they commented there too.</param>
public sealed record CommentNews(Comment Comment, ProfileSummary Author, CommentLocation Location, bool TheirWork, DateTime? ReadAtUtc);

public interface ICommentRepository
{
    /// <summary>Check the same author, block and moderation rules used by the conversation before copying a report.</summary>
    Task<bool> CanReportAsync(Guid id, Guid? readerId, bool editor, CancellationToken cancellationToken);

    Task<Comment?> FindAsync(Guid id, CancellationToken cancellationToken = default);

    /// <summary>
    /// What a reader (null: a visitor) sees, newest first: their own comments, and those that no moderator hid by people whom
    /// they see. An editor also sees those of people with a block between them, because nobody else may be there to delete them.
    /// </summary>
    Task<ListPage<CommentView>> ListAsync(
        CommentPlace place, Guid? readerId, bool editor, string? cursor, int? limit, CancellationToken cancellationToken = default);

    Task<CommentView> ViewAsync(Comment comment, Guid readerId, CancellationToken cancellationToken = default);

    /// <summary>Everything that a person wrote, newest first.</summary>
    Task<ListPage<OwnComment>> ListByAuthorAsync(Guid authorId, string? cursor, int? limit, CancellationToken cancellationToken = default);

    /// <summary>
    /// Adds it, and tells whoever made what it is about, those who commented there before, and for a copy in a class whoever made
    /// the class.
    /// </summary>
    Task AddAsync(Comment comment, Guid makerId, CancellationToken cancellationToken = default);

    Task DeleteAsync(Comment comment, CancellationToken cancellationToken = default);

    /// <summary>The comments that a person is told about, newest first, without those they can't see or open now.</summary>
    Task<ListPage<CommentNews>> ListNewsAsync(
        Guid userId, bool unread, string? cursor, int? limit, CancellationToken cancellationToken = default);

    /// <summary>How many of them are unread and came after <paramref name="sinceUtc"/>, up to 100.</summary>
    Task<int> CountNewsAsync(Guid userId, DateTime? sinceUtc, CancellationToken cancellationToken = default);

    /// <summary>Marks these read, or all of them.</summary>
    Task ReadNewsAsync(Guid userId, IReadOnlyCollection<Guid>? commentIds, DateTime now, CancellationToken cancellationToken = default);

    /// <summary>Everyone with an unread one that came in this time, with the time of the newest.</summary>
    Task<IReadOnlyList<UnreadNews>> ListUnreadAsync(DateTime fromUtc, DateTime toUtc, CancellationToken cancellationToken = default);
}

public sealed record UnreadNews(string Sub, DateTime LatestAtUtc, DateTime? SeenAtUtc, DateTime? MailedAtUtc);
