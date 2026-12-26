using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Simulations.Commands;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

/// <summary>Publish notes: what a person (or an agent, with new_version) says changed in the version they lock.</summary>
public class VersionNotesTests
{
    private const string Source = "import chaox as cx\n\ndef setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

    [Theory]
    [InlineData(null, null)]
    [InlineData("", null)]
    [InlineData("  \r\n\t ", null)]
    [InlineData("Faster walkers.", "Faster walkers.")]
    [InlineData("  Faster walkers.\r\nn defaults to 10.\r", "Faster walkers.\nn defaults to 10.")]
    [InlineData("Tab\there\u0000, bell\u0007, escape\u001b[31m, DEL\u007f.", "Tab\there, bell, escape[31m, DEL.")]
    [InlineData("Emoji 🐦 and accents é stay.", "Emoji 🐦 and accents é stay.")]
    public void Notes_AreStoredAsPlainText(string? given, string? stored)
    {
        Assert.Equal(stored, SimulationVersion.NormalizeNotes(given));
    }

    [Fact]
    public void Notes_HaveALimit_CountedAsStored()
    {
        var most = new string('n', SimulationVersion.MaxNotesLength);
        Assert.True(SimulationVersion.NotesFit(most));
        Assert.True(SimulationVersion.NotesFit($"  {most}\r\n"), "what is stripped doesn't count");
        Assert.False(SimulationVersion.NotesFit(most + "n"));
        Assert.Throws<RuleException>(() => SimulationVersion.NormalizeNotes(most + "n"));
        Assert.True(SimulationVersion.NotesFit(null));
    }

    [Fact]
    public void Publishing_PutsTheNotesOnTheVersionItLocks()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "Walk", null, Source);
        var v1 = simulation.GetCurrentVersion();
        Assert.Null(v1.Notes);

        var v2 = simulation.CreateNewVersionFromCurrent("First cut.\r\n");
        var v3 = simulation.CreateNewVersionFromCurrent();

        Assert.True(v1.IsLocked);
        Assert.Equal("First cut.", v1.Notes);
        Assert.True(v2.IsLocked);
        Assert.Null(v2.Notes);
        Assert.False(v3.IsLocked);
        Assert.Null(v3.Notes);
        Assert.Throws<InvalidOperationException>(() => v1.Lock("Again"));
        Assert.Equal("First cut.", v1.Notes);
    }

    [Fact]
    public void PublishingWithTooLongNotes_ChangesNothing()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "Walk", null, Source);

        Assert.Throws<RuleException>(() => simulation.CreateNewVersionFromCurrent(new string('n', 2001)));

        Assert.Single(simulation.Versions);
        Assert.False(simulation.GetCurrentVersion().IsLocked);
    }

    [Fact]
    public void ASimulation_HasALimitedNumberOfVersions()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "Walk", null, Source);
        while (simulation.Versions.Count < Simulation.MaxVersions)
            simulation.CreateNewVersionFromCurrent();

        var refused = Assert.Throws<RuleException>(() => simulation.CreateNewVersionFromCurrent());

        Assert.Contains("500 versions", refused.Message);
        Assert.False(simulation.GetCurrentVersion().IsLocked, "the draft is still there to work on");
    }

    [Fact]
    public void ThePublishCommand_ChecksTheNotesLength()
    {
        var validator = new CreateSimulationVersionCommandValidator();
        Assert.True(validator.Validate(new CreateSimulationVersionCommand(Guid.NewGuid(), Guid.NewGuid())).IsValid);
        Assert.True(validator.Validate(new CreateSimulationVersionCommand(Guid.NewGuid(), Guid.NewGuid(), new string('n', 2000))).IsValid);

        var result = validator.Validate(new CreateSimulationVersionCommand(Guid.NewGuid(), Guid.NewGuid(), new string('n', 2001)));

        Assert.False(result.IsValid);
        Assert.Equal("Notes may be at most 2000 characters.", Assert.Single(result.Errors).ErrorMessage);
    }

    [Fact]
    public void ToolText_ListsTheNotes_NewestFirst()
    {
        var versions = new JsonArray(
            new JsonObject { ["version"] = 1, ["notes"] = "First cut." },
            new JsonObject { ["version"] = 2, ["notes"] = null },
            new JsonObject { ["version"] = 3, ["notes"] = "Faster.\nn defaults to 10." },
            new JsonObject { ["version"] = 4, ["notes"] = null });

        Assert.Equal(
            "Version notes (newest first):\n  v3: Faster.\n    n defaults to 10.\n  v1: First cut.\n",
            ToolText.VersionNotes(versions));
        Assert.Equal("", ToolText.VersionNotes(new JsonArray(new JsonObject { ["version"] = 1, ["notes"] = null })));
    }

    [Fact]
    public void ToolText_CutsLongNotes()
    {
        var versions = new JsonArray(Enumerable.Range(1, 10)
            .Select(n => (JsonNode?)new JsonObject { ["version"] = n, ["notes"] = new string('n', 1000) }).ToArray());

        var text = ToolText.VersionNotes(versions);

        Assert.True(text.Length <= ToolText.MaxVersionNotesText, $"{text.Length} characters");
        Assert.EndsWith("… (cut short; the structured result has the rest)\n", text);
    }
}
