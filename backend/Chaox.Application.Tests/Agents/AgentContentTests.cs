using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Simulations.Queries;
using Xunit;

namespace Chaox.Application.Tests.Agents;

/// <summary>
/// What the backend embeds for agents: the contract as it is in <c>shared/mcp/tools.json</c>, the guide split into the
/// contract's topics, the examples and the runtime version. Fails when the guide and the contract drift apart.
/// </summary>
public sealed class AgentContentTests
{
    private static readonly AgentContent Content = new();

    [Fact]
    public void TheEmbeddedContract_IsTheRepositorysToolsJson()
    {
        Assert.True(JsonNode.DeepEquals(ContractFiles.Tools(), Content.Contract));
        Assert.Equal(
            ["get_guide", "search_examples", "check_simulation", "run_simulation", "get_run", "get_run_data", "compare_runs", "inspect_metric",
             "save_simulation", "list_simulations", "get_simulation", "sweep", "get_sweep", "cancel_sweep", "put_data_file", "get_data_file",
             "delete_data_file"],
            Content.Tools.Select(t => (string)t["name"]!).ToArray());
        Assert.False(string.IsNullOrWhiteSpace(Content.Instructions));
    }

    [Fact]
    public void EveryTopicTheContractNames_IsASectionOfTheGuide()
    {
        var topics = ContractFiles.Tools()["guide"]!["topics"]!.AsObject();
        foreach (var (topic, heading) in topics)
        {
            var text = Content.Topic(topic);
            Assert.NotNull(text);
            Assert.StartsWith($"## {(string)heading!}\n", text);
            Assert.DoesNotContain("\n## ", text!.TrimEnd());
        }

        Assert.Equal(Content.Guide, Content.Topic(AgentContent.OverviewTopic));
        Assert.StartsWith("# ", Content.Guide);
        var inputTopics = Content.Tool("get_guide")!["inputSchema"]!["properties"]!["topic"]!["enum"]!.AsArray()
            .Select(t => (string)t!).ToHashSet();
        Assert.Equal(inputTopics, Content.Topics.ToHashSet());
    }

    [Fact]
    public void Sections_RunFromAHeadingToTheNext_IgnoringFencedCode()
    {
        var sections = AgentContent.Sections("# Title\n\nIntro\n\n## One\n\nA\n\n```text\n## not a heading\n```\n\n## Two\nB\n");

        Assert.Equal(["One", "Two"], sections.Keys.ToArray());
        Assert.Equal("## One\n\nA\n\n```text\n## not a heading\n```\n", sections["One"]);
        Assert.Equal("## Two\nB\n", sections["Two"]);
    }

    [Fact]
    public void Examples_AreEveryRuntimeExample_WithDocstringTitleAndSupportedImports()
    {
        var files = Directory.GetFiles(Path.Combine(ContractFiles.Root, "runtime", "examples"), "*.py")
            .Select(Path.GetFileNameWithoutExtension).Order(StringComparer.Ordinal).ToArray();
        Assert.Equal(files, Content.Examples.Select(e => e.Id).ToArray());

        var queue = Content.Examples.Single(e => e.Id == "bank_queue");
        Assert.Equal("Bank queue (M/M/c, SimPy)", queue.Title);
        Assert.StartsWith("Customers arrive at random", queue.Description);
        Assert.Equal(["numpy", "simpy"], queue.Packages);
        Assert.Contains("def setup(sim)", queue.Code);
        Assert.All(Content.Examples, e =>
        {
            Assert.False(string.IsNullOrWhiteSpace(e.Title));
            Assert.All(e.Packages, p => Assert.Contains(p, AgentContent.SupportedPackages));
        });
    }

