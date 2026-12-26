using Chaox.Application.Simulations;
using Chaox.Application.Simulations.Commands;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

/// <summary>
/// Simulation source is limited to what the compiler's parser accepts: 256 KiB of UTF-8 (MAX_SOURCE_BYTES), counted
/// in bytes, so multi-byte characters count for more than one.
/// </summary>
public class SimulationSourceLimitsTests
{
    private const int Max = SimulationSourceLimits.MaxSourceBytes;

    [Fact]
    public void TheLimitIsTheCompilersParserLimit() => Assert.Equal(262_144, Max);

    [Theory]
    [InlineData(Max, true)]
    [InlineData(Max + 1, false)]
    public void AsciiCountsOneBytePerCharacter(int length, bool valid)
    {
        var create = new CreateSimulationCommandValidator().Validate(Create(new string('x', length)));
        var update = new UpdateSimulationCurrentVersionCommandValidator().Validate(Update(new string('x', length)));

        Assert.Equal(valid, create.IsValid);
        Assert.Equal(valid, update.IsValid);
    }

    [Fact]
    public void MultiByteCharactersCountTheirUtf8Bytes()
    {
        // 100,000 characters, but 300,000 bytes of UTF-8: over the compiler's limit.
        var source = new string('€', 100_000);

        var result = new CreateSimulationCommandValidator().Validate(Create(source));

        var error = Assert.Single(result.Errors);
        Assert.Equal("SourceCode", error.PropertyName);
        Assert.Equal("SimulationSourceTooLarge", error.ErrorCode);
        Assert.Contains("262,144 bytes", error.ErrorMessage);
        Assert.False(new UpdateSimulationCurrentVersionCommandValidator().Validate(Update(source)).IsValid);
    }

    private static CreateSimulationCommand Create(string source) =>
        new(Guid.NewGuid(), "workspace", "name", null, source, null, false);

    private static UpdateSimulationCurrentVersionCommand Update(string source) =>
        new(Guid.NewGuid(), Guid.NewGuid(), source);
}
