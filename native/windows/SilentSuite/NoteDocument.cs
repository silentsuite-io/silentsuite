// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;
using Part = SilentSuite.Core.NotePart;

namespace SilentSuite;

// A layout plan with no XAML objects. Both parsing and grouping the flat stream
// happen on the worker. Deep nesting changes indentation, never the visual tree depth.
internal sealed class NoteDocument
{
    internal readonly record struct Format(bool Bold = false, bool Italic = false, bool Strike = false,
        bool Mono = false, string? Target = null);
    internal sealed record Piece(string Text, Format Style);
    internal sealed class Block
    {
        internal List<Piece> Pieces { get; } = [];
        internal int Heading;
        internal bool Code;
        internal bool Rule;
        internal bool Quote;
        internal int Indent;
        internal string? Marker;
        internal bool? Check;
        internal TableSlice? Table;
    }

    internal sealed record TableSlice(NoteAlignment[] Alignment, List<Block> Cells,
        int FirstColumn, int Columns, int FirstRow, int Rows);

    // Divide large documents before constructing controls. A wide table can be
    // browsed in both directions. Each row range repeats its own column headers.
    internal List<List<Block>> Pages { get; } = [[]];
    internal bool Plain { get; private init; }
    private int cost;

    private void Add(Block block, int weight)
    {
        if (cost > 0 && cost + weight > 512)
        {
            Pages.Add([]);
            cost = 0;
        }
        Pages[^1].Add(block);
        cost += weight;
    }

    private void AddTable(NoteAlignment[] alignment, List<Block> cells, int depth, bool quote, string? marker)
    {
        var width = alignment.Length;
        if (width == 0 || cells.Count < width || cells.Count % width != 0) throw new InvalidDataException();
        var height = cells.Count / width;
        for (var left = 0; left < width; left += 24)
        {
            int columns = Math.Min(24, width - left);
            int Weight(int row)
            {
                int weight = columns * 2;
                for (int c = left; c < left + columns; c++)
                {
                    var pieces = cells[row * width + c].Pieces;
                    weight += pieces.Count + pieces.Sum(p => p.Text.Length) / 64;
                }
                return weight;
            }
            int header = Weight(0);
            int top = 1;
            do
            {
                int rows = 0, cost = header;
                while (top + rows < height && rows < 96 && (rows + 2) * columns <= 240)
                {
                    int next = Weight(top + rows);
                    if (cost + next > 512 && rows > 0) break;
                    cost += next;
                    rows++;
                }
                // A single exceptionally dense row cannot be split vertically.
                if (cost > 2048) throw new InvalidDataException();
                var slice = new TableSlice(alignment, cells, left, columns, top, rows);
                Add(new Block { Table = slice, Indent = depth, Quote = quote, Marker = marker }, cost);
                marker = null;
                top += rows;
            } while (top < height);
        }
    }

    internal static NoteDocument Read(string source)
    {
        try
        {
            if (source.Length <= 1024 * 1024 && SilentsuiteCoreMethods.NoteBlocks(source) is { } parts)
                return Project(parts);
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            // A malformed or unavailable preview must not make the note unreadable.
        }
        var plain = new NoteDocument { Plain = true };
        source = source.Replace('\0', '\ufffd');
        for (var start = 0; start < source.Length;)
        {
            int end = Math.Min(source.Length, start + 16384);
            if (end < source.Length && char.IsHighSurrogate(source[end - 1])) end--;
            var block = new Block();
            block.Pieces.Add(new Piece(source[start..end], default));
            plain.Add(block, 512);
            start = end;
        }
        return plain;
    }

    private static NoteDocument Project(Part[] parts)
    {
        var document = new NoteDocument();
        var containers = new Stack<(Part Kind, Format Style)>();
        var numbers = new Stack<ulong?>();
        var style = new Format();
        var quotes = 0;
        string? marker = null, tableMarker = null;
        Block? current = null;
        List<Block>? cells = null;
        var length = 0;

        Block Begin()
        {
            if (current is not null) return current;
            length = 0;
            current = new Block { Indent = numbers.Count, Quote = quotes > 0, Marker = marker };
            marker = null;
            return current;
        }

        void Finish()
        {
            if (current is null) return;
            if (cells is not null) cells.Add(current);
            else document.Add(current, 4 + current.Pieces.Count + length / 64);
            current = null;
        }

        void Write(string text, Format format)
        {
            var block = Begin();
            length += text.Length;
            // Keep individual native text layouts bounded, even for one enormous paragraph.
            if (length > 32768 || block.Pieces.Count >= 2048) throw new InvalidDataException();
            block.Pieces.Add(new Piece(text, format));
        }

        foreach (var part in parts)
        {
            switch (part)
            {
                case Part.Text text: Write(text.Value, style); continue;
                case Part.Code code: Write(code.Value, style with { Mono = true }); continue;
                case Part.Image image:
                    Write(image.Alt.Length == 0 ? "Image not shown" : $"Image not shown: {image.Alt}",
                        style with { Italic = true });
                    continue;
                case Part.HardBreak: Write("\n", style); continue;
                case Part.Checkbox box: Begin().Check = box.Checked; continue;
                case Part.Rule:
                    Finish();
                    Begin().Rule = true;
                    Finish();
                    continue;
                case Part.End:
                    var (kind, previous) = containers.Pop();
                    style = previous;
                    if (kind is Part.Strong or Part.Emphasis or Part.Strike or Part.Link) continue;
                    Finish();
                    if (kind is Part.Quote) quotes--;
                    if (kind is Part.List) numbers.Pop();
                    if (kind is Part.Item) marker = null;
                    if (kind is Part.Table table)
                    {
                        document.AddTable(table.Alignment, cells!, numbers.Count, quotes > 0, tableMarker);
                        cells = null;
                    }
                    continue;
            }

            containers.Push((part, style));
            switch (part)
            {
                case Part.Strong: style = style with { Bold = true }; continue;
                case Part.Emphasis: style = style with { Italic = true }; continue;
                case Part.Strike: style = style with { Strike = true }; continue;
                case Part.Link link: style = style with { Target = link.Target }; continue;
            }
            Finish();
            switch (part)
            {
                // These containers only separate blocks. Cells and inline events supply the text.
                case Part.Paragraph or Part.HtmlBlock or Part.HeaderRow or Part.Row: break;
                case Part.Heading heading: Begin().Heading = heading.Level; break;
                case Part.Quote: quotes++; break;
                case Part.CodeBlock: Begin().Code = true; break;
                case Part.List list: numbers.Push(list.Start); break;
                case Part.Item:
                    var number = numbers.Pop();
                    marker = number is null ? "•" : $"{number}.";
                    numbers.Push(number + 1UL);
                    break;
                case Part.Table:
                    // The marker belongs to the table, not its first header cell.
                    tableMarker = marker;
                    marker = null;
                    cells = [];
                    break;
                case Part.Cell: Begin(); break; // Padded empty cells still occupy their column.
            }
        }
        Finish();
        return document;
    }
}
