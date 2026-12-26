using Chaox.Domain.Workspaces;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Workspaces;

public class WorkspaceModelTests
{
    // ---- Slugs (lowercase [a-z0-9-], 3 to 40) -------------------------------------------------

    [Theory]
    [InlineData("acme")]
    [InlineData("a-b")]
    [InlineData("0123456789012345678901234567890123456789")]
    [InlineData("-x-")]
    public void Slug_Valid(string slug) => WorkspaceSlug.IsValid(slug).Should().BeTrue();

    [Theory]
    [InlineData(null)]
    [InlineData("ab")]
    [InlineData("Acme")]
    [InlineData("a_b")]
    [InlineData("acme inc")]
    [InlineData("01234567890123456789012345678901234567890")]
    public void Slug_Invalid(string? slug) => WorkspaceSlug.IsValid(slug).Should().BeFalse();

    // ---- Roles ------------------------------------------------------------------------------

    [Theory]
    [InlineData(WorkspaceRole.Viewer, false)]
    [InlineData(WorkspaceRole.Member, true)]
    [InlineData(WorkspaceRole.Admin, true)]
    [InlineData(WorkspaceRole.Owner, true)]
    public void EveryoneButViewers_EditsContent(WorkspaceRole role, bool edit) =>
        WorkspacePermissions.CanEditContent(role).Should().Be(edit);

    // ---- Entities ----------------------------------------------------------------------------

    [Fact]
    public void AnOlderRevision_IsNotApplied_AndTheSameOrANewerOneIs()
    {
        var workspace = new Workspace("ws_1", WorkspaceKind.Team, "Acme", "acme", "old plan", revision: 5);

        workspace.Takes(4).Should().BeFalse();
        workspace.Update(WorkspaceKind.Team, "Acme", "acme", "plan of the new catalog", 5);
        workspace.Plan.Should().Be("plan of the new catalog", "a server of Accounts can still have the old catalog when it says the new revision");
        workspace.Update(WorkspaceKind.Team, "Acme Inc", "acme-inc", "new plan", 6);

        (workspace.Name, workspace.Slug, workspace.Plan, workspace.Revision).Should().Be(("Acme Inc", "acme-inc", "new plan", 6L));
        workspace.Invoking(w => w.Update(WorkspaceKind.Team, "Acme", "acme", "old plan", 5)).Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public void ADeletedTeam_ComesBackOnlyWithANewerRevision()
    {
        var workspace = new Workspace("ws_1", WorkspaceKind.Team, "Acme", "acme", revision: 5);

        workspace.MarkDeleted(8, DateTime.UtcNow);
        workspace.MarkErased(DateTime.UtcNow);

        workspace.IsDeleted.Should().BeTrue();
        workspace.Takes(8).Should().BeFalse("a token from before the deletion");
        workspace.Update(WorkspaceKind.Team, "Acme", "acme", null, 9);
        workspace.IsDeleted.Should().BeFalse();
        workspace.ErasedAtUtc.Should().BeNull();
    }

    [Fact]
    public void AnAsideSlug_IsValid_AndTheWorkspacesOwn_HoweverLongItsSlugIs()
    {
        var workspace = new Workspace("ws_1", WorkspaceKind.Team, "Acme", new string('a', WorkspaceSlug.MaxLength));

        workspace.MoveAside();

        workspace.Slug.Should().HaveLength(WorkspaceSlug.MaxLength).And.EndWith("-" + workspace.Id.ToString("N")[..8]);
    }
}
