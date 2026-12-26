using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Runtime.Tools;

namespace Chaox.Application.Agents;

/// <summary>An example simulation from <c>runtime/examples/</c>, as <c>search_examples</c> returns it.</summary>
/// <param name="Id">The file name without <c>.py</c>.</param>
/// <param name="Title">The docstring's first line.</param>
/// <param name="Description">The rest of the docstring.</param>
/// <param name="Packages">The supported packages it imports, in <see cref="AgentContent.SupportedPackages"/> order.</param>
/// <param name="DataFiles">The data files it reads (C16), from <c>runtime/examples/data/</c>, in the order it names them.</param>
public sealed partial record Example(
    string Id, string Title, string Description, IReadOnlyList<string> Packages, string Code, IReadOnlyList<ExampleDataFile>? DataFiles = null)
{
    public IReadOnlyList<ExampleDataFile> DataFiles { get; init; } = DataFiles ?? [];

    /// <summary>Its code alone is enough to run it anywhere: it reads no data file and calls no language model.</summary>
    public bool RunsAlone => DataFiles.Count == 0 && !ModelCall().IsMatch(Code);

    /// <summary>A <c>cx.llm(</c> or <c>cx.llm_batch(</c> call, as <c>scripts/seed-demos.py</c> finds them.</summary>
    [GeneratedRegex("""\bcx\s*\.\s*llm(?:_batch)?\s*\(""")]
    private static partial Regex ModelCall();
}

/// <summary>A data file an example reads, with its bytes.</summary>
public sealed record ExampleDataFile(string Name, byte[] Content);

/// <summary>
/// What the agent surface serves, embedded at build time so it always matches the repository it was built from:
/// the MCP tool contract (<c>shared/mcp/tools.json</c>, C12), the runtime's guide (<c>runtime/src/chaox/guide.md</c>)
/// split into topics at its <c>##</c> headings, the examples (<c>runtime/examples/*.py</c>, with the data files they read
/// from <c>runtime/examples/data/</c>) and the runtime's version.
/// One instance per process (it is immutable).
/// </summary>
public sealed partial class AgentContent
{
    private const string ResourcePrefix = "Chaox.Agents.";
    private const string ExamplePrefix = ResourcePrefix + "examples.";
    private const string ExampleDataPrefix = ResourcePrefix + "example-data.";

    /// <summary>The packages Chaox supports besides the standard library (C7), as <c>search_examples</c> names them.</summary>
    public static IReadOnlyList<string> SupportedPackages => SimulationPackages.Supported;

    /// <summary>The <c>get_guide</c> topic for the whole guide.</summary>
    public const string OverviewTopic = "overview";

    private static readonly Lazy<AgentContent> Shared = new(() => new AgentContent());

    private readonly Dictionary<string, JsonObject> _tools;
    private readonly Dictionary<string, JsonElement> _inputs;
    private readonly Dictionary<string, string> _topics;

    public AgentContent() : this(typeof(AgentContent).Assembly)
    {
    }

    /// <summary>The process's one instance (the tool layer and the in-app agent's prompt read the same content).</summary>
    public static AgentContent Default => Shared.Value;

    internal AgentContent(Assembly assembly)
    {
        Contract = JsonNode.Parse(Read(assembly, ResourcePrefix + "tools.json"))!.AsObject();
        Guide = Read(assembly, ResourcePrefix + "guide.md").ReplaceLineEndings("\n");
        RuntimeVersion = VersionPattern().Match(Read(assembly, ResourcePrefix + "version.py")) is { Success: true } match
            ? match.Groups[1].Value
            : "0.0.0";

        Tools = Contract["tools"]!.AsArray().Select(t => t!.AsObject()).ToList();
        _tools = Tools.ToDictionary(t => (string)t["name"]!, StringComparer.Ordinal);
        _inputs = _tools.ToDictionary(t => t.Key, t => JsonSerializer.SerializeToElement(t.Value["inputSchema"]), StringComparer.Ordinal);
        Instructions = (string?)Contract["instructions"] ?? string.Empty;
        Resources = Contract["resources"]!.AsArray().Select(r => r!.AsObject()).ToList();

        var sections = Sections(Guide);
        _topics = new Dictionary<string, string>(StringComparer.Ordinal) { [OverviewTopic] = Guide };
        foreach (var (topic, heading) in Contract["guide"]!["topics"]!.AsObject())
        {
            if (sections.TryGetValue((string)heading!, out var text))
                _topics[topic] = text;
        }

        var data = assembly.GetManifestResourceNames()
            .Where(n => n.StartsWith(ExampleDataPrefix, StringComparison.Ordinal))
            .ToDictionary(n => n[ExampleDataPrefix.Length..], n => ReadBytes(assembly, n), StringComparer.Ordinal);
        Examples = assembly.GetManifestResourceNames()
            .Where(n => n.StartsWith(ExamplePrefix, StringComparison.Ordinal) && n.EndsWith(".py", StringComparison.Ordinal))
            .Order(StringComparer.Ordinal)
            .Select(n => ParseExample(n[ExamplePrefix.Length..^3], Read(assembly, n), data))
            .ToList();
    }

