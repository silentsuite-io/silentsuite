// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;
using Windows.UI.ViewManagement;

namespace SilentSuite;

public sealed partial class MonthView : UserControl
{
    public const int DayCount = 42; // The sidebar always needs six weeks.
    private readonly UISettings settings = new();
    private readonly List<Action<MonthLayout>> arrange = [];
    private MonthLayout? layout;
    private DateOnly month;
    private readonly Dictionary<DateOnly, Button> cells = [];
    private Button? stop;

    internal event Action<DateOnly>? DayPicked;

    public MonthView()
    {
        InitializeComponent();
        Loaded += (_, _) =>
        {
            settings.TextScaleFactorChanged += OnTextScaleChanged;
            FitWeeks();
        };
        Unloaded += (_, _) => settings.TextScaleFactorChanged -= OnTextScaleChanged;
    }

    private void OnTextScaleChanged(UISettings sender, object args) => DispatcherQueue.TryEnqueue(FitWeeks);

    internal void Show(DateOnly selected, DayEvents[] days, EventButtons buttons)
    {
        var first = new DateOnly(selected.Year, selected.Month, 1);
        var focused = cells.FirstOrDefault(pair => pair.Value.FocusState != FocusState.Unfocused).Key;
        cells.Clear();
        if (month != first) Scroller.ChangeView(null, 0, null, true);
        month = first;
        layout = null;
        arrange.Clear();
        Weeks.Children.Clear();
        Weeks.RowDefinitions.Clear();
        for (var i = 0; i < days.Length && days[i].Date.ToDate() < first.AddMonths(1); i += 7)
        {
            var week = Week(days[i..(i + 7)], i == 0, buttons);
            Weeks.RowDefinitions.Add(new RowDefinition());
            Grid.SetRow(week, i / 7);
            Weeks.Children.Add(week);
        }
        stop = cells.GetValueOrDefault(focused) ?? cells[selected];
        stop.IsTabStop = true;
        if (focused != default) stop.Loaded += RestoreFocus;
        FitWeeks();
    }

    private void RestoreFocus(object sender, RoutedEventArgs e)
    {
        var cell = (Button)sender;
        cell.Loaded -= RestoreFocus;
        cell.Focus(FocusState.Keyboard);
    }

    // One Tab stop for the dates, like the smaller calendar in the sidebar.
    private void OnDateKey(object sender, KeyRoutedEventArgs e)
    {
        var step = e.Key switch
        {
            VirtualKey.Left => -1,
            VirtualKey.Right => 1,
            VirtualKey.Up => -7,
            VirtualKey.Down => 7,
            _ => 0,
        };
        if (step == 0 || sender is not Button { Tag: DateOnly date }) return;
        e.Handled = true;
        if (!cells.TryGetValue(date.AddDays(step), out var next)) return;
        FocusDate(next);
    }

