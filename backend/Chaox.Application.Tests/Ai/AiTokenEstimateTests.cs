using Chaox.Application.Usage;
using Jagveer.Platform.Runtime.Ai;
using Xunit;

namespace Chaox.Application.Tests.Ai;

public sealed class AiTokenEstimateTests
{
    [Theory]
    // Input, its cached part and output as reported.
    [InlineData(100L, 40L, 20L, 160L, 100, 40, 20)]
    // No cached part reported: none; a cached part past the input is the whole input.
    [InlineData(100L, null, 20L, null, 100, 0, 20)]
    [InlineData(100L, 150L, 20L, null, 100, 100, 20)]
    // One side reported: the other is the estimate (prompt 70, answer 9).
    [InlineData(null, null, 20L, null, 70, 0, 20)]
    [InlineData(100L, null, null, null, 100, 0, 9)]
    // Only a total: all of it as output, never below what it cost.
    [InlineData(null, null, null, 160L, 0, 0, 160)]
    // Nothing: the estimates.
    [InlineData(null, null, null, null, 70, 0, 9)]
    public void ReportedTokens_FillGapsWithTheEstimates(
        long? input, long? cached, long? output, long? total, long expectedInput, long expectedCached, long expectedOutput) =>
        Assert.Equal(new AiUsage(expectedInput, expectedCached, expectedOutput),
            AiTokenEstimate.Fill(input, cached, output, total, inputEstimate: 70, outputEstimate: 9));
}
