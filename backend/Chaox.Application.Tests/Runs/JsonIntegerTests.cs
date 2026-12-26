using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Jagveer.Platform.Contracts.Problems;
using Xunit;

namespace Chaox.Application.Tests.Runs;

public sealed class JsonIntegerTests
{
    [Theory]
    [InlineData("12")]
    [InlineData("12.0")]
    [InlineData("1.2e1")]
    public void WholeNumbersCanUseDecimalNotation(string text)
    {
        Assert.Equal(12, JsonInteger.Int32(JsonNode.Parse(text)));
        Assert.Equal(12L, JsonInteger.Int64(JsonNode.Parse(text)));
    }

    [Fact]
    public void RejectFractionsStringsAndOverflow()
    {
        Assert.Throws<RuleException>(() => JsonInteger.Int32(JsonNode.Parse("1.2")));
        Assert.Throws<RuleException>(() => JsonInteger.Int32(JsonNode.Parse("1e-50")));
        Assert.Throws<RuleException>(() => JsonInteger.Int64(JsonNode.Parse("1.00000000000000000000000000001")));
        Assert.Throws<RuleException>(() => JsonInteger.Int32(JsonValue.Create("12")));
        Assert.Throws<RuleException>(() => JsonInteger.Int32(JsonNode.Parse("2147483648")));
        Assert.Throws<RuleException>(() => JsonInteger.Int64(JsonNode.Parse("9223372036854775808")));
    }
}
