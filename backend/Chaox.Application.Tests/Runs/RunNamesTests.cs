using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Queries;
using Chaox.Application.Tests.TestSupport;
using Chaox.Domain.Runs;
using Jagveer.Platform.Contracts.Problems;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// A run's name and note (<see cref="Run.Describe"/>, <see cref="UpdateRunCommandValidator"/>) and the run lists'
/// filters (<see cref="RunListRequestValidator"/>, <see cref="RunListFilters"/>).
/// </summary>
public sealed class RunNamesTests
{
    private readonly TestWorkspace _workspace = new();

    [Fact]
    public void Describe_Trims_AndEmptyRemoves()
    {
        var run = _workspace.Run();

        Assert.True(run.Describe("  Baseline ", "\n note \n"));
        Assert.Equal("Baseline", run.Name);
        Assert.Equal("note", run.Note);
        Assert.False(run.Describe("Baseline", "note"), "nothing changed");
        Assert.True(run.Describe("", null));
        Assert.Null(run.Name);
        Assert.Null(run.Note);
    }

    [Fact]
    public void Describe_KeepsWhatItIsntAskedToSet()
    {
        var run = _workspace.Run();
        run.Describe("Baseline", "First");

        Assert.True(run.Describe(null, "Second", setName: false));
        Assert.Equal("Baseline", run.Name);
        Assert.Equal("Second", run.Note);
        Assert.False(run.Describe("ignored", "ignored", setName: false, setNote: false));
        Assert.Equal("Baseline", run.Name);
    }

    [Fact]
    public void Describe_RefusesWhatIsTooLong_AfterTrimming()
    {
        var run = _workspace.Run();

        run.Describe($"  {new string('n', Run.MaxNameLength)}  ", new string('x', Run.MaxNoteLength));
        Assert.Throws<ArgumentException>(() => run.Describe(new string('n', Run.MaxNameLength + 1), null));
        Assert.Throws<ArgumentException>(() => run.Describe(null, new string('x', Run.MaxNoteLength + 1)));
    }

    [Theory]
    [InlineData("Baseline", "Line one\nline two\ttabbed\r\n", true)]
    [InlineData(null, null, true)]
    [InlineData("Line one\nline two", null, false)]
    [InlineData("Tab\there", null, false)]
    [InlineData(null, "bell\u0007", false)]
    public void TheValidator_AllowsOneLineNames_AndNotesWithLineBreaks(string? name, string? note, bool valid)
    {
        var result = new UpdateRunCommandValidator().Validate(new UpdateRunCommand(Guid.NewGuid(), Guid.NewGuid(), name, note));

        Assert.Equal(valid, result.IsValid);
    }

    [Fact]
    public void TheValidator_CountsLengthsAfterTrimming()
    {
        var validator = new UpdateRunCommandValidator();
        var name = new string('n', Run.MaxNameLength);

        Assert.True(validator.Validate(new UpdateRunCommand(Guid.NewGuid(), Guid.NewGuid(), $" {name} ", null)).IsValid);
        var refused = validator.Validate(new UpdateRunCommand(Guid.NewGuid(), Guid.NewGuid(), name + "n", null));
        Assert.Equal("name", Assert.Single(refused.Errors).PropertyName);
    }

    [Fact]
    public void ListFilters_ParseWireNames_AndDropBlanks()
    {
        var query = new ListRunsQuery(null, Guid.NewGuid(), Statuses: ["completed", "TIME_LIMIT", "completed"], Kinds: ["browser"],
            Origins: ["mcp", "ai"], Search: "  base  ");

        Assert.True(new ListRunsQueryValidator().Validate(query).IsValid);
        var filter = RunListFilters.From(query);
        Assert.Equal([RunStatus.Completed, RunStatus.TimeLimit], filter.Statuses!.Order());
        Assert.Equal([RunKind.Browser], filter.Kinds!);
        Assert.Equal([RunOrigin.Mcp, RunOrigin.Ai], filter.Origins!.Order());
        Assert.Equal("base", filter.Search);
        Assert.True(RunListFilters.From(new ListRunsQuery(null, Guid.NewGuid(), Search: "   ")).IsEmpty);
    }

    [Theory]
    [InlineData("status", "done")]
    [InlineData("kind", "server")]
    [InlineData("origin", "api")]
    public void ListFilters_RefuseUnknownValues_NamingTheParameter(string parameter, string value)
    {
        var query = new ListWorkspaceRunsQuery(Guid.NewGuid(), "lab", false,
            Statuses: parameter == "status" ? [value] : null,
            Kinds: parameter == "kind" ? [value] : null,
            Origins: parameter == "origin" ? [value] : null);

        var result = new ListWorkspaceRunsQueryValidator().Validate(query);

        Assert.StartsWith(parameter, Assert.Single(result.Errors).PropertyName);
    }
}
