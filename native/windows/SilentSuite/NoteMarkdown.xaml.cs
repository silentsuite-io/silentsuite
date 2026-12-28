// SPDX-License-Identifier: AGPL-3.0-only
using System.Text;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using FontStyle = Windows.UI.Text.FontStyle;
using TextDecorations = Windows.UI.Text.TextDecorations;
using BlockPlan = SilentSuite.NoteDocument.Block;

namespace SilentSuite;

public sealed partial class NoteMarkdown : UserControl
{
    private int request;
    private NoteDocument? document;
    private int index;

    public NoteMarkdown()
    {
        InitializeComponent();
        Unloaded += (_, _) => ClearPreview();
    }

    protected override AutomationPeer OnCreateAutomationPeer() => new FrameworkElementAutomationPeer(this);

    internal void ClearPreview()
    {
        request++;
        document = null;
        Blocks.Children.Clear();
        AutomationProperties.SetName(this, "");
        Visibility = Visibility.Collapsed;
    }

    internal async void Show(MainPage page, string source)
    {
        ClearPreview();
        var ticket = request;
        var owner = page.TaskSession;
        if (!page.CanReadNotes(owner)) return;
        var result = await Task.Run(() => NoteDocument.Read(source));
        if (request != ticket || !page.IsLoaded || !page.CanReadNotes(owner)) return;
        document = result;
        Display(0);
        Visibility = Visibility.Visible;
    }

    private void OnPrevious(object sender, RoutedEventArgs args) => Display(index - 1, Previous);
    private void OnNext(object sender, RoutedEventArgs args) => Display(index + 1, Next);

    private void Display(int number, Button? pressed = null)
    {
        if (document is null || number < 0 || number >= document.Pages.Count) return;
        index = number;
        PlainNotice.Visibility = document.Plain ? Visibility.Visible : Visibility.Collapsed;
        Pager.Visibility = document.Pages.Count > 1 ? Visibility.Visible : Visibility.Collapsed;
        Previous.IsEnabled = index > 0;
        Next.IsEnabled = index + 1 < document.Pages.Count;
        PageNumber.Text = $"{index + 1} / {document.Pages.Count}";
        Blocks.Children.Clear();
        var summary = new StringBuilder();
        var list = false;
        foreach (var block in document.Pages[index])
        {
            var element = Render(block);
            var gap = Blocks.Children.Count == 0 ? 0 : block.Heading > 0 ? 16 : list && block.Indent > 0 ? 0 : 8;
            element.Margin = new Thickness(Math.Min(5, Math.Max(0, block.Indent - 1)) * 20, gap, 0, 0);
            Blocks.Children.Add(element);
            list = block.Indent > 0;
            // Keep the existing accessible preview name for short notes. Every block
            // also has its own selectable text, including cells beyond this summary.
            if (summary.Length >= 512) continue;
            if (summary.Length > 0) summary.AppendLine();
            foreach (var piece in block.Pieces)
            {
                if (summary.Length >= 512) break;
                int count = Math.Min(piece.Text.Length, 512 - summary.Length);
                if (count > 0 && char.IsHighSurrogate(piece.Text[count - 1])) count--;
                summary.Append(piece.Text, 0, count);
            }
        }
        if (Blocks.Children.Count == 0)
        {
            summary.Append("Nothing to preview yet.");
            Blocks.Children.Add(new TextBlock { Text = summary.ToString() });
        }
        AutomationProperties.SetName(this, summary.Length == 0 ? "Note preview" : summary.ToString().TrimEnd());
        if (pressed is not null)
        {
            Pager.StartBringIntoView();
            (pressed.IsEnabled ? pressed : Next.IsEnabled ? Next : Previous).Focus(FocusState.Keyboard);
        }
    }

    private Border Box(UIElement child, Thickness border, Thickness padding, bool shaded = false) => new()
    {
        Style = (Style)Resources[shaded ? "Shaded" : "Line"],
        BorderThickness = border, Padding = padding, Child = child,
    };

    private FrameworkElement Render(BlockPlan block)
    {
        if (block.Table is { } table) return Frame(block, RenderTable(table));
        if (block.Rule)
            return new Border { Style = (Style)Resources["Line"], BorderThickness = new Thickness(0, 1, 0, 0) };
        var text = Selectable(block);
        FrameworkElement element = text;
        if (block.Heading > 0)
        {
            text.FontSize = block.Heading switch { 1 => 20, 2 => 18, 3 => 16, 4 => 15, _ => 13 };
            text.FontWeight = FontWeights.SemiBold;
            text.LineHeight = block.Heading == 1 ? 28 : 24;
            AutomationProperties.SetHeadingLevel(text, (AutomationHeadingLevel)block.Heading);
            if (block.Heading == 2) element = Box(text, new Thickness(0, 0, 0, 1), new Thickness(0, 0, 0, 6));
        }
        if (block.Code)
        {
            text.FontFamily = new FontFamily("Consolas");
            text.FontSize = 13;
            var frame = Box(text, new Thickness(0), new Thickness(12), shaded: true);
            frame.CornerRadius = new CornerRadius(6);
            element = frame;
        }
        if (block.Quote) text.Style = (Style)Resources["Quotation"];
        return Frame(block, element);
    }

