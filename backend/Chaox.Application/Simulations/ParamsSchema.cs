using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using FluentValidation;

namespace Chaox.Application.Simulations;

/// <summary>
/// A simulation version's parameter schema: a JSON array of C1 ParamJSON objects,
/// <c>{"name", "kind": "number"|"integer"|"boolean"|"choice", "default", "min"?, "max"?, "step"?, "options"?, "help"?, "unit"?, "live"?}</c>.
/// Clients send it when they save (the browser runtime reads it), so the shape is checked and the stored form is
/// normalized: known keys only, in that order, with nulls left out.
/// </summary>
public static class ParamsSchema
{
    /// <summary>The most JSON a schema may be, as sent.</summary>
    public const int MaxLength = 64 * 1024;

    public const int MaxParams = 200;
    public const int MaxNameLength = 64;
    public const int MaxOptions = 100;
    public const int MaxHelpLength = 2000;
    public const int MaxUnitLength = 100;
    public const int MaxOptionLength = 200;

    private static readonly string[] Kinds = ["number", "integer", "boolean", "choice"];

    /// <summary>Checks and normalizes a schema. Returns null with the reason when it isn't a valid one.</summary>
    public static string? Normalize(JsonElement schema, out string? error)
    {
        error = null;
        if (schema.ValueKind != JsonValueKind.Array)
            return Fail("paramsSchema must be a JSON array of parameters.", out error);
        if (schema.GetRawText().Length > MaxLength)
            return Fail($"paramsSchema must be at most {MaxLength} characters of JSON.", out error);
        if (schema.GetArrayLength() > MaxParams)
            return Fail($"paramsSchema may declare at most {MaxParams} parameters.", out error);

        var names = new HashSet<string>(StringComparer.Ordinal);
        var normalized = new JsonArray();
        var index = 0;
        foreach (var param in schema.EnumerateArray())
        {
            var where = $"paramsSchema[{index++}]";
            if (param.ValueKind != JsonValueKind.Object)
                return Fail($"{where} must be an object.", out error);

            var name = Text(param, "name");
            if (!IsName(name))
                return Fail($"{where}.name must be a Python identifier of at most {MaxNameLength} characters, not starting with _.", out error);
            if (!names.Add(name!))
                return Fail($"Parameter '{name}' is declared twice.", out error);
            where = $"Parameter '{name}'";

            var kind = Text(param, "kind");
            if (kind is null || !Kinds.Contains(kind))
                return Fail($"{where}: kind must be number, integer, boolean or choice.", out error);

            var entry = new JsonObject { ["name"] = name, ["kind"] = kind };
            if (!param.TryGetProperty("default", out var def) || def.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
                return Fail($"{where}: default is required.", out error);

            var problem = kind switch
            {
                "boolean" => Boolean(param, def, entry),
                "choice" => Choice(param, def, entry),
                _ => Numeric(param, def, kind == "integer", entry)
            };
            if (problem is not null)
                return Fail($"{where}: {problem}", out error);

            if (OptionalText(param, "help", MaxHelpLength, out var help) is { } helpProblem)
                return Fail($"{where}: {helpProblem}", out error);
            if (help is not null)
                entry["help"] = help;
            if (OptionalText(param, "unit", MaxUnitLength, out var unit) is { } unitProblem)
                return Fail($"{where}: {unitProblem}", out error);
            if (unit is not null)
                entry["unit"] = unit;
            if (Present(param, "live"))
            {
                if (param.GetProperty("live").ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    return Fail($"{where}: live must be true or false.", out error);
                if (param.GetProperty("live").GetBoolean())
                    entry["live"] = true;
            }

            normalized.Add(entry);
        }

        return normalized.ToJsonString();
    }

    private static string? Boolean(JsonElement param, JsonElement def, JsonObject entry)
    {
        if (def.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return "a boolean's default must be true or false.";
        if (Present(param, "min") || Present(param, "max") || Present(param, "step") || Present(param, "options"))
            return "a boolean takes no min, max, step or options.";
        entry["default"] = def.GetBoolean();
        return null;
    }

    private static string? Choice(JsonElement param, JsonElement def, JsonObject entry)
    {
        if (Present(param, "min") || Present(param, "max") || Present(param, "step"))
            return "a choice takes no min, max or step.";
        if (!param.TryGetProperty("options", out var options) || options.ValueKind != JsonValueKind.Array || options.GetArrayLength() == 0)
            return "a choice needs a non-empty options array.";
        if (options.GetArrayLength() > MaxOptions)
            return $"a choice takes at most {MaxOptions} options.";

        var list = new JsonArray();
        foreach (var option in options.EnumerateArray())
        {
            if (Scalar(option) is not { } value)
                return $"options must be text (at most {MaxOptionLength} characters), finite numbers or booleans.";
            list.Add(value);
        }
        if (Scalar(def) is not { } defaultValue || !options.EnumerateArray().Any(o => SameScalar(o, def)))
            return "the default must be one of the options.";

        entry["default"] = defaultValue;
        entry["options"] = list;
        return null;
    }

    private static string? Numeric(JsonElement param, JsonElement def, bool integer, JsonObject entry)
    {
        if (Present(param, "options"))
            return "only a choice takes options.";
        var kind = integer ? "an integer" : "a number";
        if (!Number(def, integer, out var defaultValue))
            return $"{kind}'s default must be a {(integer ? "whole" : "finite")} number.";

        double? min = null, max = null, step = null;
        foreach (var (key, assign) in new (string, Action<double>)[] { ("min", v => min = v), ("max", v => max = v), ("step", v => step = v) })
        {
            if (!Present(param, key))
                continue;
            if (!Number(param.GetProperty(key), integer, out var bound))
                return $"{key} must be a {(integer ? "whole" : "finite")} number.";
            assign(bound);
        }
        if (min > max)
            return "min is greater than max.";
        if (step is <= 0)
            return "step must be positive.";
        if (defaultValue < min || defaultValue > max)
            return "the default is outside min and max.";

        entry["default"] = NumberNode(defaultValue, integer);
        if (min is { } a)
            entry["min"] = NumberNode(a, integer);
        if (max is { } b)
            entry["max"] = NumberNode(b, integer);
        if (step is { } c)
            entry["step"] = NumberNode(c, integer);
        return null;
    }

    private static JsonNode NumberNode(double value, bool integer) =>
        integer ? JsonValue.Create((long)value) : JsonValue.Create(value);

    private static bool Number(JsonElement value, bool integer, out double number)
    {
        number = 0;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out number) || !double.IsFinite(number))
            return false;
        return !integer || (Math.Abs(number) <= 9_007_199_254_740_991d && number == Math.Floor(number));
    }

    private static JsonNode? Scalar(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.String when value.GetString()!.Length <= MaxOptionLength => JsonValue.Create(value.GetString()),
        JsonValueKind.True or JsonValueKind.False => JsonValue.Create(value.GetBoolean()),
        JsonValueKind.Number when value.TryGetDouble(out var n) && double.IsFinite(n) =>
            n == Math.Floor(n) && Math.Abs(n) <= 9_007_199_254_740_991d && !value.GetRawText().Contains('.') &&
            !value.GetRawText().Contains('e', StringComparison.OrdinalIgnoreCase)
                ? JsonValue.Create((long)n)
                : JsonValue.Create(n),
        _ => null
    };

    /// <summary>Equal as the runtime compares a choice's default with its options: same value, same JSON type.</summary>
    private static bool SameScalar(JsonElement a, JsonElement b) =>
        (a.ValueKind, b.ValueKind) switch
        {
            (JsonValueKind.String, JsonValueKind.String) => a.GetString() == b.GetString(),
            (JsonValueKind.True or JsonValueKind.False, JsonValueKind.True or JsonValueKind.False) => a.GetBoolean() == b.GetBoolean(),
            (JsonValueKind.Number, JsonValueKind.Number) => a.GetDouble() == b.GetDouble(),
            _ => false
        };

    private static bool Present(JsonElement param, string key) =>
        param.TryGetProperty(key, out var value) && value.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined);

