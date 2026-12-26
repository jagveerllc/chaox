using Chaox.Infrastructure.Database;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Metadata;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// What is erased when Accounts deletes a person or a Team (docs/workspaces.md), checked
/// against the models without a database: every table, and every column that names a person, a workspace or another
/// row, or points at stored objects, is classified here with what becomes of it. A new table or such column fails
/// until it is classified, which means deciding how the erasers (<c>AccountEraser</c>, <c>TeamEraser</c>,
/// <c>WorkspaceContentEraser</c>) handle it; <see cref="Workspaces.ErasureResidueTests"/> then checks them against a
/// database.
/// </summary>
public class ErasureCoverageTests
{
    /// <summary>Each table, and what an account's or a team's deletion does with its rows.</summary>
    private static readonly Dictionary<string, string> Tables = new()
    {
        ["Users"] = "the person's row: deleted with the account (AccountEraser)",
        ["AgentKeys"] = "API keys: the worker deletes a deleted person's or Team's itself, after the eraser",
        ["DeletedAccounts"] = "stays: it refuses a token from before",
        ["Workspaces"] = "the row stays, deleted, keeping Id, ExternalId, Slug and the revision; a Personal workspace deleted with its "
                         + "account loses its name",
        ["WorkspaceMembers"] = "the person's, and every membership of a deleted team: deleted",
        ["WorkspaceClaimStates"] = "the person's: deleted",
        ["ComputeReviews"] = "short-lived receipts deleted with their account or simulation, including team proposals",
        ["Simulations"] = "a deleted workspace's: erased (SimulationDeletion), also those in its Deleted list; a surviving team's stay, with who made them",
        ["SimulationVersions"] = "with their simulation",
        ["SimulationDataFiles"] = "with their version; their objects (simulations/{id}/data/) under the simulation's data lock",
        ["Runs"] = "a deleted workspace's: stopped, settled, then deleted with runs/{id}/ (RunDeletion)",
        ["Sweeps"] = "a deleted workspace's: deleted with sweeps/{id}/ (SweepOperations)",
        ["SweepResults"] = "with their sweep",
        ["SweepDataFiles"] = "with their sweep; referenced bytes go with the last reference or simulation",
        ["SecretLinks"] = "off as soon as their workspace is deleted, else with their simulation, run, sweep or class",
        ["Classes"] = "deleted as soon as their workspace is, else with their simulation; a surviving team's stay, with who made them",
        ["EndNotices"] = "deleted with the account that asked, their run or sweep, or once the email is sent",
        ["Comments"] = "with their author's account, also in surviving teams, and with their simulation, run or sweep",
        ["CommentNotices"] = "with the account of whom they tell, and with their comment",
        ["RunLlmUsages"] = "with their run once settled (RunDeletion); what a deleted workspace's runs left: released and deleted "
                           + "(WorkspaceContentEraser)",
        ["UsageSettlements"] = "stay until Accounts has taken the charge, then deleted",
        ["Profiles"] = "this instance's copy: the person's, Team's or agent's goes when Accounts' list of changes says so",
        ["ProfileRelations"] = "follows and blocks: they go with either of the two profiles",
        ["WorkspaceAddresses"] = "which workspace an address leads to: the worker deletes a deleted person's itself, after AccountEraser",
        ["PlanEnds"] = "when to ask Accounts for a person's plan again: the worker deletes a deleted person's itself, after AccountEraser",
        ["DownloadUsage"] = "a deleted workspace's months: deleted (WorkspaceContentEraser)",
        ["FeedCursors"] = "how far Accounts' lists were read: names nobody",
    };

