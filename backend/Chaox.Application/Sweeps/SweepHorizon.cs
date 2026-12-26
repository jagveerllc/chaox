using System.Text.Json.Nodes;

namespace Chaox.Application.Sweeps;

/// <summary>
/// The requested and actual endpoint, stored with the result so it survives removal of the recording. The
/// pre-existing ValuesJson format contains only numbers and nulls. An object marks metadata and the key is
/// disambiguated on write so no metric (including one named __chaox_horizon) can be shadowed.
/// </summary>
public sealed record SweepHorizon(int? Steps, int? StepsCompleted, double? Dt)
{
    private const string Key = "__chaox_horizon";

    public JsonObject ToJson() => new() { ["steps"] = Steps, ["stepsCompleted"] = StepsCompleted, ["dt"] = Dt };

    public JsonObject Store(JsonObject values)
    {
        var key = Key;
        while (values.ContainsKey(key))
            key += "_";
        values[key] = ToJson();
        return values;
    }

    public static SweepHorizon? Extract(JsonObject values)
    {
        var entry = values.FirstOrDefault(e => e.Value is JsonObject && e.Key.StartsWith(Key, StringComparison.Ordinal));
        if (entry.Value is not JsonObject obj)
            return null;
        values.Remove(entry.Key);
        return new SweepHorizon(Number<int>(obj["steps"]), Number<int>(obj["stepsCompleted"]), Number<double>(obj["dt"]));
    }

    public static T? Number<T>(JsonNode? node) where T : struct =>
        node is JsonValue value && value.TryGetValue<T>(out var number) ? number : null;

    /// <summary>A model can return done() before the planned end even on a completed run.</summary>
    public bool IsFull(SweepSpec spec) =>
        Steps is > 0 && StepsCompleted == Steps && Dt is > 0 && double.IsFinite(Dt.Value)
        && (spec.Steps is null || spec.Steps == Steps) && (spec.Dt is null || spec.Dt == Dt);
}
