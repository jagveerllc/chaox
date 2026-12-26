using System.Text;
using FluentValidation;

namespace Chaox.Application.Simulations;

/// <summary>
/// The size limit for a simulation's Python source: 256 KiB of UTF-8. The API refuses larger source when it is saved,
/// run or checked (400).
/// </summary>
public static class SimulationSourceLimits
{
    /// <summary>Bytes of UTF-8.</summary>
    public const int MaxSourceBytes = 256 * 1024;

    public static bool IsWithinLimit(string? source) =>
        source is null || Encoding.UTF8.GetByteCount(source) <= MaxSourceBytes;

    /// <summary>Refuses source over <see cref="MaxSourceBytes"/> with error code <c>SimulationSourceTooLarge</c>.</summary>
    public static IRuleBuilderOptions<T, string> WithinSourceLimit<T>(this IRuleBuilder<T, string> rule) =>
        rule.Must(IsWithinLimit)
            .WithMessage($"Simulation source must be at most {MaxSourceBytes:N0} bytes (256 KiB) as UTF-8.")
            .WithErrorCode("SimulationSourceTooLarge");
}