    /// <summary>
    /// Each column that names a person, a workspace, another row or a stored object (see <see cref="IsKeyed"/>), and what
    /// becomes of an erased person's or workspace's value in it.
    /// </summary>
    private static readonly Dictionary<string, string> KeyedColumns = new()
    {
        ["Users.Sub"] = "deleted with the row",
        ["AgentKeys.Subject"] = "deleted by the worker with the account",
        ["AgentKeys.WorkspaceId"] = "deleted by the worker with the person or the Team",
        ["DeletedAccounts.Subject"] = "kept: it refuses a token from before",
        ["DeletedAccounts.EventId"] = "kept: which entry of Accounts' list it was",
        ["Workspaces.ExternalId"] = "kept: Accounts' ID of the deleted workspace",
        ["WorkspaceMembers.WorkspaceId"] = "deleted",
        ["WorkspaceMembers.UserId"] = "deleted",
        ["WorkspaceClaimStates.UserId"] = "deleted",
        ["ComputeReviews.UserId"] = "deleted with the account",
        ["ComputeReviews.WorkspaceId"] = "deleted with the workspace's simulation",
        ["ComputeReviews.SimulationId"] = "deleted with the simulation",
        ["ComputeReviews.ClientId"] = "deleted with the approval",
        ["ComputeReviews.ConnectionId"] = "deleted with the approval",
        ["ComputeReviews.ResultId"] = "deleted with the approval, not a reference preventing run expiry",
        ["Simulations.WorkspaceId"] = "deleted with the workspace's content",
        ["Simulations.CreatedByUserId"] = "deleted with a deleted workspace's content; kept on a surviving team's",
        ["Simulations.ForkedFromId"] = "kept on a fork elsewhere: it resolves to nothing once the source is erased",
        ["Simulations.ThumbnailSha256"] = "its object simulations/{id}/thumbnail/ goes with the simulation",
        ["SimulationVersions.SimulationId"] = "deleted with the simulation",
        ["SimulationDataFiles.SimulationVersionId"] = "deleted with the version; its object goes once no version or sweep lists it",
        ["SimulationDataFiles.Sha256"] = "its object simulations/{id}/data/{sha256} goes with the simulation",
        ["Runs.WorkspaceId"] = "deleted with the workspace's content",
        ["Runs.CreatedByUserId"] = "deleted with a deleted workspace's content; kept on a surviving team's",
        ["Runs.SimulationId"] = "deleted with the simulation",
        ["Runs.SimulationVersionId"] = "deleted with the simulation",
        ["Runs.SweepId"] = "deleted with the sweep",
        ["Runs.OutputUri"] = "runs/{id}/ deleted before the record",
        ["Runs.CodeSha256"] = "deleted with the row",
        ["Runs.UsageReservationId"] = "settled before the run is deleted",
        ["Sweeps.WorkspaceId"] = "deleted with the workspace's content",
        ["Sweeps.CreatedByUserId"] = "deleted with a deleted workspace's content; kept on a surviving team's",
        ["Sweeps.SimulationId"] = "deleted with the simulation",
        ["Sweeps.SimulationVersionId"] = "deleted with the simulation",
        ["Sweeps.ResultsUri"] = "sweeps/{id}/ deleted before and after the record",
        ["Sweeps.CodeSha256"] = "deleted with the row",
        ["Sweeps.InputsSha256"] = "the manifest digest is deleted with the row",
        ["SweepDataFiles.SweepId"] = "deleted with the sweep",
        ["SweepDataFiles.Sha256"] = "shared object released under the simulation's data lock",
        ["SweepResults.SweepId"] = "deleted with the sweep",
        ["SweepResults.RunId"] = "deleted with the sweep",
        ["SecretLinks.SimulationId"] = "deleted with the simulation, or when its workspace is",
        ["SecretLinks.RunId"] = "deleted with the run",
        ["SecretLinks.SweepId"] = "deleted with the sweep",
        ["SecretLinks.ClassId"] = "deleted with the class: nobody opens the copies any more",
        ["Classes.SimulationId"] = "deleted with the simulation, or when its workspace is",
        ["Classes.VersionId"] = "deleted with the simulation",
        ["Classes.CreatedByUserId"] = "deleted with a deleted workspace's content; kept on a surviving team's",
        ["EndNotices.UserId"] = "deleted with the account",
        ["EndNotices.RunId"] = "deleted with the run",
        ["EndNotices.SweepId"] = "deleted with the sweep",
        ["Comments.SimulationId"] = "deleted with the simulation",
        ["Comments.RunId"] = "deleted with the run",
        ["Comments.SweepId"] = "deleted with the sweep",
        ["Comments.AuthorUserId"] = "deleted with the account",
        ["Comments.LinkId"] = "cleared when the link is switched off",
        ["CommentNotices.UserId"] = "deleted with the account",
        ["CommentNotices.CommentId"] = "deleted with the comment",
        ["RunLlmUsages.RunId"] = "deleted with the run",
        ["RunLlmUsages.WorkspaceId"] = "deleted with the run, or with the workspace's content",
        ["Profiles.Sub"] = "deleted with the profile",
        ["Profiles.Handle"] = "deleted with the profile; Accounts gives it to nobody else",
        ["Profiles.TeamId"] = "an agent's: deleted with the profile",
        ["ProfileRelations.SourceId"] = "deleted with the profile of either side",
        ["ProfileRelations.TargetId"] = "deleted with the profile of either side",
        ["WorkspaceAddresses.WorkspaceId"] = "Accounts' ID of the workspace: deleted with the row",
        ["WorkspaceAddresses.Subject"] = "kept by AccountEraser: the worker deletes the row itself",
        ["DownloadUsage.WorkspaceId"] = "Accounts' ID of the workspace: deleted with its content",
        ["PlanEnds.Subject"] = "kept by AccountEraser: the worker deletes the row itself",
        ["UsageSettlements.ReservationId"] = "only until Accounts has taken the charge, then deleted",
    };

