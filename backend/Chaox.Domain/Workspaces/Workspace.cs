namespace Chaox.Domain.Workspaces;

/// <summary>
/// Owns content (simulations and their runs) and membership. A <see cref="WorkspaceKind.Personal"/> workspace belongs to
/// one account; a <see cref="WorkspaceKind.Team"/> has members with roles. Workspaces are made and managed in Accounts:
/// this is a copy of what a member's newest access token says.
/// </summary>
public class Workspace
{
    public const int MaxNameLength = 100;
    public const int MaxExternalIdLength = 64;

    public Guid Id { get; private set; }

    /// <summary>The workspace's id in Accounts (<c>ws_…</c>).</summary>
    public string ExternalId { get; private set; } = string.Empty;

    public string Slug { get; private set; } = string.Empty;
    public string Name { get; private set; } = string.Empty;
    public WorkspaceKind Kind { get; private set; }

    /// <summary>
    /// What the plan includes of this app, as <c>WorkspaceEntitlements.Serialize</c> writes it, for the work that has no
    /// token. Null when the workspace doesn't have the app.
    /// </summary>
    public string? Plan { get; private set; }

    /// <summary>The revision these fields are from. Accounts raises it with every change of the workspace.</summary>
    public long Revision { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }
    public DateTime UpdatedAtUtc { get; private set; }

    /// <summary>Set when Accounts deleted the workspace. It is hidden at once, then its content is erased.</summary>
    public DateTime? DeletedAtUtc { get; private set; }

    /// <summary>When a deleted team's content was erased.</summary>
    public DateTime? ErasedAtUtc { get; private set; }

    public bool IsPersonal => Kind == WorkspaceKind.Personal;
    public bool IsDeleted => DeletedAtUtc is not null;

    private Workspace() { } // For EF Core

    public Workspace(string externalId, WorkspaceKind kind, string name, string slug, string? plan = null, long revision = 1)
    {
        if (string.IsNullOrWhiteSpace(externalId) || externalId.Length > MaxExternalIdLength)
            throw new ArgumentException($"External id must be 1 to {MaxExternalIdLength} characters", nameof(externalId));

        Id = Guid.NewGuid();
        ExternalId = externalId;
        CreatedAtUtc = DateTime.UtcNow;
        Set(kind, name, slug, plan, revision);
    }

    /// <summary>
    /// Whether an entry of this <paramref name="revision"/> says what holds now. The same revision can bring another plan:
    /// while Accounts moves to a new catalog, one of its servers may still answer from the old one. A deleted workspace is
    /// back only when a newer entry lists it.
    /// </summary>
    public bool Takes(long revision) => revision > Revision || (revision == Revision && !IsDeleted);

    /// <summary>Takes what an entry says that <see cref="Takes"/> allows. No other workspace may hold the slug.</summary>
    public void Update(WorkspaceKind kind, string name, string slug, string? plan, long revision)
    {
        if (!Takes(revision))
            throw new InvalidOperationException($"Revision {revision} of workspace {ExternalId} is older than {Revision}.");
        if ((kind, name.Trim(), slug, plan, revision) == (Kind, Name, Slug, Plan, Revision))
            return;
        Set(kind, name, slug, plan, revision);
        DeletedAtUtc = null;
        ErasedAtUtc = null;
    }

    /// <summary>
    /// Leaves the address to another workspace, which Accounts gave it to. Until an entry says its own new one, it has the
    /// same with the start of the id behind it, so it is unique and still valid.
    /// </summary>
    public void MoveAside()
    {
        var suffix = "-" + Id.ToString("N")[..8];
        Slug = Slug[..Math.Min(Slug.Length, WorkspaceSlug.MaxLength - suffix.Length)] + suffix;
        UpdatedAtUtc = DateTime.UtcNow;
    }

    /// <summary>
    /// Accounts deleted the workspace. Remembers its last <paramref name="revision"/>, so that a token from before the
    /// deletion can't bring it back.
    /// </summary>
    public void MarkDeleted(long? revision, DateTime utcNow)
    {
        DeletedAtUtc ??= utcNow;
        Revision = Math.Max(Revision, revision ?? 0);
        UpdatedAtUtc = utcNow;
    }

    public void MarkErased(DateTime utcNow)
    {
        if (!IsDeleted)
            throw new InvalidOperationException("Only a deleted workspace can be marked erased.");
        ErasedAtUtc ??= utcNow;
    }

    private void Set(WorkspaceKind kind, string name, string slug, string? plan, long revision)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Trim().Length > MaxNameLength)
            throw new ArgumentException($"Workspace name must be 1 to {MaxNameLength} characters", nameof(name));
        Kind = kind;
        Name = name.Trim();
        Slug = WorkspaceSlug.IsValid(slug) ? slug : throw new ArgumentException($"'{slug}' is not a workspace slug", nameof(slug));
        Plan = plan;
        Revision = revision;
        UpdatedAtUtc = DateTime.UtcNow;
    }
}
