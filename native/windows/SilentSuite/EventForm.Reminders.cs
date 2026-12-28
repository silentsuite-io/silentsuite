// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;

namespace SilentSuite;

public sealed partial class EventForm
{
    private const string MinuteError = "Enter whole minutes from 0 to 525600.";
    private static readonly int[] presets = [0, 5, 15, 30, 60, 1440];

    private void OnAddReminder(object sender, RoutedEventArgs e)
    {
        if (!CanWrite || !reminders.CanAdd) return;
        reminders.Add();
        ShowReminders(focusLast: true);
    }

    private void ShowMinuteError()
    {
        ReminderError.Text = MinuteError;
        ReminderError.Visibility = VisibleIf(!reminders.Valid);
    }

    private void ShowReminders(bool focusLast = false)
    {
        ReminderRows.Children.Clear();
        NoReminders.Visibility = VisibleIf(reminders.Rows.Count == 0);
        ReminderRows.Visibility = VisibleIf(reminders.Rows.Count > 0);
        AddReminder.Visibility = VisibleIf(CanWrite);
        AddReminder.IsEnabled = CanWrite && reminders.CanAdd;
        ReminderLimit.Visibility = VisibleIf(CanWrite && !reminders.CanAdd);
        ShowMinuteError();

        for (var i = 0; i < reminders.Rows.Count; i++)
        {
            var number = i + 1;
            var row = reminders.Rows[i];
            var grid = new Grid { Style = (Style)Resources["ReminderRowStyle"] };
            ReminderRows.Children.Add(grid);
            if (row.Value.Minutes is not { } minutes)
            {
                var message = new TextBlock
                {
                    Text = "Imported reminder kept unchanged. Edit it in its original calendar app.",
                    TextWrapping = TextWrapping.Wrap, Margin = new Thickness(4),
                };
                AutomationProperties.SetAutomationId(message, $"ImportedReminder{number}");
                grid.Children.Add(message);
                continue;
            }

            grid.ColumnDefinitions.Add(new ColumnDefinition());
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var choice = new ComboBox
            {
                HorizontalAlignment = HorizontalAlignment.Stretch, MinHeight = 40, IsEnabled = CanWrite,
            };
            AutomationProperties.SetName(choice, $"Reminder {number}");
            AutomationProperties.SetAutomationId(choice, $"Reminder{number}");
            grid.Children.Add(choice);
            var field = IsAllDay ? DayReminder(row, number, minutes, choice) : TimedReminder(row, number, minutes, choice);
            Grid.SetColumn(field, 1);
            grid.Children.Add(field);
            if (!CanWrite) continue;
            var remove = new Button
            {
                Style = (Style)Application.Current.Resources["TinyButton"],
                Tag = "x", Width = 32, Height = 32, FontSize = 16,
            };
            AutomationProperties.SetName(remove, $"Remove reminder {number}");
            AutomationProperties.SetAutomationId(remove, $"RemoveReminder{number}");
            remove.Click += (_, _) =>
            {
                reminders.Rows.Remove(row);
                ShowReminders();
                AddReminder.Focus(FocusState.Keyboard);
            };
            Grid.SetColumn(remove, 2);
            grid.Children.Add(remove);
            if (focusLast && number == reminders.Rows.Count)
            {
                // A new ComboBox cannot take focus before it joins the tree.
                choice.Loaded += FocusAdded;
                void FocusAdded(object sender, RoutedEventArgs args)
                {
                    choice.Loaded -= FocusAdded;
                    if (choice.Focus(FocusState.Keyboard)) choice.StartBringIntoView();
                }
            }
        }
    }

    private FrameworkElement TimedReminder(ReminderDraft.Row row, int number, int minutes, ComboBox choice)
    {
        var index = row.CustomText is null ? Array.IndexOf(presets, minutes) : -1;
        choice.ItemsSource = new[] { "At start", "5 minutes before", "15 minutes before", "30 minutes before",
            "1 hour before", "1 day before", "Custom…" };
        var selected = index < 0 ? presets.Length : index;
        choice.SelectedIndex = selected;
        // A text field lets Ctrl+S validate exactly what is visible, including an
        // incomplete or fractional entry, before a numeric control could round it.
        var box = new TextBox
        {
            Width = 96, MinHeight = 40, IsReadOnly = !CanWrite,
            InputScope = new InputScope { Names = { new InputScopeName { NameValue = InputScopeNameValue.Digits } } },
            Text = row.CustomText ?? minutes.ToString(CultureInfo.InvariantCulture),
        };
        AutomationProperties.SetName(box, $"Custom reminder {number} minutes before");
        AutomationProperties.SetAutomationId(box, $"ReminderMinutes{number}");
        var custom = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = 8, Visibility = VisibleIf(index < 0),
            Children = { box, new TextBlock { Text = "minutes before", VerticalAlignment = VerticalAlignment.Center } },
        };
        box.TextChanging += (_, _) =>
        {
            if (choice.SelectedIndex != presets.Length || box.Text == row.CustomText) return;
            row.Custom(box.Text);
            ShowMinuteError();
        };
        choice.SelectionChanged += (_, _) =>
        {
            if (choice.SelectedIndex < 0 || choice.SelectedIndex == selected) return;
            selected = choice.SelectedIndex;
            var isCustom = selected == presets.Length;
            custom.Visibility = VisibleIf(isCustom);
            if (isCustom)
            {
                row.Custom("10");
                box.Text = "10";
                box.Focus(FocusState.Keyboard);
                box.SelectAll();
            }
            else row.Set(presets[selected]);
            ShowMinuteError();
        };
        return custom;
    }

    private FrameworkElement DayReminder(ReminderDraft.Row row, int number, int minutes, ComboBox choice)
    {
        var (days, clock) = ReminderDraft.DayAndTime(minutes);
        var options = new List<int> { 0, 1, 2, 7 };
        if (!options.Contains(days)) options.Add(days);
        choice.ItemsSource = options.Select(day => day switch
        {
            0 => "On the day",
            1 => "1 day before",
            7 => "1 week before",
            _ => $"{day} days before",
        }).ToArray();
        choice.SelectedIndex = options.IndexOf(days);
        var time = new TimePicker
        {
            ClockIdentifier = Dates.Uses24Hours ? "24HourClock" : "12HourClock",
            SelectedTime = TimeSpan.FromMinutes(clock), IsEnabled = CanWrite, MinHeight = 40,
        };
        AutomationProperties.SetName(time, $"Reminder {number} time");
        AutomationProperties.SetAutomationId(time, $"ReminderTime{number}");
        void Update()
        {
            if (choice.SelectedIndex < 0 || time.SelectedTime is not { } at) return;
            AutomationProperties.SetHelpText(time, at.ToString(@"hh\:mm", CultureInfo.InvariantCulture));
            var changed = options[choice.SelectedIndex] * 1440 - (int)at.TotalMinutes;
            if (row.Value.Minutes != changed) row.Set(changed);
        }
        Update();
        choice.SelectionChanged += (_, _) => Update();
        time.SelectedTimeChanged += (_, _) => Update();
        return time;
    }
}
