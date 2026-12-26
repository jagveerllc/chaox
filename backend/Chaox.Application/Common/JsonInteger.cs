using System.Globalization;
using System.Text.Json.Nodes;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Common;

/// <summary>A JSON Schema integer may use a decimal point or exponent. Never round a fraction into range.</summary>
public static class JsonInteger
{
    public static long? Int64(JsonNode? value)
    {
        if (value is null) return null;
        if (decimal.TryParse(value.ToJsonString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var number) &&
            number == decimal.Truncate(number) && number is >= long.MinValue and <= long.MaxValue &&
            // A JSON number can have more precision than decimal. Compare the original value too.
            JsonNode.DeepEquals(value, JsonValue.Create((long)number)))
            return (long)number;
        throw new RuleException(400, "Expected a whole number in range.");
    }

    public static int? Int32(JsonNode? value) => Int64(value) switch
    {
        null => null,
        >= int.MinValue and <= int.MaxValue and var number => (int)number,
        _ => throw new RuleException(400, "Expected a whole number in range.")
    };
}