    [Fact]
    public void EveryTable_IsClassified()
    {
        var tables = Model().Select(t => t.Table).Distinct().ToList();

        tables.Except(Tables.Keys).Should().BeEmpty(
            "a new table must be classified in ErasureCoverageTests.Tables, and the erasers made to handle it");
        Tables.Keys.Except(tables).Should().BeEmpty("a table that no longer exists is listed in ErasureCoverageTests.Tables");
    }

    [Fact]
    public void EveryColumnNamingAPersonAWorkspaceOrARow_IsClassified()
    {
        var keyed = Model().Where(c => IsKeyed(c.Column)).Select(c => $"{c.Table}.{c.Column}").Distinct().ToList();

        keyed.Except(KeyedColumns.Keys).Should().BeEmpty(
            "a new column naming a person, a workspace, a row or a stored object must be classified in " +
            "ErasureCoverageTests.KeyedColumns, and the erasers made to handle it");
        KeyedColumns.Keys.Except(keyed).Should().BeEmpty("a column that no longer exists is listed in ErasureCoverageTests.KeyedColumns");
    }

    /// <summary>
    /// A reference to a person, a workspace or another row (<c>…Id</c> other than the row's own <c>Id</c>), a
    /// person's identity (<c>Sub</c>, <c>Subject</c>, <c>Email</c>, <c>…Handle</c>) or a stored object (<c>…Uri</c>,
    /// <c>…Sha256</c>).
    /// </summary>
    private static bool IsKeyed(string column) =>
        (column.EndsWith("Id", StringComparison.Ordinal) && column != "Id")
        || column is "Sub" or "Subject" or "Email"
        || column.EndsWith("Handle", StringComparison.Ordinal)
        || column.EndsWith("Uri", StringComparison.Ordinal)
        || column.EndsWith("Sha256", StringComparison.Ordinal);

    private static List<(string Table, string Column)> Model()
    {
        using var context = MigrationModelTests.CreateDesignTimeContext();
        return context.GetService<IDesignTimeModel>().Model.GetRelationalModel().Tables
            .SelectMany(table => table.Columns.Select(column => (table.Name, column.Name))).ToList();
    }
}
