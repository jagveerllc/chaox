using Chaox.Domain.Simulations;

namespace Chaox.Domain.Comments;

/// <summary>
/// What a person wrote about a simulation's draft, or about one of its runs or sweeps. It belongs to that thing: who can open
/// it reads the comment. It is never changed, only deleted.
/// </summary>
public sealed class Comment : IListed
{
    public const int MaxLength = 1000;

    private Comment()
    {
    }

    public Comment(CommentPlace place, Guid authorUserId, Guid? linkId, string text, int? step, DateTime now)
    {
        Id = Guid.CreateVersion7();
        (SimulationId, RunId, SweepId) = place;
        AuthorUserId = authorUserId;
        LinkId = linkId;
        Text = Clean(text);
        Step = step;
        CreatedAtUtc = now;
    }

    public Guid Id { get; private set; }
    public Guid SimulationId { get; private set; }

    /// <summary>The run it is about. A comment with neither a run nor a sweep is about the draft.</summary>
    public Guid? RunId { get; private set; }

    /// <summary>The sweep it is about.</summary>
    public Guid? SweepId { get; private set; }

    public Guid AuthorUserId { get; private set; }

    /// <summary>
    /// The secret link that let the author in, while it works. Null for a member of the workspace, and once it was switched off:
    /// the author then can't open what they wrote about.
    /// </summary>
    public Guid? LinkId { get; private set; }

    /// <summary>Plain text of up to <see cref="MaxLength"/> characters, with line breaks.</summary>
    public string Text { get; private set; } = string.Empty;

    /// <summary>The step of the run that it points to.</summary>
    public int? Step { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>When a moderator hid it from everyone but its author.</summary>
    public DateTime? HiddenAtUtc { get; private set; }

    public CommentPlace Place => new(SimulationId, RunId, SweepId);

    public void Hide(DateTime? atUtc) => HiddenAtUtc = atUtc;

    /// <summary>The text as it is stored: line breaks are the only control characters.</summary>
    public static string Clean(string? text) =>
        new string((text ?? string.Empty).Replace("\r\n", "\n").Replace('\r', '\n').Where(c => c == '\n' || !char.IsControl(c)).ToArray()).Trim();
}

/// <summary>What comments are about: a simulation's draft, or one of its runs or sweeps.</summary>
public sealed record CommentPlace(Guid SimulationId, Guid? RunId = null, Guid? SweepId = null)
{
    public static CommentPlace Of(SecretLink link) => new(link.SimulationId, link.RunId, link.SweepId);
}

/// <summary>Tells a person about a comment, until they opened it. It goes with the comment.</summary>
public sealed class CommentNotice
{
    private CommentNotice()
    {
    }

    public CommentNotice(Guid userId, Guid commentId)
    {
        UserId = userId;
        CommentId = commentId;
    }

    public Guid UserId { get; private set; }
    public Guid CommentId { get; private set; }
    public DateTime? ReadAtUtc { get; private set; }

    public void Read(DateTime now) => ReadAtUtc ??= now;
}
