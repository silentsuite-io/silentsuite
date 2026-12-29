// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class WeekView : UserControl
{
    private readonly DispatcherTimer timer = new();
    private double hourHeight = 48;
    private int firstHour;
    private int lastHour;
    private DayEvents[] week = [];
    private EventButtons? buttons;

    internal Func<bool>? HasArmedTask { get; set; }
    internal event Action<DateTime, DateTime>? NewRequested;
    internal event Action<Occurrence, DateTime, DateTime>? MoveRequested;

    public WeekView()
    {
        InitializeComponent();
        Hours.PointerMoved += OnMove;
        Hours.PointerReleased += OnRelease;
        Hours.PointerCaptureLost += (_, _) => CancelSelection();
        var escape = new KeyboardAccelerator { Key = VirtualKey.Escape };
        escape.Invoked += (_, e) =>
        {
            if (pointer is null) return;
            e.Handled = true;
            CancelSelection();
        };
        KeyboardAccelerators.Add(escape);
        foreach (var grid in new[] { Top, Hours })
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(75) });
            for (var i = 0; i < 7; i++) grid.ColumnDefinitions.Add(new ColumnDefinition());
        }
        timer.Tick += (_, _) => ShowTime();
        Loaded += (_, _) => ShowTime();
        Unloaded += (_, _) =>
        {
            timer.Stop();
            CancelSelection();
        };
    }

    internal void Show(DayEvents[] days, EventButtons events)
    {
        if (week.Length == 0 || days[0].Date != week[0].Date) Scroller.ChangeView(null, 0, null, true);
        week = days;
        buttons = events;
        firstHour = (int)(Dates.Settings?.DayStartHour ?? 7);
        lastHour = (int)(Dates.Settings?.DayEndHour ?? 23);
        foreach (var day in days)
        {
            foreach (var span in events.On(day).Select(item => item.Span).OfType<EventSpan.Timed>())
            {
                var (start, end) = DayLayout.MinutesOn(span, day.Date);
                firstHour = Math.Min(firstHour, start / 60);
                lastHour = Math.Max(lastHour, (end + 59) / 60);
            }
        }
        Render(events);
    }

    private double HeightOfHour => Math.Clamp(Scroller.ActualHeight / (lastHour - firstHour), 48, 72);

    private void OnScrollerSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (buttons is not null && hourHeight != HeightOfHour) Render(buttons);
    }

    private void Render(EventButtons events)
    {
        CancelSelection();
        hourHeight = HeightOfHour;
        Top.Children.Clear();
        Hours.Children.Clear();
        Hours.RowDefinitions.Clear();
        var culture = CultureInfo.CurrentCulture;
        var format = Dates.Uses24Hours ? "HH" : "h tt";
        for (var hour = firstHour; hour < lastHour; hour++)
        {
            Hours.RowDefinitions.Add(new RowDefinition { Height = new GridLength(hourHeight) });
            var line = new Border { Style = StyleFor("Line") };
            Grid.SetColumnSpan(line, 8);
            Place(Hours, line, hour - firstHour, 0);
            if (hour == firstHour) continue;
            var at = new TimeOnly(hour, 0);
            var label = new TextBlock { Text = at.ToString(format, culture), Style = StyleFor("Hour") };
            AutomationProperties.SetName(label, Dates.Time(Dates.Today.ToDateTime(at)));
            Place(Hours, label, hour - firstHour, 0);
        }

        for (var i = 0; i < week.Length; i++) ShowDay(week[i], i + 1, events);
        var allDay = week.Select(day => events.On(day).Where(item => item.Span is EventSpan.AllDay).ToArray()).ToArray();
        foreach (var (item, column, width, row) in DayLayout.Bars(allDay))
        {
            var button = AllDayButton(events, item, week[column].Date);
            button.Margin = new Thickness(0, 86 + row * 22, 2, 0);
            Grid.SetColumnSpan(button, width);
            Place(Top, button, 0, column + 1);
        }

        foreach (var overlay in new FrameworkElement[] { Now, Selection })
        {
            Grid.SetRowSpan(overlay, lastHour - firstHour);
            Hours.Children.Add(overlay);
        }
        Selection.Visibility = Visibility.Collapsed;
        ShowTime();
    }

    private Button AllDayButton(EventButtons events, Occurrence item, CivilDate day)
    {
        var span = (EventSpan.AllDay)item.Span;
        var before = span.FirstDay.ToDate() < week[0].Date.ToDate();
        var after = span.LastDay.ToDate() > week[^1].Date.ToDate();
        var bar = new Grid();
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(before ? 10 : 0) });
        bar.ColumnDefinitions.Add(new ColumnDefinition());
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(after ? 10 : 0) });
        var button = events.Block(item, day, bar, 20);
        // Keep the continuation arrows in the hit target but outside the tinted area.
        button.BorderThickness = new Thickness(before ? 10 : 4, 0, after ? 10 : 0, 0);
        button.Padding = new Thickness(0);
        button.CornerRadius = new CornerRadius(0, after ? 0 : 4, after ? 0 : 4, 0);
        var label = new Border
        {
            Style = StyleFor("StartStripe"),
            BorderThickness = new Thickness(before ? 0 : 4, 0, 0, 0),
            CornerRadius = new CornerRadius(4, 0, 0, 4),
            Padding = new Thickness(4, 0, 4, 0),
            Child = EventButtons.Text(EventButtons.Caption(item), 12, true),
        };
        Place(bar, label, 0, 1);
        if (before) Place(bar, Continuation(left: true), 0, 0);
        if (after) Place(bar, Continuation(left: false), 0, 2);
        return button;
    }

    // Keep all three points inside the reserved 10 by 20 continuation column.
    private Microsoft.UI.Xaml.Shapes.Polygon Continuation(bool left)
    {
        var edge = left ? 10 : 0;
        return new Microsoft.UI.Xaml.Shapes.Polygon
        {
            Style = StyleFor("Continuation"),
            Points = new Microsoft.UI.Xaml.Media.PointCollection
            {
                new Windows.Foundation.Point(edge, 0), new Windows.Foundation.Point(10 - edge, 10),
                new Windows.Foundation.Point(edge, 20),
            },
        };
    }

    private void ShowTime()
    {
        timer.Stop();
        var now = Dates.Now;
        var index = Array.FindIndex(week, day => day.Date == Dates.Today.ToCivil());
        Now.Visibility = Visibility.Collapsed;
        if (index < 0 || !IsLoaded || Visibility != Visibility.Visible) return;
        if (now.Hour >= firstHour && now.Hour < lastHour)
        {
            Grid.SetColumn(Now, index + 1);
            Now.Margin = new Thickness(-4, (now.Hour - firstHour + now.Minute / 60d) * hourHeight - 4, 0, 0);
            Now.Visibility = Visibility.Visible;
        }
        timer.Interval = TimeSpan.FromSeconds(60 - now.Second);
        timer.Start();
    }

    private void ShowDay(DayEvents events, int column, EventButtons buttons)
    {
        var day = events.Date.ToDate();
        var today = day == Dates.Today;
        var culture = CultureInfo.CurrentCulture;
        var header = new StackPanel { Margin = new Thickness(0, 12, 0, 0), Spacing = 4, VerticalAlignment = VerticalAlignment.Top };
        var name = new TextBlock
        {
            Text = day.ToString("ddd", culture).ToUpper(culture),
            Style = StyleFor(today ? "TodayName" : "Weekday"),
        };
        AutomationProperties.SetName(name, day.ToString("ddd d", culture));
        header.Children.Add(name);
        var circle = new Border
        {
            Width = 40, Height = 40, CornerRadius = new CornerRadius(20),
            Child = new TextBlock { Text = day.Day.ToString(culture), Style = StyleFor(today ? "TodayNumber" : "DayNumber") },
        };
        if (today) circle.Style = StyleFor("Today");
        header.Children.Add(circle);
        Place(Top, header, 0, column);

        var area = new Grid { Style = StyleFor("Day") };
        Grid.SetRowSpan(area, lastHour - firstHour);
        Place(Hours, area, 0, column);
        ConnectSelection(area, column);

        var timed = buttons.On(events).Where(o => o.Span is EventSpan.Timed)
            .Select(o => (Item: o, Minutes: DayLayout.MinutesOn((EventSpan.Timed)o.Span, events.Date)))
            .OrderBy(e => e.Minutes.Start).ToArray();
        var places = DayLayout.Arrange([.. timed.Select(e => e.Minutes)]);
        for (var i = 0; i < timed.Length; i++)
        {
            var (start, end) = timed[i].Minutes;
            var height = Math.Max(12, (end - start) * hourHeight / 60);
            var item = timed[i].Item;
            var content = Details(item, events.Date, height);
            var button = buttons.Block(item, events.Date, content, height);
            if (height >= 60)
            {
                button.VerticalContentAlignment = VerticalAlignment.Top;
                button.Padding = new Thickness(9, 2, 2, 4);
            }
            // Shift the event two pixels while keeping the lanes at 95% of the day width.
            var lanes = new Grid
            {
                Height = height,
                Margin = new Thickness(2, 1 + (start / 60d - firstHour) * hourHeight, -2, 0),
                VerticalAlignment = VerticalAlignment.Top,
            };
            for (var lane = 0; lane < places[i].Lanes; lane++) lanes.ColumnDefinitions.Add(new ColumnDefinition());
            lanes.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(places[i].Lanes / 19d, GridUnitType.Star) });
            Place(lanes, button, 0, places[i].Lane);
            if (item.CanMove && buttons.CalendarOf(item).Provider is null) ConnectSelection(button, column, item);
            area.Children.Add(lanes);
        }
    }

    private Grid Details(Occurrence item, CivilDate day, double height)
    {
        var content = new Grid();
        var title = EventButtons.Text(EventButtons.Caption(item), height < 34 ? 10.88 : 11.68, true);
        if (height < 36)
        {
            content.ColumnSpacing = 6;
            content.ColumnDefinitions.Add(new ColumnDefinition());
            content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            Place(content, title, 0, 0);
            var start = EventButtons.StartOn(item, day);
            if (start is not null)
            {
                var time = EventButtons.Text(start, 10.88);
                Place(content, time, 0, 1);
                // Preserve the start time on short events. The full title is still in the tooltip and accessible name.
                content.SizeChanged += (_, e) =>
                {
                    if (e.NewSize.Width < 86)
                    {
                        time.Visibility = Visibility.Collapsed;
                        Grid.SetColumnSpan(title, 2);
                        title.Text = (item.Repeats ? "↻ " : "") + start;
                    }
                    else
                    {
                        Grid.SetColumnSpan(title, 1);
                        title.Text = EventButtons.Caption(item);
                        time.Visibility = Visibility.Visible;
                    }
                };
            }
        }
        else
        {
            var lines = new StackPanel { Spacing = 1 };
            lines.Children.Add(title);
            lines.Children.Add(Detail("clock", EventButtons.TimesOn(item, day), EventButtons.StartOn(item, day), height >= 60));
            if (height >= 92 && item.Location.Length > 0) lines.Children.Add(Detail("map-pin", item.Location));
            content.Children.Add(lines);
        }
        return content;
    }

    private Grid Detail(string icon, string text, string? start = null, bool twoLines = false)
    {
        var line = new Grid { ColumnSpacing = 3 };
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        line.ColumnDefinitions.Add(new ColumnDefinition());
        var glyph = new Icon { Symbol = icon, Style = StyleFor("EventIcon") };
        Place(line, glyph, 0, 0);
        var value = EventButtons.Text(text, 11.68);
        Place(line, value, 0, 1);
        if (start is not null)
        {
            // Keep each time together. Short blocks still reserve their second line for the start.
            var available = new Windows.Foundation.Size(float.PositiveInfinity, float.PositiveInfinity);
            var firstLineWidth = 0d;
            if (twoLines)
            {
                glyph.VerticalAlignment = VerticalAlignment.Top;
                value.MaxLines = 2;
                value.Text = start + " –";
                value.Measure(available);
                firstLineWidth = value.DesiredSize.Width;
                value.Text = text;
            }
            value.Measure(available);
            var fullWidth = value.DesiredSize.Width;
            value.SizeChanged += (_, e) =>
            {
                var width = e.NewSize.Width;
                value.Text = width >= fullWidth ? text : !twoLines ? start
                    : text.Replace(" – ", width >= firstLineWidth ? " –\n" : "\n");
            };
        }
        return line;
    }

    private static void Place(Grid grid, FrameworkElement element, int row, int column)
    {
        Grid.SetRow(element, row);
        Grid.SetColumn(element, column);
        grid.Children.Add(element);
    }

    private Style StyleFor(string key) => (Style)Resources[key];

    // Keep pointer edits local until the user saves in the normal editor.
    private uint? pointer;
    private Occurrence? moving;
    private int originColumn;
    private double anchor;
    private bool resize;
    private DateTime start;
    private DateTime end;

    private void ConnectSelection(FrameworkElement source, int column, Occurrence? item = null)
    {
        source.AddHandler(PointerPressedEvent, new PointerEventHandler((_, e) =>
        {
            if (pointer is not null || !e.GetCurrentPoint(source).Properties.IsLeftButtonPressed) return;
            if (item is null && (!ReferenceEquals(e.OriginalSource, source) ||
                (buttons?.CanCreate != true && HasArmedTask?.Invoke() != true))) return;
            if (item is not null)
            {
                // The button normally captures the press. Take over the gesture,
                // including a plain click, but leave keyboard activation to the button.
                source.ReleasePointerCapture(e.Pointer);
                ((Button)source).Focus(FocusState.Pointer);
            }
            if (!Hours.CapturePointer(e.Pointer)) return;
            pointer = e.Pointer.PointerId;
            moving = item;
            originColumn = column;
            anchor = e.GetCurrentPoint(Hours).Position.Y;
            resize = item is not null && e.GetCurrentPoint(source).Position.Y >= source.ActualHeight - 6;
            e.Handled = true;
        }), true);
    }

    private int Minute(double y) => DayLayout.Snap(firstHour * 60 + y * 60 / hourHeight);

    internal void EndTaskPreview()
    {
        if (pointer is null) Selection.Visibility = Visibility.Collapsed;
    }

    internal DateTime? PreviewTask(PointerRoutedEventArgs e, int minutes)
    {
        EndTaskPreview();
        if (pointer is not null || !IsLoaded || Visibility != Visibility.Visible || week.Length != 7) return null;
        var viewport = e.GetCurrentPoint(Scroller).Position;
        var point = e.GetCurrentPoint(Hours).Position;
        if (viewport.Y < 0 || viewport.Y >= Scroller.ActualHeight || point.X < 75 || point.X >= Hours.ActualWidth
            || point.Y < 0 || point.Y >= Hours.ActualHeight) return null;
        var column = (int)((point.X - 75) * 7 / (Hours.ActualWidth - 75));
        var minute = Math.Clamp(Minute(point.Y), firstHour * 60, lastHour * 60 - 30);
        var at = week[column].Date.ToDate().ToDateTime(TimeOnly.MinValue).AddMinutes(minute);
        Grid.SetColumn(Selection, column + 1);
        Selection.Margin = new Thickness(0, (minute / 60d - firstHour) * hourHeight, 0, 0);
        Selection.Height = Math.Max(12, Math.Min(minutes * hourHeight / 60, Hours.ActualHeight - Selection.Margin.Top));
        SelectionTime.Text = Dates.Time(at);
        Selection.Visibility = Visibility.Visible;
        return at;
    }

    private void OnMove(object sender, PointerRoutedEventArgs e)
    {
        if (pointer != e.Pointer.PointerId) return;
        var point = e.GetCurrentPoint(Hours).Position;
        var width = (Hours.ActualWidth - 75) / 7;
        if (width <= 0) return;
        var column = moving is null || resize ? originColumn : Math.Clamp(1 + (int)((point.X - 75) / width), 1, 7);
        if (Selection.Visibility != Visibility.Visible && column == originColumn
            && Math.Abs(point.Y - anchor) < (moving is null ? 10 : 5)) return;
        var first = firstHour * 60;
        var last = lastHour * 60;
        var date = week[column - 1].Date.ToDate().ToDateTime(TimeOnly.MinValue);
        if (moving?.Span is EventSpan.Timed span)
        {
            var duration = span.End.ToDateTime() - span.Start.ToDateTime();
            if (resize)
            {
                start = span.Start.ToDateTime();
                end = date.AddMinutes(Math.Clamp(Minute(point.Y), first, last));
                if (end < start.AddMinutes(30)) end = start.AddMinutes(30);
                if (end > date.AddMinutes(last)) end = date.AddMinutes(last);
            }
            else
            {
                var minute = DayLayout.MovedStart(span.Start.Hour * 60 + span.Start.Minute, (point.Y - anchor) * 60 / hourHeight);
                start = date.AddMinutes(Math.Clamp(minute, first, last - duration.TotalMinutes));
                end = start + duration;
            }
        }
        else
        {
            var a = Math.Clamp(Minute(anchor), first, last);
            var b = Math.Clamp(Minute(point.Y), first, last);
            start = date.AddMinutes(Math.Min(Math.Min(a, b), last - 30));
            end = date.AddMinutes(Math.Max(a, b));
            if (end == start) end = start.AddMinutes(30);
        }
        Grid.SetColumn(Selection, column);
        Selection.Margin = new Thickness(0, ((start - date).TotalHours - firstHour) * hourHeight, 0, 0);
        Selection.Height = Math.Max(12, (end - start).TotalHours * hourHeight);
        SelectionTime.Text = $"{start:t} – {end:t}";
        Selection.Visibility = Visibility.Visible;
    }

    private void OnRelease(object sender, PointerRoutedEventArgs e)
    {
        if (pointer != e.Pointer.PointerId) return;
        var item = moving;
        var drawn = Selection.Visibility == Visibility.Visible;
        var at = week[originColumn - 1].Date.ToDate().ToDateTime(TimeOnly.MinValue)
            .AddMinutes(Math.Clamp(Minute(anchor), firstHour * 60, lastHour * 60 - 30));
        CancelSelection();
        if (item is null) NewRequested?.Invoke(drawn ? start : at, drawn ? end : at.AddHours(1));
        else if (drawn) MoveRequested?.Invoke(item, start, end);
        else buttons?.Open(item);
    }

    private void CancelSelection()
    {
        var captured = pointer;
        pointer = null;
        moving = null;
        Selection.Visibility = Visibility.Collapsed;
        if (captured is not null) Hours.ReleasePointerCaptures();
    }
}
