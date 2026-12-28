// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class MonthView : UserControl
{
    public const int DayCount = 42; // The sidebar always needs six weeks.
    private const int MaxRows = 4;
    private const int RowStep = 30;
    private DateOnly month;
    private readonly Dictionary<DateOnly, Button> cells = [];
    private Button? stop;

    internal event Action<DateOnly>? DayPicked;

    public MonthView() => InitializeComponent();

    internal void Show(DateOnly selected, DayEvents[] days, EventButtons buttons)
    {
        var first = new DateOnly(selected.Year, selected.Month, 1);
        var focused = cells.FirstOrDefault(pair => pair.Value.FocusState != FocusState.Unfocused).Key;
        cells.Clear();
        if (month != first) Scroller.ChangeView(null, 0, null, true);
        month = first;
        Weeks.Children.Clear();
        for (var i = 0; i < days.Length && days[i].Date.ToDate() < first.AddMonths(1); i += 7)
        {
            Weeks.Children.Add(Week(days[i..(i + 7)], i == 0, buttons));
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
        next.IsTabStop = true;
        next.Focus(FocusState.Keyboard);
        if (stop is not null && stop != next) stop.IsTabStop = false;
        stop = next;
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => FitWeeks();

    private void FitWeeks()
    {
        // Give dense weeks their minimum first, then split the rest equally.
        var remaining = Scroller.ActualHeight;
        var count = Weeks.Children.Count;
        foreach (var row in Weeks.Children.Cast<Grid>().OrderByDescending(row => row.MinHeight))
        {
            row.Height = Math.Max(row.MinHeight, remaining / count);
            remaining -= row.Height;
            count--;
        }
    }

    private Grid Week(DayEvents[] days, bool first, EventButtons buttons)
    {
        var grid = new Grid { Style = (Style)Resources["WeekLine"], MinHeight = 104 };
        var top = first ? 60 : 43;
        var hidden = new int[7];
        for (var column = 0; column < 7; column++)
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            Place(Cell(days[column].Date.ToDate(), first), column);
        }
        foreach (var (item, column, width, row) in DayLayout.Bars(days.Select(buttons.On).ToArray()))
        {
            if (row >= MaxRows)
            {
                for (var i = column; i < column + width; i++) hidden[i]++;
                continue;
            }
            var date = days[column].Date;
            var caption = EventButtons.Caption(item);
            if (width == 1 && EventButtons.StartOn(item, date) is { } time) caption = $"{time} {caption}";
            var button = buttons.Block(item, date, EventButtons.Text(caption, 11.68), 22);
            // Schedule-X scales the bar by the inner width of each day it spans.
            button.Margin = new Thickness(7, top + row * RowStep, 3 + width * 13, 0);
            Grid.SetColumnSpan(button, width);
            Place(button, column);
            grid.MinHeight = Math.Max(grid.MinHeight, top + (row + 1) * RowStep + 2);
        }

        for (var i = 0; i < hidden.Length; i++)
        {
            if (hidden[i] == 0) continue;
            var date = days[i].Date.ToDate();
            var text = hidden[i] == 1 ? "+ 1 event" : $"+ {hidden[i]} events";
            var more = new Button
            {
                Style = (Style)Resources["More"],
                Content = EventButtons.Text(text, 11.2, true),
                MinHeight = 26,
                Padding = new Thickness(6, 2, 6, 2),
                VerticalAlignment = VerticalAlignment.Top,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                Margin = new Thickness(4, top + MaxRows * RowStep, 4, 0),
            };
            AutomationProperties.SetName(more, $"{text}, {date:D}");
            more.Click += (_, _) => DayPicked?.Invoke(date);
            Place(more, i);
            grid.MinHeight = top + (MaxRows + 1) * RowStep;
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
            header.Children.Add(new TextBlock
            {
                Text = date.ToString("ddd", culture).ToUpper(culture),
                Style = (Style)Resources["Weekday"],
            });
        }
        header.Children.Add(new Border
        {
            Style = (Style)Resources[today ? "Today" : "Number"],
            Child = new TextBlock
            {
                Text = date.Day.ToString(culture),
                Style = (Style)Resources[today ? "TodayDate" : "Date"],
            },
        });
        var cell = new Button { Style = (Style)Resources["Cell"], Content = header, Tag = date, IsTabStop = false };
        cells.Add(date, cell);
        cell.KeyDown += OnDateKey;
        AutomationProperties.SetName(cell, $"Show week of {date:D}");
        cell.Click += (_, _) => DayPicked?.Invoke(date);
        return cell;
    }
}
