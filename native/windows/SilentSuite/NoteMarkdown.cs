// SPDX-License-Identifier: AGPL-3.0-only
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using FontStyle = Windows.UI.Text.FontStyle;
using TextDecorations = Windows.UI.Text.TextDecorations;

namespace SilentSuite;

// A bounded, native text preview. Never parse markup as HTML or request an image.
internal static class NoteMarkdown
{
    private static readonly Regex inline = new(
        @"!?\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])?|\*\*[^*]+\*\*|~~[^~]+~~|_[^_]+_|\*[^*]+\*|`[^`]+`",
        RegexOptions.NonBacktracking);

    public static void Show(TextBlock output, string source)
    {
        output.Text = "";
        output.Inlines.Clear();
        string[] lines = Encoding.UTF8.GetByteCount(source) <= 65536 ? source.ReplaceLineEndings("\n").Split('\n') : [];
        if (lines.Length is 0 or > 500 || lines.Any(line => Encoding.UTF8.GetByteCount(line) > 4096))
        {
            output.Text = "Shown as plain text: this note is too complex to format.\n\n" + source;
            return;
        }
        var code = false;
        var count = 0;
        foreach (var line in lines)
        {
            if (line.StartsWith("```", StringComparison.Ordinal)) { code = !code; continue; }
            if (output.Inlines.Count != 0) output.Inlines.Add(new LineBreak());
            if (code || line.Contains('<'))
            {
                var literal = new Run { Text = line };
                if (code) literal.FontFamily = new FontFamily("Consolas");
                output.Inlines.Add(literal);
                continue;
            }
            var text = line.TrimStart();
            var hashes = text.Length - text.TrimStart('#').Length;
            if (hashes is >= 1 and <= 6 && text.Length > hashes && text[hashes] == ' ')
            {
                output.Inlines.Add(new Run
                {
                    Text = text[(hashes + 1)..], FontWeight = FontWeights.SemiBold,
                    FontSize = hashes switch { 1 => 20, 2 => 18, 3 => 16, 4 => 15, _ => 13 },
                });
                continue;
            }
            if (text.StartsWith("- [x] ", StringComparison.OrdinalIgnoreCase) || text.StartsWith("- [ ] ", StringComparison.Ordinal))
            {
                var done = text[3] != ' ';
                var mark = new Run { Text = done ? "    ☑  " : "    ☐  " };
                AutomationProperties.SetName(mark, done ? "Checked" : "Not checked");
                output.Inlines.Add(mark);
                text = text[6..];
            }
            else if (text.StartsWith("- ") || text.StartsWith("* ")) text = "    •  " + text[2..];
            else if (text.StartsWith("> ")) text = "│  " + text[2..];
            var start = 0;
            foreach (Match match in inline.Matches(text))
            {
                if (++count > 2000)
                {
                    output.Inlines.Clear();
                    output.Text = "Shown as plain text: this note is too complex to format.\n\n" + source;
                    return;
                }
                if (match.Index > start) output.Inlines.Add(new Run { Text = text[start..match.Index] });
                output.Inlines.Add(Format(match.Value));
                start = match.Index + match.Length;
            }
            if (start < text.Length) output.Inlines.Add(new Run { Text = text[start..] });
        }
        if (source.Length == 0) output.Text = "Nothing to preview yet.";
    }

    private static Inline Format(string token)
    {
        if (token[0] == '!')
        {
            var alt = token[2..token.IndexOf(']')];
            return new Run { Text = alt == "" ? "Image not shown" : $"Image not shown: {alt}", FontStyle = FontStyle.Italic };
        }
        if (token[0] == '[')
        {
            var end = token.IndexOf(']');
            if (end + 1 < token.Length && token[end + 1] == '('
                && Uri.TryCreate(token[(end + 2)..^1], UriKind.Absolute, out var url)
                && ((url.Scheme is "http" or "https" && url.Host.Length > 0)
                    || (url.Scheme == "mailto" && url.OriginalString.Length > 7)))
            {
                var link = new Hyperlink { NavigateUri = url };
                link.Inlines.Add(new Run { Text = token[1..end] });
                return link;
            }
            return new Run { Text = token };
        }
        if (token.StartsWith("**")) return new Run { Text = token[2..^2], FontWeight = FontWeights.Bold };
        if (token.StartsWith("~~")) return new Run { Text = token[2..^2], TextDecorations = TextDecorations.Strikethrough };
        if (token[0] == '`') return new Run { Text = token[1..^1], FontFamily = new FontFamily("Consolas") };
        return new Run { Text = token[1..^1], FontStyle = FontStyle.Italic };
    }
}
