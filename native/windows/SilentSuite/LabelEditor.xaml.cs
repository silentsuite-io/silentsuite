// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace SilentSuite;

public sealed partial class LabelEditor : UserControl
{
    private MainPage? page;
    private List<string> labels = [];
    private bool editable;

    public LabelEditor() => InitializeComponent();

    internal void Fill(string[] initial, bool writable, string fieldId = "LabelsBox")
    {
        labels = [.. initial];
        editable = writable;
        AutomationProperties.SetAutomationId(NewLabel, fieldId);
        NewLabel.Visibility = writable ? Visibility.Visible : Visibility.Collapsed;
        Visibility = writable || labels.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    internal void Connect(MainPage current)
    {
        page = current;
        ShowLabels();
    }

    internal string[] Value => LabelData.Append(labels, NewLabel.Text);

    internal static string Hex(Windows.UI.Color color) => $"#{color.R:x2}{color.G:x2}{color.B:x2}";

    private void OnLabelKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter) return;
        e.Handled = true;
        labels = [.. Value];
        NewLabel.Text = "";
        ShowLabels();
        if (Chips.Children.LastOrDefault() is Border last) last.StartBringIntoView();
    }

    private void ShowLabels()
    {
        if (page is not { } current) return;
        Chips.Children.Clear();
        foreach (var text in labels)
        {
            var chip = current.LabelChip(text);
            var contents = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5 };
            contents.Children.Add(new Icon { Symbol = "tag", FontSize = 12, Foreground = chip.Ink });
            contents.Children.Add(new TextBlock
            {
                Text = text, FontSize = 12, Foreground = chip.Ink, VerticalAlignment = VerticalAlignment.Center,
            });
            var pill = new Border
            {
                Background = chip.Fill, CornerRadius = new CornerRadius(12),
                Padding = new Thickness(8, 3, 8, 3), Child = contents, VerticalAlignment = VerticalAlignment.Center,
            };
            if (editable)
            {
                Button ActionButton(string symbol) => new Button
                {
                    Style = (Style)Application.Current.Resources["TinyButton"],
                    Tag = symbol, Width = 18, Height = 18, FontSize = 12, Foreground = chip.Ink,
                };
                var palette = ActionButton("palette");
                AutomationProperties.SetName(palette, $"Change label color: {text}");
                void Describe() => AutomationProperties.SetHelpText(palette,
                    $"Background {Hex(chip.Fill.Color)}, text {Hex(chip.Ink.Color)}");
                palette.Loaded += (_, _) =>
                {
                    current.LabelColorsChanged += Describe;
                    Describe();
                };
                palette.Unloaded += (_, _) => current.LabelColorsChanged -= Describe;
                palette.Click += async (_, _) =>
                {
                    await current.ChangeLabelColor(text, palette);
                    if (palette.IsLoaded) palette.Focus(FocusState.Keyboard);
                };
                contents.Children.Add(palette);
                var index = Chips.Children.Count;
                var remove = ActionButton("x");
                AutomationProperties.SetName(remove, $"Remove label: {text}");
                remove.Click += (_, _) =>
                {
                    labels.RemoveAt(index);
                    ShowLabels();
                    NewLabel.Focus(FocusState.Programmatic);
                };
                contents.Children.Add(remove);
            }
            Chips.Children.Add(pill);
        }
    }
}
