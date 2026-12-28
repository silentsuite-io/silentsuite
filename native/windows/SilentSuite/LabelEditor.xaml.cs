// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class LabelEditor : UserControl
{
    private MainPage? page;
    private List<string> labels = [];
    private bool editable;

    private int request;
    private int selected;
    private string[] matches = [];
    private bool refreshed;
    private bool suggesting;
    private bool committing;

    public LabelEditor()
    {
        InitializeComponent();
        Unloaded += (_, _) => DismissSuggestions();
    }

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

    private bool CanSuggest => editable && IsLoaded && NewLabel.IsEnabled &&
        NewLabel.FocusState != FocusState.Unfocused && page?.CanSuggest(this) == true;

    private void OnLabelFocus(object sender, RoutedEventArgs e) => Suggest();
    private void OnLabelBlur(object sender, RoutedEventArgs e) => DismissSuggestions();
    private void OnTyping(TextBox sender, TextBoxTextChangingEventArgs args)
    {
        if (committing || !CanSuggest) return;
        // Invalidate the old choice synchronously, but change the visual tree after TextChanging.
        suggesting = false;
        var id = ++request;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (id == request) Suggest();
        });
    }

    internal bool DismissSuggestions()
    {
        var visible = matches.Length > 0;
        request++;
        suggesting = false;
        matches = [];
        Options.Children.Clear();
        Matches.Visibility = Visibility.Collapsed;
        return visible;
    }

    private void Suggest()
    {
        DismissSuggestions();
        if (!CanSuggest || page is not { } current) return;
        suggesting = true;
        _ = Read(current);
        if (refreshed) return;
        refreshed = true;
        _ = Refresh(current);
    }

    // History is optional. Local matches and the draft remain usable during a remote read.
    private async Task Refresh(MainPage current)
    {
        var owner = current.TaskSession;
        try { await current.RefreshLabelSuggestions(); }
        catch (CoreException) { return; }
        if (suggesting && CanSuggest && ReferenceEquals(owner, current.TaskSession))
            await Read(current);
    }

    private async Task Read(MainPage current)
    {
        var id = ++request;
        var owner = current.TaskSession;
        var query = NewLabel.Text;
        string[] result;
        try { result = await current.LabelSuggestions(query, [.. labels]); }
        catch (CoreException) { return; }
        if (id != request || !CanSuggest || !ReferenceEquals(owner, current.TaskSession) || query != NewLabel.Text) return;
        var next = result.Take(6).ToArray();
        if (matches.SequenceEqual(next)) return;
        var previous = matches.ElementAtOrDefault(selected);
        matches = next;
        Options.Children.Clear();
        Matches.Visibility = matches.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        foreach (var label in matches)
        {
            // Keep focus on the input through pointer release so blur cannot remove the click target.
            var option = new Button
            {
                Content = new TextBlock { Text = label, TextTrimming = TextTrimming.CharacterEllipsis },
                IsTabStop = false, AllowFocusOnInteraction = false,
            };
            AutomationProperties.SetName(option, $"Suggest {label}");
            option.Click += (_, _) =>
            {
                if (suggesting && CanSuggest && Options.Children.Contains(option)) Commit(label);
            };
            Options.Children.Add(option);
        }
        if (matches.Length > 0)
            Highlight(previous is null ? 0 : Math.Max(0, Array.IndexOf(matches, previous)));
    }

    private void Highlight(int index)
    {
        selected = index;
        for (var i = 0; i < matches.Length; i++)
        {
            var button = (Button)Options.Children[i];
            button.Style = (Style)Resources[i == index ? "HighlightedMatch" : "Match"];
            AutomationProperties.SetItemStatus(button, i == index ? "Selected" : "");
        }
        Options.Children[index].StartBringIntoView();
        FrameworkElementAutomationPeer.FromElement(NewLabel)?.RaiseNotificationEvent(
            AutomationNotificationKind.Other, AutomationNotificationProcessing.MostRecent,
            $"{matches[index]}, {index + 1} of {matches.Length}", "LabelSuggestions");
    }

    private void OnLabelKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && DismissSuggestions())
        {
            e.Handled = true;
            return;
        }
        if (suggesting && matches.Length > 0 && e.Key is VirtualKey.Up or VirtualKey.Down)
        {
            e.Handled = true;
            Highlight((selected + matches.Length + (e.Key == VirtualKey.Up ? -1 : 1)) % matches.Length);
            return;
        }
        if (e.Key != VirtualKey.Enter) return;
        e.Handled = true;
        Commit(suggesting && CanSuggest ? matches.ElementAtOrDefault(selected) : null);
    }

    private void Commit(string? choice)
    {
        if (choice is null) labels = [.. Value];
        else labels.Add(choice);
        DismissSuggestions();
        committing = true;
        NewLabel.Text = "";
        committing = false;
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
                palette.Click += async (_, _) => await current.ChangeLabelColor(text, palette);
                contents.Children.Add(palette);
                var index = Chips.Children.Count;
                var remove = ActionButton("x");
                AutomationProperties.SetName(remove, $"Remove label: {text}");
                remove.Click += (_, _) =>
                {
                    labels.RemoveAt(index);
                    ShowLabels();
                    if (NewLabel.FocusState == FocusState.Unfocused) NewLabel.Focus(FocusState.Programmatic);
                    else Suggest();
                };
                contents.Children.Add(remove);
            }
            Chips.Children.Add(pill);
        }
    }
}
