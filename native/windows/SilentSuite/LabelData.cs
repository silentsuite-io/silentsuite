// SPDX-License-Identifier: AGPL-3.0-only
using System.Text.Json;
using SilentSuite.Core;

namespace SilentSuite;

internal static class LabelData
{
    internal static bool IsColor(string value) =>
        value.Length == 7 && value[0] == '#' && value.Skip(1).All(char.IsAsciiHexDigit);

    // Reject the whole table rather than losing unknown entries on the next save.
    internal static Dictionary<string, string> Read(string? json)
    {
        var colors = new Dictionary<string, string>(StringComparer.Ordinal);
        if (json is null) return colors;
        using var document = JsonDocument.Parse(json);
        if (document.RootElement.ValueKind != JsonValueKind.Object) throw new JsonException();
        foreach (var entry in document.RootElement.EnumerateObject())
        {
            if (entry.Value.ValueKind != JsonValueKind.String || entry.Value.GetString() is not { } value ||
                !IsColor(value) || entry.Name.Length == 0 || entry.Name != SilentsuiteCoreMethods.LabelStyle(entry.Name, null).Key ||
                !colors.TryAdd(entry.Name, value.ToLowerInvariant())) throw new JsonException();
        }
        return colors;
    }

    internal static string[] Append(List<string> labels, string pending)
    {
        if (string.IsNullOrWhiteSpace(pending)) return [.. labels];
        var result = new List<string>(labels);
        var keys = labels.Select(label => SilentsuiteCoreMethods.LabelStyle(label, null).Key).ToHashSet();
        foreach (var text in pending.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            if (keys.Add(SilentsuiteCoreMethods.LabelStyle(text, null).Key)) result.Add(text);
        return result.ToArray();
    }

    // A kept draft can already contain an explicit change, including removing every label.
    // For ordinary edits null leaves the server's current categories alone.
    internal static string[]? EventChange(string[]? stored, string[]? shown, string[] value, bool kept) =>
        value.SequenceEqual(shown ?? stored ?? []) ? (kept ? shown : null) : value;
}