    /// <summary>The whole contract (<c>tools.json</c>).</summary>
    public JsonObject Contract { get; }

    /// <summary>Every tool as <c>tools/list</c> returns it, in the contract's order.</summary>
    public IReadOnlyList<JsonObject> Tools { get; }

    /// <summary>The server instructions <c>initialize</c> returns.</summary>
    public string Instructions { get; }

    /// <summary>The resources the contract lists (the player and the guide).</summary>
    public IReadOnlyList<JsonObject> Resources { get; }

    /// <summary>The whole guide, Markdown.</summary>
    public string Guide { get; }

    /// <summary>The <c>chaox</c> version the guide and examples are from.</summary>
    public string RuntimeVersion { get; }

    public IReadOnlyList<Example> Examples { get; }

    /// <summary>The topics <c>get_guide</c> knows: <see cref="OverviewTopic"/> and the contract's.</summary>
    public IReadOnlyCollection<string> Topics => _topics.Keys;

    public JsonObject? Tool(string name) => _tools.GetValueOrDefault(name);

    /// <summary>What a tool takes, to check a call against with <see cref="ToolSchema.FindError"/>.</summary>
    public JsonElement? InputSchema(string name) => _inputs.TryGetValue(name, out var schema) ? schema : null;

    /// <summary>A topic's text: from its <c>## </c> heading to the next one (the whole guide for the overview).</summary>
    public string? Topic(string topic) => _topics.GetValueOrDefault(topic);

    /// <summary>The guide's <c>## </c> sections by heading, each from its heading line to the next.</summary>
    public static Dictionary<string, string> Sections(string guide)
    {
        var sections = new Dictionary<string, string>(StringComparer.Ordinal);
        var lines = guide.Split('\n');
        string? heading = null;
        var text = new StringBuilder();
        var inFence = false;
        foreach (var line in lines)
        {
            if (line.StartsWith("```", StringComparison.Ordinal))
                inFence = !inFence;
            if (!inFence && line.StartsWith("## ", StringComparison.Ordinal))
            {
                if (heading is not null)
                    sections[heading] = text.ToString().TrimEnd() + "\n";
                heading = line[3..].Trim();
                text.Clear();
            }
            if (heading is not null)
                text.Append(line).Append('\n');
        }
        if (heading is not null)
            sections[heading] = text.ToString().TrimEnd() + "\n";
        return sections;
    }

    /// <param name="data">The data files there are, by name: those the code reads with a literal <c>cx.data("name")</c>
    /// become its <see cref="Example.DataFiles"/>.</param>
    public static Example ParseExample(string id, string code, IReadOnlyDictionary<string, byte[]>? data = null)
    {
        code = code.ReplaceLineEndings("\n");
        var title = id;
        var description = string.Empty;
        if (DocstringPattern().Match(code) is { Success: true } docstring)
        {
            var text = docstring.Groups[2].Value.Trim();
            var newline = text.IndexOf('\n');
            title = (newline < 0 ? text : text[..newline]).Trim();
            description = newline < 0 ? string.Empty : text[(newline + 1)..].Trim();
        }

        var files = DataCall().Matches(code)
            .Select(m => m.Groups[2].Value)
            .Distinct(StringComparer.Ordinal)
            .Where(name => data?.ContainsKey(name) == true)
            .Select(name => new ExampleDataFile(name, data![name]))
            .ToList();
        return new Example(id, title, description, SimulationPackages.FromSource(code), code, files);
    }

    private static byte[] ReadBytes(Assembly assembly, string name)
    {
        using var stream = assembly.GetManifestResourceStream(name)
                           ?? throw new InvalidOperationException($"The embedded resource {name} is missing.");
        using var copy = new MemoryStream();
        stream.CopyTo(copy);
        return copy.ToArray();
    }

    private static string Read(Assembly assembly, string name)
    {
        using var stream = assembly.GetManifestResourceStream(name)
                           ?? throw new InvalidOperationException($"The embedded resource {name} is missing.");
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return reader.ReadToEnd();
    }

    [GeneratedRegex("""^__version__\s*=\s*["']([^"']+)["']""", RegexOptions.Multiline)]
    private static partial Regex VersionPattern();

    /// <summary>A literal <c>cx.data("name")</c> (group 2 the name), as <c>scripts/seed-demos.py</c> finds them.</summary>
    [GeneratedRegex("""\bcx\s*\.\s*data\s*\(\s*r?(["'])([A-Za-z0-9][A-Za-z0-9._-]{0,99})\1\s*\)""")]
    private static partial Regex DataCall();

    /// <summary>The module docstring: the first statement, triple-quoted.</summary>
    [GeneratedRegex(""""\A\s*(?:#[^\n]*\n\s*)*[rRuU]?("""|''')(.*?)\1"""", RegexOptions.Singleline)]
    private static partial Regex DocstringPattern();
}
