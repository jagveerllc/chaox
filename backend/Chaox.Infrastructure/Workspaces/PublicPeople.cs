using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Runtime.Profiles;

namespace Chaox.Infrastructure.Workspaces;

/// <summary>Who has a page in this app: whoever published a simulation for everyone. A secret link gives nobody a page.</summary>
public sealed class PublicPeople(ChaoxDbContext db) : IPublicProfiles
{
    public IQueryable<string> Ids => db.Workspaces
        .Where(w => w.DeletedAtUtc == null && db.Simulations.Any(s =>
            s.WorkspaceId == w.Id && s.IsPublic && s.HiddenAtUtc == null && s.Versions.Any(v => v.IsPublished)))
        .Select(w => w.ExternalId);

    public IQueryable<TeamMember> Members =>
        from member in db.WorkspaceMembers
        join team in db.Workspaces on member.WorkspaceId equals team.Id
        where team.Kind == WorkspaceKind.Team && team.DeletedAtUtc == null
        join own in db.WorkspaceMembers on member.UserId equals own.UserId
        join personal in db.Workspaces on own.WorkspaceId equals personal.Id
        where personal.Kind == WorkspaceKind.Personal
        select new TeamMember { ProfileId = personal.ExternalId, TeamId = team.ExternalId };
}
