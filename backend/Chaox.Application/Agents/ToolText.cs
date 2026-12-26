using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace Chaox.Application.Agents;

/// <summary>
/// Pieces of a tool result's text content (C12). For the tools whose payload is the point (<c>search_examples</c>,
/// <c>get_simulation</c>, <c>get_run_data</c>, <c>get_data_file</c>) the text carries it too, after the summary line,
/// for clients that pass only the text to the model (MCP: a tool with structured content SHOULD also return it as
/// text): code in a fence, data as it is. Never recordings, signed links or base64.
/// </summary>
public static class ToolText
{
    /// <summary><paramref name="text"/> in a Markdown fence longer than any run of backticks in it.</summary>
    public static string Fenced(string text, string info)
    {
        int longest = 0, run = 0;
        foreach (var c in text)
        {
            run = c == '`' ? run + 1 : 0;
            longest = Math.Max(longest, run);
        }
        var fence = new string('`', Math.Max(3, longest + 1));
        return $"{fence}{info}\n{text.ReplaceLineEndings("\n").TrimEnd('\n')}\n{fence}";
    }

    /// <summary>
    /// A data file list for a text summary: names and sizes, and the start of each preview (as <c>chaox mcp</c> writes
    /// it).
    /// </summary>
    public static string DataFiles(JsonArray files)
    {
        if (files.Count == 0)
            return "Data files: none.";
        var text = new StringBuilder($"Data files ({files.Count}; the code reads them with cx.data(name)):");
        foreach (var file in files.OfType<JsonObject>())
        {
            text.Append($"\n  {(string?)file["name"]} ({file["size"]?.ToJsonString()} bytes)");
            if ((string?)file["preview"] is { Length: > 0 } preview)
                foreach (var line in preview.ReplaceLineEndings("\n").Split('\n').Take(5))
                    text.Append("\n    ").Append(line.Length <= 200 ? line : line[..200]);
        }
        return text.ToString();
    }

    /// <summary>
    /// The versions' notes for a text summary, newest first, each line after a note's first indented, cut at
    /// <see cref="MaxVersionNotesText"/> characters (as <c>chaox mcp</c> writes them); empty when no version has notes.
    /// </summary>
    public static string VersionNotes(JsonArray versions)
    {
        var noted = versions.OfType<JsonObject>().Where(v => (string?)v["notes"] is { Length: > 0 }).Reverse().ToList();
        if (noted.Count == 0)
            return string.Empty;
        var text = new StringBuilder("Version notes (newest first):");
        foreach (var version in noted)
        {
            var lines = ((string)version["notes"]!).ReplaceLineEndings("\n").Split('\n');
            text.Append($"\n  v{version["version"]?.ToJsonString()}: {lines[0]}");
            foreach (var line in lines.Skip(1))
                text.Append("\n    ").Append(line);
        }
        if (text.Length <= MaxVersionNotesText)
            return text.Append('\n').ToString();
        text.Length = MaxVersionNotesText - 60;
        return text.Append("\n… (cut short; the structured result has the rest)\n").ToString();
    }

    /// <summary>The most characters of <see cref="VersionNotes"/>' text.</summary>
    public const int MaxVersionNotesText = 4000;

    /// <summary>
    /// How each swept parameter's values print in a summary: with the fewest significant digits (at least 3, at most
    /// 12, the precision ranges are rounded to) that keep that parameter's values in <paramref name="points"/> apart, so
    /// a range reads <c>rate=0.311</c> rather than <c>rate=0.311111111111</c>. The values the runs get stay exact.
    /// </summary>
    public static Func<string, JsonNode?, string> ParamFormatter(IEnumerable<JsonObject> points)
    {
        var values = new Dictionary<string, HashSet<double>>(StringComparer.Ordinal);
        foreach (var point in points)
            foreach (var (name, value) in point)
                if (Number(value) is { } d)
                    (values.TryGetValue(name, out var set) ? set : values[name] = []).Add(d);
        var digits = values.ToDictionary(v => v.Key, v => DigitsFor(v.Value), StringComparer.Ordinal);
        return (name, value) => Number(value) is { } d
            ? FormatNumber(d, digits.GetValueOrDefault(name, 3))
            : value?.ToJsonString() ?? "null";
    }

    /// <summary>The fewest significant digits, from 3 to 12, that print <paramref name="values"/> apart.</summary>
    public static int DigitsFor(IReadOnlyCollection<double> values)
    {
        for (var digits = 3; digits < 12; digits++)
            if (values.Select(v => FormatNumber(v, digits)).Distinct(StringComparer.Ordinal).Count() == values.Count)
                return digits;
        return 12;
    }

    /// <summary>A whole number as it is, else <paramref name="digits"/> significant digits ("0.311", "1.5e-05").</summary>
    public static string FormatNumber(double value, int digits)
    {
        if (Math.Abs(value) < 1e15 && value == Math.Round(value))
            return ((long)value).ToString(CultureInfo.InvariantCulture);
        var text = value.ToString("G" + digits.ToString(CultureInfo.InvariantCulture), CultureInfo.InvariantCulture);
        var e = text.IndexOf('E');
        if (e < 0)
            return text;
        // 1.5E-05 -> 1.5e-05, as Python prints it.
        var exponent = int.Parse(text[(e + 1)..], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);
        return $"{text[..e]}e{(exponent < 0 ? "-" : "+")}{Math.Abs(exponent).ToString("00", CultureInfo.InvariantCulture)}";
    }

    private static double? Number(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == System.Text.Json.JsonValueKind.Number &&
        double.TryParse(v.ToJsonString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d)
            ? d
            : null;
}