    [Fact]
    public void Examples_CarryTheDataFilesTheyRead_FromRuntimeExamplesData()
    {
        var directory = Path.Combine(ContractFiles.Root, "runtime", "examples", "data");
        var migration = Content.Examples.Single(e => e.Id == "migration");
        Assert.Equal(["cities.csv"], migration.DataFiles.Select(f => f.Name));
        Assert.Equal(File.ReadAllBytes(Path.Combine(directory, "cities.csv")), migration.DataFiles[0].Content);
        // Every file there is some example's, and the examples that read none have none.
        Assert.Equal(Directory.GetFiles(directory).Select(Path.GetFileName).Order(StringComparer.Ordinal),
            Content.Examples.SelectMany(e => e.DataFiles).Select(f => f.Name).Distinct().Order(StringComparer.Ordinal));
        Assert.Empty(Content.Examples.Single(e => e.Id == "bank_queue").DataFiles);
    }

    [Fact]
    public async Task NewSimulationsStartFrom_TheExamplesThatNeedNoFilesAndNoModel_ByTitle()
    {
        var offered = await new ListExamplesQueryHandler(Content).Handle(new ListExamplesQuery(), CancellationToken.None);

        Assert.Equal(["llm_town_meeting", "migration"],
            Content.Examples.Except(offered).Select(e => e.Id).Order(StringComparer.Ordinal));
        Assert.Equal("bank_queue", offered[0].Id);
    }

    [Fact]
    public void ParseExample_FindsTheLiteralDataNames_ThatThereAreFilesFor()
    {
        var data = new Dictionary<string, byte[]> { ["a.csv"] = [1], ["b.npy"] = [2], ["c.json"] = [3] };
        var code = "import chaox as cx\nA = cx.data('a.csv')\ndef setup(sim):\n    sim.b = cx . data ( \"b.npy\" )\n" +
                   "    sim.a = cx.data(\"a.csv\")\n    sim.x = cx.data(\"missing.csv\")\n    name = 'c.json'\n    cx.data(name)\n";

        var example = AgentContent.ParseExample("x", code, data);

        Assert.Equal(["a.csv", "b.npy"], example.DataFiles.Select(f => f.Name));
        Assert.Empty(AgentContent.ParseExample("x", code).DataFiles);
    }

    [Fact]
    public void ExampleDataFiles_AreText_Base64_OrOnlyTheirSize()
    {
        static string Json(byte[] content) => ChaoxTools.ExampleDataFile(new ExampleDataFile("f", content)).ToJsonString();

        Assert.Equal("""{"name":"f","size":4,"text":"x\n1\n"}""", Json("x\n1\n"u8.ToArray()));
        Assert.Equal("""{"name":"f","size":8,"base64":"k05VTVBZAP8="}""", Json([0x93, (byte)'N', (byte)'U', (byte)'M', (byte)'P', (byte)'Y', 0, 0xff]));
        Assert.Equal("""{"name":"f","size":3,"base64":"YQBi"}""", Json("a\0b"u8.ToArray()));
        Assert.Equal($$"""{"name":"f","size":{{ChaoxTools.MaxExampleDataBytes + 1}}}""", Json(new byte[ChaoxTools.MaxExampleDataBytes + 1]));
    }

    [Fact]
    public void ParseExample_ReadsTheDocstringAndImports()
    {
        var example = AgentContent.ParseExample("x", "\"\"\"A title\n\nLine one\nline two.\n\"\"\"\nimport numpy as np, os\nfrom scipy.spatial import cKDTree\nimport networkx\nimport chaox as cx\n");

        Assert.Equal("A title", example.Title);
        Assert.Equal("Line one\nline two.", example.Description);
        Assert.Equal(["numpy", "scipy", "networkx"], example.Packages);

        var bare = AgentContent.ParseExample("bare", "import chaox as cx\n");
        Assert.Equal("bare", bare.Title);
        Assert.Equal(string.Empty, bare.Description);
        Assert.Empty(bare.Packages);
    }

    [Fact]
    public void TheRuntimeVersion_IsTheChaoxPackages()
    {
        var file = File.ReadAllText(Path.Combine(ContractFiles.Root, "runtime", "src", "chaox", "_version.py"));
        Assert.Contains($"__version__ = \"{Content.RuntimeVersion}\"", file);
    }
}
