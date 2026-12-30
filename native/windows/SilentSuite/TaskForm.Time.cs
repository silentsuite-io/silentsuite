// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class TaskForm
{
    private readonly List<TaskReminder> reminders = [new TaskReminder.Off(), new TaskReminder.Before(0),
        new TaskReminder.Before(15), new TaskReminder.Before(60), new TaskReminder.Before(1440)];
    private bool reminderChosen;
    private string? lastValidTime;
    private readonly string timeFormat = Dates.Uses24Hours ? "HH:mm" : "h:mm tt";
    private bool Repeating => opened?.Repeats == true;
    private bool NeedsTime => StartField.Value is TaskDate.Timed start &&
        (Repeating || start.At.Hour != 0 || start.At.Minute != 0 || start.At.Second != 0);

    private void FillTime()
    {
        if (shown.Due is TaskDate.Timed timed)
        {
            DueTimeBox.Text = FormatTime(timed);
            reminderChosen = true;
        }
        DueTimeBox.IsReadOnly = !CanWrite;
        TaskReminderBox.IsEnabled = CanWrite && shown.Reminder is not TaskReminder.Imported;
        if (!reminders.Contains(shown.Reminder)) reminders.Add(shown.Reminder);
        TaskReminderBox.ItemsSource = reminders.Select(r => r switch
        {
            TaskReminder.Off => "No reminder",
            TaskReminder.Before { Minutes: 0 } => "At due time",
            TaskReminder.Before { Minutes: 60 } => "1 hour before",
            TaskReminder.Before { Minutes: 1440 } => "1 day before",
            TaskReminder.Before before => $"{before.Minutes} minutes before",
            _ => "Imported reminder",
        }).ToArray();
        TaskReminderBox.SelectedIndex = reminders.IndexOf(shown.Reminder);
        StartField.Changed += ShowTime;
        DueField.Changed += ShowTime;
        DueTimeBox.TextChanged += (_, _) => ShowTime();
        DueTimeBox.LostFocus += (_, _) =>
        {
            if (DueField.Value is not null && (Repeating || NeedsTime) && EmptyTime && lastValidTime is not null)
                DueTimeBox.Text = lastValidTime;
        };
        ShowTime();
    }

    // Use the same clock throughout an edit, even if a preference syncs while the form is open.
    private string FormatTime(TaskDate.Timed date) => date.At.ToDateTime().ToString(timeFormat, CultureInfo.CurrentCulture);
    private bool EmptyTime => string.IsNullOrWhiteSpace(DueTimeBox.Text);
    private bool TryTime(out TimeOnly time) => Dates.TryTaskTime(DueTimeBox.Text, timeFormat == "HH:mm", out time);

    // A null zone on a timed date means floating time. Only a new clock uses the device zone.
    private string? DueZone => shown.Due is TaskDate.Timed due ? due.Zone
        : StartField.Value is TaskDate.Timed start ? start.Zone : Dates.DeviceZone;

    private void ShowTime()
    {
        var dated = DueField.Value is not null;
        if (!dated && !EmptyTime && !TryTime(out _)) DueTimeBox.Text = "";
        var visible = dated && (!Repeating || NeedsTime || shown.Due is TaskDate.Timed || !EmptyTime);
        DueTimeBox.Visibility = VisibleIf(visible);
        if (visible && TryTime(out var time))
        {
            lastValidTime = time.ToString(timeFormat, CultureInfo.CurrentCulture);
            if (!reminderChosen)
            {
                reminderChosen = true;
                if (shown.Reminder is TaskReminder.Off) TaskReminderBox.SelectedIndex = 1;
            }
        }
        var showReminder = visible && !EmptyTime && reminderChosen;
        ReminderRow.Visibility = VisibleIf(showReminder);
        if (showReminder)
        {
            var zone = DueZone;
            DueZoneText.Text = zone == Dates.Zone ? "" : zone ?? "Floating time";
        }
    }

    internal override string? Mistake
    {
        get
        {
            if (Repeating && original.Start is null && original.Due is TaskDate.Timed && StartField.Value is not null)
                return "Clear the start date to keep this task repeating from its due date.";
            if (DueField.Value is not { } date) return null;
            if (EmptyTime && ((Repeating && date is TaskDate.Timed) || (NeedsTime && Due != shown.Due)))
                return "Enter a time for this due date.";
            if (!EmptyTime && !TryTime(out _))
                return $"Enter a time like {new TimeOnly(16, 30).ToString(timeFormat, CultureInfo.CurrentCulture)}.";
            return null;
        }
    }

    private TaskDate? Due
    {
        get
        {
            var date = DueField.Value;
            if (date is null) return null;
            var day = date is TaskDate.Timed timed ? timed.At.Date : ((TaskDate.Day)date).On;
            if (EmptyTime) return new TaskDate.Day(day);
            if (!TryTime(out var time)) return date;
            // Keep imported seconds even after moving just the day.
            if (date is TaskDate.Timed old && old.At.Hour == time.Hour && old.At.Minute == time.Minute) return old;
            return new TaskDate.Timed(new CivilDateTime(day, time.Hour, time.Minute, 0), DueZone);
        }
    }

    private TaskReminder Reminder => shown.Reminder is TaskReminder.Imported ? shown.Reminder
        : DueField.Value is not null && !EmptyTime ? reminders[TaskReminderBox.SelectedIndex]
        : shown.Due is TaskDate.Timed ? new TaskReminder.Off() : shown.Reminder;
}