    private FrameworkElement Frame(BlockPlan block, FrameworkElement element)
    {
        if (block.Indent > 0)
        {
            var row = new Grid();
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            if (block.Check is { } done)
            {
                var check = new CheckBox
                {
                    IsChecked = done, IsEnabled = false, IsTabStop = false,
                    Template = (ControlTemplate)Resources[done ? "CompletedTask" : "EmptyTask"],
                    MinWidth = 0, MinHeight = 0, Width = 14, Height = 14,
                    VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(20, 5, 10, 5),
                };
                AutomationProperties.SetName(check, done ? "Checked" : "Not checked");
                row.Children.Add(check);
            }
            else row.Children.Add(new TextBlock { Text = block.Marker ?? "", MinWidth = 20, LineHeight = 24, FontSize = 15 });
            Grid.SetColumn(element, 1);
            row.Children.Add(element);
            element = row;
        }
        if (block.Quote)
        {
            element = Box(element, new Thickness(2, 0, 0, 0), new Thickness(12, 0, 0, 0));
        }
        return element;
    }

    private static TextBlock Selectable(BlockPlan block)
    {
        var text = new TextBlock
        {
            FontSize = 15, LineHeight = 24, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true,
        };
        Hyperlink? link = null;
        var label = new StringBuilder();
        string? target = null;
        foreach (var piece in block.Pieces)
        {
            var format = piece.Style;
            var run = new Run { Text = piece.Text };
            if (format.Bold) run.FontWeight = FontWeights.Bold;
            if (format.Italic) run.FontStyle = FontStyle.Italic;
            if (format.Strike) run.TextDecorations = TextDecorations.Strikethrough;
            if (format.Mono)
            {
                run.FontFamily = new FontFamily("Consolas");
                run.FontSize = 13;
            }
            if (target != format.Target)
            {
                if (link is not null) AutomationProperties.SetName(link, label.ToString());
                label.Clear();
                target = format.Target;
                link = LiveLink(target);
                if (link is not null) text.Inlines.Add(link);
            }
            if (link is null) text.Inlines.Add(run);
            else
            {
                label.Append(piece.Text);
                link.Inlines.Add(run);
            }
        }
        if (link is not null) AutomationProperties.SetName(link, label.ToString());
        return text;
    }

    private static Hyperlink? LiveLink(string? target)
    {
        // Only parser-approved targets reach this point. Check again at the
        // system-handler boundary, before Uri can normalize a relative address.
        if (target is null || target.Length > 8192 || target.Any(char.IsControl)
            || !(target.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                || target.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                || target.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
            || !Uri.TryCreate(target, UriKind.Absolute, out var address)
            || address.AbsoluteUri.Length > 8192
            || !(address.Scheme is "http" or "https" && address.Host.Length > 0
                || address.Scheme == "mailto" && target.Length > 7)) return null;
        return new Hyperlink { NavigateUri = address };
    }

    private ScrollViewer RenderTable(NoteDocument.TableSlice table)
    {
        var grid = new Grid { HorizontalAlignment = HorizontalAlignment.Left };
        var width = table.Alignment.Length;
        var height = table.Cells.Count / width;
        for (var col = 0; col < table.Columns; col++)
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        for (var row = 0; row <= table.Rows; row++)
        {
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var sourceRow = row == 0 ? 0 : table.FirstRow + row - 1;
            for (var col = 0; col < table.Columns; col++)
            {
                var sourceColumn = table.FirstColumn + col;
                var content = table.Cells[sourceRow * width + sourceColumn];
                var text = Selectable(content);
                AutomationProperties.SetName(text, string.Concat(content.Pieces.Select(p => p.Text)));
                text.MaxWidth = 320;
                text.LineHeight = 22;
                text.TextAlignment = table.Alignment[sourceColumn] switch
                {
                    NoteAlignment.Center => TextAlignment.Center,
                    NoteAlignment.Right => TextAlignment.Right,
                    _ => TextAlignment.Left,
                };
                if (row == 0) text.FontWeight = FontWeights.SemiBold;
                var cell = Box(text, new Thickness(col == 0 ? 1 : 0, row == 0 ? 1 : 0, 1, 1),
                    new Thickness(8, 4, 8, 4), shaded: row == 0);
                AutomationProperties.SetAutomationId(text, $"Cell{sourceRow}_{sourceColumn}");
                Grid.SetRow(cell, row);
                Grid.SetColumn(cell, col);
                grid.Children.Add(cell);
            }
        }
        var viewer = new ScrollViewer
        {
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollMode = ScrollMode.Enabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, VerticalScrollMode = ScrollMode.Disabled,
            Content = grid,
        };
        AutomationProperties.SetName(viewer, $"Table, {height} rows, {width} columns");
        return viewer;
    }
}
