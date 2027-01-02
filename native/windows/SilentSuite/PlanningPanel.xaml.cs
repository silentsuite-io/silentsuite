// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class PlanningPanel : UserControl
{
    private MainPage page = null!;
    private CoreClient core = null!;
    private CalendarSection calendar = null!;
    private TaskEntry[] tasks = [];
    private Collection[] calendars = [];
    private TaskEntry? armed;
    private TextBlock? dragSource;
    private uint dragPointer;
    private int request;
    private bool open;
    private bool ready;
    private bool week;
    private bool loading;
    private string? zone;

    public PlanningPanel()
    {
        InitializeComponent();
        PlanRows.Children.Remove(Form);
        Width = 56;
    }

    internal void Connect(MainPage host, CoreClient client, CalendarSection section) =>
        (page, core, calendar) = (host, client, section);

    internal void Show(bool visible, bool reload)
    {
        if (!visible)
        {
            Visibility = Visibility.Collapsed;
            if (open) Close();
            ShowScheduled.IsChecked = false;
            Outcome("");
            return;
        }
        Visibility = Visibility.Visible;
        ShowPlanner.IsEnabled = page.PlanningSynced;
        if (!open || page.PlanningBusy) return;
        var wasReady = ready;
        ready = page.PlanningSynced;
        if (week != calendar.CanPlace || zone != Dates.Zone)
        {
            Disarm();
            week = calendar.CanPlace;
            reload = true;
        }
        if (!ready)
        {
            request++;
            loading = false;
            Disarm();
            tasks = [];
            PlanRows.Children.Clear();
            Body.Visibility = Visibility.Collapsed;
            HintText.Text = "Connect and finish syncing pending changes to plan tasks.";
            return;
        }
        Body.Visibility = Visibility.Visible;
        var destinations = calendar.Collections.Where(c => c.CanWrite).ToArray();
        if (!destinations.Select(c => (c.Id, c.Name, c.Hex)).SequenceEqual(calendars.Select(c => (c.Id, c.Name, c.Hex))))
        {
            var index = PlanCalendar.SelectedIndex;
            var previous = index >= 0 && index < calendars.Length ? calendars[index].Id : null;
            var selected = previous ?? calendar.Preferred;
            Disarm();
            calendars = destinations;
            var names = ImportReader.DestinationNames([.. calendars.Select(c => new ItemList(c.Id, c.Name, c.Hex, c.CanWrite))]);
            PlanCalendar.ItemsSource = PlaceCalendar.ItemsSource = calendars.Select(c => names[c.Id]).ToArray();
            var match = Array.FindIndex(calendars, c => c.Id == selected);
            PlanCalendar.SelectedIndex = match < 0 && previous is null && calendars.Length > 0 ? 0 : match;
            if (previous is not null && match < 0) Outcome("Choose a calendar you can add events to.");
            reload = true;
        }
        HintText.Text = calendars.Length == 0 ? "No calendar available"
            : !week ? "Switch to the week view to place tasks in a time slot."
            : "Drag a task into a time slot, or choose Place and then click a slot.";
        if (!wasReady || reload) Load();
    }

    internal void WeekChanged()
    {
        if (!open || page.PlanningBusy) return;
        if (week != calendar.CanPlace || zone != Dates.Zone) Show(true, reload: true);
    }

    private async void Load()
    {
        var check = ++request;
        var owner = page.TaskSession;
        var readZone = Dates.Zone;
        zone = readZone;
        loading = true;
        Body.IsEnabled = false;
        try
        {
            await page.Tasks.ChoicesWritten; // A list that was just hidden.
            var hidden = await core.DeviceValue("hidden.task");
            var excluded = hidden is null ? null : JsonSerializer.Deserialize<HashSet<string>>(hidden);
            var entries = await core.Tasks("", Dates.Today.ToCivil(), readZone);
            if (request != check || !ReferenceEquals(owner, page.TaskSession) || !open || !ready || page.PlanningBusy) return;
            tasks = [.. entries.Where(t => t.Progress is (TaskProgress.NeedsAction or TaskProgress.InProgress)
                && excluded?.Contains(t.ListId) != true)];
            if (armed is { } active && !tasks.Any(t => t.Id == active.Id && t.Revision == active.Revision && Reason(t) is null))
            {
                Disarm();
                Outcome("The task changed. Check it before placing it.");
            }
            Render();
        }
        catch (Exception error) when (error is CoreException or JsonException)
        {
            if (request != check) return;
            Disarm();
            tasks = [];
            PlanRows.Children.Clear();
            Outcome("Could not load tasks. Close and reopen the panel to check.");
        }
        finally
        {
            if (request == check)
            {
                loading = false;
                Body.IsEnabled = true;
            }
        }
    }

    private void OnOpen(object sender, RoutedEventArgs e)
    {
        open = true;
        Width = 288;
        ShowPlanner.Visibility = Visibility.Collapsed;
        PanelScroll.Visibility = Visibility.Visible;
        Show(true, reload: true);
        HidePlanner.Focus(FocusState.Keyboard);
    }

    private void OnClose(object sender, RoutedEventArgs e)
    {
        Close();
        ShowPlanner.Focus(FocusState.Keyboard);
    }

    private void Close()
    {
        ++request;
        open = ready = loading = false;
        Disarm();
        tasks = [];
        calendars = [];
        PlanCalendar.ItemsSource = PlaceCalendar.ItemsSource = null;
        PlanRows.Children.Clear();
        Width = 56;
        PanelScroll.Visibility = Visibility.Collapsed;
        ShowPlanner.Visibility = Visibility.Visible;
    }

    internal void Outcome(string text)
    {
        PlanOutcome.Text = text;
        PlanOutcome.Visibility = text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnFilter(object sender, RoutedEventArgs e)
    {
        Disarm();
        Render();
    }

    private void OnCalendar(object sender, SelectionChangedEventArgs e)
    {
        if (armed is not null) PlaceCalendar.SelectedIndex = PlanCalendar.SelectedIndex;
        else if (open && ready && !loading && PlanCalendar.SelectedIndex >= 0) Render();
    }

    private static string? Reason(TaskEntry task) => task.Repeats ? "Repeating tasks can’t be planned yet."
        : !task.CanWrite ? "This task list is read-only." : task.Waiting ? "Waiting for sync." : null;

    private static string DueDate(DateOnly date) => (date.DayNumber - Dates.Today.DayNumber) switch
    {
        0 => "today",
        1 => "tomorrow",
        -1 => "yesterday",
        >= 2 and <= 6 => date.ToString("ddd", CultureInfo.CurrentCulture),
        _ => date.ToString("MMM d", CultureInfo.CurrentCulture),
    };

    private void Render(string? focusTask = null)
    {
        StopDrag();
        DetachForm();
        PlanRows.Children.Clear();
        foreach (var task in tasks)
        {
            if (ShowScheduled.IsChecked != true && task.Labels.Contains("Scheduled", StringComparer.OrdinalIgnoreCase)) continue;
            var active = armed?.Id == task.Id;
            var title = string.IsNullOrWhiteSpace(task.Title) ? "Untitled" : task.Title;
            var reason = Reason(task);
            var enabled = week && reason is null && PlanCalendar.SelectedIndex >= 0;
            var card = new StackPanel { Style = (Style)Resources[active ? "ArmedCard" : "TaskCard"] };
            var header = new Grid { ColumnSpacing = 4 };
            header.ColumnDefinitions.Add(new ColumnDefinition());
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var name = new TextBlock { Text = title, TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center };
            ToolTipService.SetToolTip(name, title);
            header.Children.Add(name);
            var due = task.Due switch
            {
                TaskDate.Day day => DueDate(day.On.ToDate()),
                TaskDate.Timed timed => DueDate(timed.At.Date.ToDate()),
                _ => "",
            };
            if (due.Length > 0)
            {
                var date = new TextBlock { Style = (Style)Resources["Hint"], Text = "· Due " + due,
                    MaxWidth = 94, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis };
                if (task.Group == TaskGroup.Overdue) date.Style = (Style)Resources["OverdueHint"];
                ToolTipService.SetToolTip(date, due);
                Grid.SetColumn(date, 1);
                header.Children.Add(date);
            }
            var button = new Button { Style = (Style)Resources["PlaceButton"], Content = active ? "Cancel" : "Place", IsEnabled = enabled };
            AutomationProperties.SetName(button, active ? $"Cancel placing {title}" : $"Place {title}");
            AutomationProperties.SetHelpText(button, reason ?? due);
            Grid.SetColumn(button, 2);
            button.Click += (_, _) =>
            {
                if (active) Cancel();
                else Arm(task);
            };
            if (task.Id == focusTask) button.Loaded += (_, _) => button.Focus(FocusState.Keyboard);
            header.Children.Add(button);
            card.Children.Add(header);
            if (reason is not null) card.Children.Add(new TextBlock { Text = reason, Style = (Style)Resources["Hint"] });
            else if (active)
            {
                card.Children.Add(Form);
                Form.Visibility = Visibility.Visible;
            }
            else if (enabled && armed is null) ConnectDrag(name, task);
            PlanRows.Children.Add(card);
        }
        Empty.Visibility = PlanRows.Children.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void Arm(TaskEntry task)
    {
        if (!CanStart || page.Planning is not { } options)
        {
            Outcome("Finish syncing or editing before placing a task.");
            return;
        }
        Disarm();
        Outcome("");
        armed = task;
        var now = Dates.Now;
        var first = Dates.StartOfWeek(calendar.Day);
        var start = first == Dates.StartOfWeek(DateOnly.FromDateTime(now))
            ? now.Date.AddHours(now.Hour + 1) : first.ToDateTime(new TimeOnly(9, 0));
        start = DateTime.SpecifyKind(start, DateTimeKind.Unspecified);
        if (TimeZoneInfo.TryFindSystemTimeZoneById(Dates.Zone, out var local))
            while (local.IsInvalidTime(start) || local.IsAmbiguousTime(start)) start = start.AddHours(1);
        PlanDate.Date = MomentField.ToPicker(DateOnly.FromDateTime(start));
        PlanStart.Time = start.TimeOfDay;
        PlanMinutes.Text = options.Minutes.ToString(CultureInfo.InvariantCulture);
        PlaceCalendar.SelectedIndex = PlanCalendar.SelectedIndex;
        Render();
        DispatcherQueue.TryEnqueue(() =>
        {
            if (armed != task || !PlanDate.IsLoaded || page.PlanningBusy) return;
            PlanDate.Focus(FocusState.Keyboard);
            Form.StartBringIntoView();
        });
    }

    private void DetachForm()
    {
        if (Form.Parent is StackPanel parent) parent.Children.Remove(Form);
        Form.Visibility = Visibility.Collapsed;
    }

    private void Disarm()
    {
        StopDrag();
        DetachForm();
        armed = null;
    }

    internal bool Cancel()
    {
        if (dragSource is not null) { StopDrag(); return true; }
        if (armed is null) return false;
        Outcome("");
        var id = armed.Id;
        Disarm();
        Render(id);
        return true;
    }

    // Capture locally. Never put a task title or identifier on the system drag clipboard.
    private void ConnectDrag(TextBlock source, TaskEntry task)
    {
        source.PointerPressed += (_, e) =>
        {
            if (!CanStart || dragSource is not null || !e.GetCurrentPoint(source).Properties.IsLeftButtonPressed ||
                e.Pointer.PointerDeviceType != Microsoft.UI.Input.PointerDeviceType.Mouse || !source.CapturePointer(e.Pointer)) return;
            HidePlanner.Focus(FocusState.Pointer);
            dragSource = source;
            dragPointer = e.Pointer.PointerId;
            e.Handled = true;
        };
        source.PointerMoved += (_, e) =>
        {
            if (dragSource == source && dragPointer == e.Pointer.PointerId && page.Planning is { } options)
                calendar.GridWeek.PreviewTask(e, options.Minutes);
        };
        source.PointerReleased += (_, e) =>
        {
            if (dragSource != source || dragPointer != e.Pointer.PointerId || page.Planning is not { } options) return;
            var slot = calendar.GridWeek.PreviewTask(e, options.Minutes);
            StopDrag();
            if (slot is { } at) Submit(task, at, options.Minutes, PlanCalendar.SelectedIndex);
        };
        source.PointerCaptureLost += (_, _) => { if (dragSource == source) StopDrag(); };
    }

    private void StopDrag()
    {
        if (dragSource is not { } source) return;
        dragSource = null;
        source.ReleasePointerCaptures();
        calendar.GridWeek.EndTaskPreview();
    }

    private bool CanStart => open && ready && !loading && !page.IsSaving && page.PlanningReady && calendar.CanPlace && zone == Dates.Zone;

    private void OnAdd(object sender, RoutedEventArgs e)
    {
        if (PlanDate.Date is not { } date || PlanStart.SelectedTime is not { } time)
        {
            Outcome("Choose a date and start time.");
            return;
        }
        PlaceSlot(MomentField.FromPicker(date).ToDateTime(TimeOnly.FromTimeSpan(time)));
    }

    internal bool Armed => armed is not null;

    internal bool PlaceSlot(DateTime start)
    {
        if (armed is not { } task) return false;
        if (!int.TryParse(PlanMinutes.Text, out var minutes) || minutes is < 5 or > 1440)
        {
            Outcome(PlanningOptions.DurationError);
            PlanMinutes.Focus(FocusState.Keyboard);
        }
        else Submit(task, start, minutes, PlaceCalendar.SelectedIndex);
        return true;
    }

    private async void Submit(TaskEntry task, DateTime start, int minutes, int index)
    {
        if (!CanStart || index < 0 || index >= calendars.Length
            || !tasks.Any(t => t.Id == task.Id && t.Revision == task.Revision && Reason(t) is null))
        {
            Outcome("Check your calendar and finish syncing or editing before placing a task.");
            return;
        }
        var target = calendars[index];
        Disarm();
        Outcome("Adding…");
        await page.PlaceTask(task, target, start, minutes);
        if (PlanOutcome.Text == "Adding…") Outcome("");
        if (open) HidePlanner.Focus(FocusState.Keyboard);
    }
}
