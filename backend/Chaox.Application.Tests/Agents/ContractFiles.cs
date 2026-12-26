using System.Text.Json.Nodes;

namespace Chaox.Application.Tests.Agents;

/// <summary>The repository's MCP contract files (<c>shared/mcp/</c>), found from the test's output directory.</summary>
public static class ContractFiles
{
    public static string Root { get; } = FindRoot();

    public static JsonObject Tools() => JsonNode.Parse(File.ReadAllText(Path.Combine(Root, "shared", "mcp", "tools.json")))!.AsObject();

    /// <summary>shared/mcp/fixtures/&lt;tool&gt;.json: valid_inputs, invalid_inputs and outputs.</summary>
    public static JsonObject Fixture(string tool) =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(Root, "shared", "mcp", "fixtures", tool + ".json")))!.AsObject();

    private static string FindRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "shared", "mcp", "tools.json")))
                return dir.FullName;
        }
        throw new InvalidOperationException("shared/mcp/tools.json wasn't found above the test directory.");
    }
}
