using Jagveer.Platform.Runtime.Profiles;

namespace Chaox.Application.Authorization;

/// <summary>
/// Whose public work the simulations of a workspace are: the person's whose Personal workspace it is, or the Team's. Who sees
/// whom is the same in every app: not someone without a handle, whom a moderator hid, or with a block either way. Their
/// simulations go with them.
/// </summary>
public interface IMakers
{
    /// <summary>Those of these workspaces whose public work the user (null: a visitor) sees.</summary>
    Task<IReadOnlyDictionary<Guid, ProfileSummary>> FindAsync(
        IEnumerable<Guid> workspaceIds, Guid? userId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Before something of the workspace can be seen from outside. The exceptions are the answer: 409 <c>handle-needed</c>
    /// without a handle, 403 <c>profile-hidden</c> after a moderator's decision.
    /// </summary>
    Task RequirePublicAsync(Guid workspaceId, CancellationToken cancellationToken = default);

    /// <summary>The same before a person writes something that others read with their name on it.</summary>
    Task RequirePublicPersonAsync(Guid userId, CancellationToken cancellationToken = default);
}
