using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Jagveer.Platform.Runtime.Tools;
using Xunit;

namespace Chaox.Application.Tests.Agents;

/// <summary>
/// The contract's schemas against its own fixtures (<c>shared/mcp/fixtures/</c>): every valid input fits, no invalid one
/// does, and every fixture output fits the tool's <c>outputSchema</c>. Nothing the schemas say is left unchecked.
/// </summary>
public sealed class ToolContractTests
{
    private static readonly JsonObject Contract = ContractFiles.Tools();

    public static TheoryData<string> Tools() =>
        new(Contract["tools"]!.AsArray().Select(t => (string)t!["name"]!));

    private static JsonElement Schema(string tool, string which) =>
        Element(Contract["tools"]!.AsArray().Single(t => (string)t!["name"]! == tool)![which]);

    private static JsonElement Element(JsonNode? node) => JsonSerializer.SerializeToElement(node);

    [Theory]
    [MemberData(nameof(Tools))]
    public void FixtureInputs_PassOrFailAsTheContractSays(string tool)
    {
        var schema = Schema(tool, "inputSchema");
        var fixture = ContractFiles.Fixture(tool);

        foreach (var valid in fixture["valid_inputs"]!.AsArray())
            Assert.True(ToolSchema.FindError(Element(valid), schema) is null,
                $"{tool}: {valid!.ToJsonString()} should be valid: {ToolSchema.FindError(Element(valid), schema)}");
        foreach (var invalid in fixture["invalid_inputs"]!.AsArray())
            Assert.True(ToolSchema.FindError(Element(invalid), schema) is not null, $"{tool}: {invalid!.ToJsonString()} should be invalid");
    }

    [Theory]
    [MemberData(nameof(Tools))]
    public void FixtureOutputs_MatchTheOutputSchema(string tool)
    {
        var schema = Schema(tool, "outputSchema");
        foreach (var output in ContractFiles.Fixture(tool)["outputs"]!.AsArray())
            Assert.Null(ToolSchema.FindError(Element(output), schema));
    }

    [Theory]
    [MemberData(nameof(Tools))]
    public void EveryKeywordTheContractUses_IsChecked(string tool)
    {
        Assert.Empty(ToolSchema.FindUnchecked(Schema(tool, "inputSchema")));
        Assert.Empty(ToolSchema.FindUnchecked(Schema(tool, "outputSchema")));
    }
}