    private void FocusDate(Button next)
    {
        next.IsTabStop = true;
        next.Focus(FocusState.Keyboard);
        if (stop is not null && stop != next) stop.IsTabStop = false;
        stop = next;
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => FitWeeks();

    private void FitWeeks()
    {
        var count = Weeks.Children.Count;
        if (count == 0) return;
        var next = MonthLayout.Fit(Scroller.ActualHeight, count, settings.TextScaleFactor);
        // The web's short-window rule excludes the 32-pixel Windows title strip.
        var minimum = XamlRoot?.Size.Height <= 480 + 32 ? Math.Max(88, next.Minimum) : next.Minimum;
        // Star rows share rounding pixels instead of adding a scrollbar at fractional DPI.
        Weeks.Height = Math.Max(Scroller.ActualHeight, count * minimum);
        if (layout == next) return;
        layout = next;
        foreach (var update in arrange) update(next);
    }

    private void ShowButton(Button button, DateOnly date, bool visible)
    {
        if (!visible && button.FocusState != FocusState.Unfocused) FocusDate(cells[date]);
        button.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
    }

    private Grid Week(DayEvents[] days, bool first, EventButtons buttons)
    {
        var grid = new Grid { Style = (Style)Resources["WeekLine"] };
        // Count actual bars below each possible cutoff. Multi-day bars can
        // leave holes above them, so subtracting the limit from totals is wrong.
        var hidden = new int[7, MonthLayout.MaxRows + 1];
        for (var column = 0; column < 7; column++)
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            Place(Cell(days[column].Date.ToDate(), first), column);
        }
        foreach (var (item, column, width, row) in DayLayout.Bars(days.Select(buttons.On).ToArray()))
        {
            for (var limit = 1; limit <= Math.Min(row, MonthLayout.MaxRows); limit++)
            {
                for (var i = column; i < column + width; i++) hidden[i, limit]++;
            }
            if (row >= MonthLayout.MaxRows) continue;
            var date = days[column].Date;
            var caption = EventButtons.Caption(item);
            if (width == 1 && EventButtons.StartOn(item, date) is { } time) caption = $"{time} {caption}";
            var label = EventButtons.Text(caption, 11.68);
            // An ellipsis after the time can hide the entire repeat marker in a narrow day.
            label.TextTrimming = TextTrimming.Clip;
            var button = buttons.Block(item, date, label, 22);
            Grid.SetColumnSpan(button, width);
            Place(button, column);
            arrange.Add(size =>
            {
                ShowButton(button, date.ToDate(), row < size.Limit);
                label.FontSize = size.Compact ? 10.88 : 11.68;
                button.Height = size.ChipHeight;
                button.Padding = size.Compact ? new Thickness(7, 0, 6, 0) : new Thickness(9, 0, 8, 0);
                // Schedule-X scales the bar by the inner width of each day it spans.
                button.Margin = new Thickness(7, size.Top(first) + row * size.Pitch, 3 + width * 13, 0);
            });
        }

        for (var i = 0; i < 7; i++)
        {
            if (hidden[i, 1] == 0) continue;
            var col = i;
            var date = days[i].Date.ToDate();
            var cell = cells[date];
            var label = EventButtons.Text("", 10.88, true);
            var more = new Button { Style = (Style)Resources["More"], Content = label };
            more.Click += (_, _) => DayPicked?.Invoke(date);
            Place(more, i);
            arrange.Add(size =>
            {
                var count = hidden[col, size.Limit];
                ShowButton(more, date, count > 0);
                cell.HorizontalContentAlignment = count > 0 ? HorizontalAlignment.Left : HorizontalAlignment.Center;
                if (count == 0) return;
                label.Text = $"+{count}";
                more.Height = 17 * size.Scale;
                more.Margin = new Thickness((size.Compact ? 32 : 40) * size.Scale, 3, 4, 0);
                var text = count == 1 ? "+ 1 event" : $"+ {count} events";
                AutomationProperties.SetName(more, $"{text}, {date:D}");
                ToolTipService.SetToolTip(more, $"{text}, {date:D}");
            });
        }
        return grid;

        void Place(Button button, int column)
        {
            Grid.SetColumn(button, column);
            grid.Children.Add(button);
        }
    }

    private Button Cell(DateOnly date, bool first)
    {
        var culture = CultureInfo.CurrentCulture;
        var today = date == Dates.Today;
        var header = new StackPanel();
        if (first)
        {
            var weekday = new TextBlock
            {
                Text = date.ToString("ddd", culture).ToUpper(culture),
                Style = (Style)Resources["Weekday"],
            };
            header.Children.Add(weekday);
            arrange.Add(size =>
            {
                weekday.Height = (size.Compact ? 10 : 17) * size.Scale;
                weekday.FontSize = size.Compact ? 9.6 : 11;
            });
        }
        var day = new TextBlock
        {
            Text = date.Day.ToString(culture),
            Style = (Style)Resources[today ? "TodayDate" : "Date"],
        };
        var number = new Border { Style = (Style)Resources[today ? "Today" : "Number"], Child = day };
        header.Children.Add(number);
        var cell = new Button { Style = (Style)Resources["Cell"], Content = header, Tag = date, IsTabStop = false };
        arrange.Add(size =>
        {
            cell.Padding = new Thickness(6, size.Compact ? 2 : 6, 6, 0);
            day.FontSize = size.Compact ? 11.2 : 12;
            var diameter = size.Compact ? 16.23 : (today ? 28 : 24);
            number.Width = number.Height = diameter * size.Scale;
        });
        cells.Add(date, cell);
        cell.KeyDown += OnDateKey;
        AutomationProperties.SetName(cell, $"Show week of {date:D}");
        cell.Click += (_, _) => DayPicked?.Invoke(date);
        return cell;
    }
}