    private static string? Text(JsonElement param, string key) =>
        param.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static string? OptionalText(JsonElement param, string key, int maxLength, out string? text)
    {
        text = null;
        if (!Present(param, key))
            return null;
        var value = param.GetProperty(key);
        if (value.ValueKind != JsonValueKind.String)
            return $"{key} must be text.";
        text = value.GetString()!;
        return text.Length > maxLength ? $"{key} must be at most {maxLength} characters." : null;
    }

    /// <summary>A Python identifier (as <c>str.isidentifier()</c> accepts) that doesn't start with <c>_</c>.</summary>
    private static bool IsName(string? name)
    {
        if (string.IsNullOrEmpty(name) || name.Length > MaxNameLength || name[0] == '_')
            return false;
        for (var i = 0; i < name.Length; i++)
        {
            var category = char.GetUnicodeCategory(name[i]);
            var start = category is UnicodeCategory.UppercaseLetter or UnicodeCategory.LowercaseLetter or UnicodeCategory.TitlecaseLetter
                or UnicodeCategory.ModifierLetter or UnicodeCategory.OtherLetter or UnicodeCategory.LetterNumber || name[i] == '_';
            var rest = start || category is UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark
                or UnicodeCategory.DecimalDigitNumber or UnicodeCategory.ConnectorPunctuation;
            if (i == 0 ? !start : !rest)
                return false;
        }
        return true;
    }

    private static string? Fail(string message, out string? error)
    {
        error = message;
        return null;
    }
}

/// <summary>Validation rules and normalization for the schema and runtime version clients send with source.</summary>
public static class SimulationSchemas
{
    /// <summary>The normalized schema, or null when none was given. Validation has refused invalid ones.</summary>
    public static string? Normalize(JsonElement? schema) =>
        schema is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } given ? ParamsSchema.Normalize(given, out _) : null;

    public static IRuleBuilderOptionsConditions<T, JsonElement?> MustBeParamsSchema<T>(this IRuleBuilder<T, JsonElement?> rule) =>
        rule.Custom((schema, context) =>
        {
            if (schema is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } given &&
                ParamsSchema.Normalize(given, out var error) is null)
            {
                context.AddFailure(new FluentValidation.Results.ValidationFailure("paramsSchema", error) { ErrorCode = "InvalidParamsSchema" });
            }
        });

    public static IRuleBuilderOptions<T, string?> MustBeRuntimeVersion<T>(this IRuleBuilder<T, string?> rule) =>
        rule.Must(version => version is null || Runs.RunJson.IsRuntimeVersion(version))
            .WithMessage("runtimeVersion must be a version such as 0.3.0 (letters, digits, '.', '+' and '-', at most 32 characters).");
}
