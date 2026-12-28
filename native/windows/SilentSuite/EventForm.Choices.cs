// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class EventForm
{
    private string? selectedCalendar;
    // Null means floating time. Keep the actual ID separate from its display label.
    private string? eventZone = Dates.Zone;

    internal bool ZoneOpen => EventZone.IsDropDownOpen;

    private void ShowZone()
    {
        var label = eventZone ?? "Floating time";
        EventZone.ItemsSource = new[] { label };
        EventZone.SelectedIndex = 0;
        AutomationProperties.GetDescribedBy(EventZone).Add(ZoneText);
        ShowZoneHint();
    }

    private void ShowZoneHint()
    {
        var display = Dates.Zone;
        ZoneText.Text = eventZone is null
            ? $"Floating time keeps the same clock time in every zone. Your calendar shows {display}."
            : $"Event time zone is {eventZone}. Your calendar shows {display}.";
        ZoneText.Visibility = VisibleIf(eventZone != display);
        ToolTipService.SetToolTip(EventZone, eventZone ?? "Floating time");
    }

    private async void LoadZones(object sender, RoutedEventArgs args)
    {
        if (!CanWrite) return;
        string[] names;
        try
        {
            names = await core.TimeZones();
        }
        catch (CoreException)
        {
            if (IsLoaded)
            {
                ZoneText.Text = "Time zones could not be loaded. The original time zone will be kept.";
                ZoneText.Visibility = Visibility.Visible;
            }
            return;
        }
        if (!IsLoaded || EventZone.IsEnabled) return;
        Loaded -= LoadZones;
        // A valid fixed offset or alias can be absent from the picker. Only the core
        // decides which schedules it can change safely.
        var index = eventZone is null ? -1 : Array.IndexOf(names, eventZone);
        var labels = names.Select(name => name.Replace('_', ' ')).ToArray();
        if (index < 0) labels = [.. labels, eventZone ?? "Floating time"];
        EventZone.ItemsSource = labels;
        EventZone.SelectedIndex = index < 0 ? names.Length : index;
        EventZone.IsEnabled = true;
        var stored = eventZone;
        EventZone.SelectionChanged += (_, _) =>
        {
            var choice = EventZone.SelectedIndex;
            if (choice < 0) return;
            eventZone = choice == names.Length ? stored : names[choice];
            ShowZoneHint();
        };
    }

    private void FillCalendars(string id)
    {
        if (!IsNew && CanWrite)
        {
            Loaded += (_, _) => RefreshMoves();
            CollectionField.OnChoice(ShowMoveHint);
        }
        var choices = collections.Where(c => c.CanWrite).ToArray();
        // Three 156-pixel pills plus spacing fit the editor at its narrowest width.
        if (choices.Length is 0 or > 3 || !CanWrite || (!IsNew && !choices.Any(c => c.Id == id)))
        {
            CalendarPills.Visibility = Visibility.Collapsed;
            CollectionField.Visibility = Visibility.Visible;
            CollectionField.Fill("Calendar", collections, id, IsNew);
            return;
        }
        var current = choices.FirstOrDefault(c => c.Id == id) ?? choices[0];
        foreach (var calendar in choices)
        {
            var label = new Grid { ColumnSpacing = 8 };
            label.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            label.ColumnDefinitions.Add(new ColumnDefinition());
            label.Children.Add(new Ellipse
            {
                Fill = calendar.Brush, Width = 12, Height = 12, VerticalAlignment = VerticalAlignment.Center,
                Stroke = new SolidColorBrush(Windows.UI.Color.FromArgb(110, 255, 255, 255)), StrokeThickness = 1,
            });
            var text = new TextBlock
            {
                Text = calendar.Name, FontSize = 12, FontWeight = FontWeights.SemiBold,
                TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center,
            };
            Grid.SetColumn(text, 1);
            label.Children.Add(text);
            var pill = new RadioButton
            {
                Style = (Style)Resources["CalendarPill"], Content = label, GroupName = "EventCalendar",
                Tag = calendar.Id, IsEnabled = IsNew,
            };
            AutomationProperties.SetName(pill, calendar.Name);
            AutomationProperties.SetHelpText(pill, IsNew ? CalendarHeading.Text : "Calendar cannot be changed for an existing event.");
            var index = CalendarOptions.Children.Count;
            AutomationProperties.SetAutomationId(pill, $"CalendarOption{index + 1}");
            pill.PreviewKeyDown += (_, e) =>
            {
                if (e.Key is not (VirtualKey.Left or VirtualKey.Right)) return;
                e.Handled = true;
                var step = e.Key == VirtualKey.Left ? -1 : 1;
                for (var n = 1; n < choices.Length; n++)
                {
                    var next = (RadioButton)CalendarOptions.Children[(index + n * step + choices.Length) % choices.Length];
                    if (!next.IsEnabled) continue;
                    next.IsChecked = true;
                    next.Focus(FocusState.Keyboard);
                    break;
                }
            };
            ToolTipService.SetToolTip(pill, calendar.Name);
            pill.Checked += (_, _) =>
            {
                selectedCalendar = calendar.Id;
                pill.Background = pill.BorderBrush = calendar.Brush;
                pill.Foreground = CalendarInk(calendar.Brush);
                ShowMoveHint();
            };
            pill.Unchecked += (_, _) =>
            {
                pill.ClearValue(BackgroundProperty);
                pill.ClearValue(BorderBrushProperty);
                pill.ClearValue(ForegroundProperty);
            };
            CalendarOptions.Children.Add(pill);
            pill.IsChecked = calendar == current;
        }
    }

    // User-selected colors can be almost white or almost black.
    private static SolidColorBrush CalendarInk(SolidColorBrush fill)
    {
        static double Linear(double channel) => channel <= 0.04045 ? channel / 12.92 : Math.Pow((channel + 0.055) / 1.055, 2.4);
        var c = fill.Color;
        var luminance = 0.2126 * Linear(c.R / 255d) + 0.7152 * Linear(c.G / 255d) + 0.0722 * Linear(c.B / 255d);
        return new SolidColorBrush(luminance > 0.179 ? Microsoft.UI.Colors.Black : Microsoft.UI.Colors.White);
    }
}
