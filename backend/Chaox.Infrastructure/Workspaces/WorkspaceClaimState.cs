namespace Chaox.Infrastructure.Workspaces;

/// <summary>
/// When the list that a person's memberships are from was made, so that an older one (a token still in flight after a
/// refresh) never undoes a newer one.
/// </summary>
public class WorkspaceClaimState
{
    public Guid UserId { get; private set; }
    public DateTime ClaimIssuedAtUtc { get; private set; }

    private WorkspaceClaimState() { } // For EF Core

    public WorkspaceClaimState(Guid userId, DateTime claimIssuedAtUtc)
    {
        UserId = userId;
        ClaimIssuedAtUtc = claimIssuedAtUtc;
    }

    /// <returns>False when the stored list is newer.</returns>
    public bool TryAdvance(DateTime claimIssuedAtUtc)
    {
        if (claimIssuedAtUtc < ClaimIssuedAtUtc)
            return false;
        ClaimIssuedAtUtc = claimIssuedAtUtc;
        return true;
    }
}
