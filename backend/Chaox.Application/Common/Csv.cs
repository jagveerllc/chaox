namespace Chaox.Application.Common;

/// <summary>The CSV that people download and open in a spreadsheet.</summary>
public static class Csv
{
    /// <summary>
    /// A text cell, quoted as RFC 4180 needs, with a leading <c>'</c> when it would start a spreadsheet formula
    /// (<c>= + - @</c>, tab, carriage return): names, messages and parameter values come from the simulation's code.
    /// </summary>
    public static string Text(string text)
    {
        if (text.Length > 0 && text[0] is '=' or '+' or '-' or '@' or '\t' or '\r')
            text = "'" + text;
        return text.IndexOfAny([',', '"', '\n', '\r']) >= 0 ? "\"" + text.Replace("\"", "\"\"") + "\"" : text;
    }
}
