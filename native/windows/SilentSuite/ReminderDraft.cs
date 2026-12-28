// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using SilentSuite.Core;

namespace SilentSuite;

// A row keeps its original alarm index even when a preceding row is removed.
// A missing minute value belongs to an imported alarm that only the source app can edit.
internal sealed class ReminderDraft(ReminderRow[]? initial, bool allDay)
{
    internal sealed class Row(ReminderRow value)
    {
        internal ReminderRow Value { get; private set; } = value;
        internal string? CustomText { get; private set; }
        internal bool Valid { get; private set; } = true;
        private (int Minutes, string? Custom)? previous;

        internal void Set(int minutes)
        {
            if (Value.Minutes is null) return;
            Value = Value with { Minutes = minutes };
            CustomText = null;
            previous = null;
            Valid = true;
        }

        // Keep invalid text while the user is typing, even when adding or deleting other rows.
        internal void Custom(string text)
        {
            if (Value.Minutes is null) return;
            Valid = int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var minutes)
                && minutes is >= 0 and <= 525600;
            if (Valid) Set(minutes);
            CustomText = text;
        }

        internal int? Switched(bool toAllDay) => Value.Minutes is { } minutes
            ? previous?.Minutes ?? SilentsuiteCoreMethods.SwitchReminder(minutes, toAllDay) : null;

        internal void SwitchTo(int minutes)
        {
            var old = (Value.Minutes!.Value, CustomText);
            Value = Value with { Minutes = minutes };
            CustomText = previous?.Custom;
            previous = old;
        }
    }

    internal static ReminderRow[] Defaults(string? preference) =>
        int.TryParse(preference, NumberStyles.None, CultureInfo.InvariantCulture, out var minutes)
            && minutes is >= 0 and <= 525600 ? [new ReminderRow(null, minutes)] : [];

    internal List<Row> Rows { get; } = [.. (initial ?? []).Select(row => new Row(row))];
    internal bool AllDay { get; private set; } = allDay;
    internal bool CanAdd => Rows.Count < 16;
    internal bool Valid => Rows.All(row => row.Valid);

    internal void Add()
    {
        if (CanAdd) Rows.Add(new Row(new ReminderRow(null, AllDay ? -540 : 15)));
    }

    internal bool Switch(bool toAllDay)
    {
        if (AllDay == toAllDay) return true;
        if (!Valid) return false;
        // Compute all conversions first. A rejected offset must leave the entire editor intact.
        int?[] next;
        try { next = [.. Rows.Select(row => row.Switched(toAllDay))]; }
        catch (CoreException.InvalidInput) { return false; }
        for (var i = 0; i < next.Length; i++)
            if (next[i] is { } minutes) Rows[i].SwitchTo(minutes);
        AllDay = toAllDay;
        return true;
    }

    internal static (int Days, int Clock) DayAndTime(int minutes)
    {
        var days = Math.Max(0, (minutes + 1439) / 1440);
        return (days, days * 1440 - minutes);
    }

    internal bool Matches(ReminderRow[]? other) =>
        Valid && Rows.Select(row => row.Value).SequenceEqual(other ?? []);

    // Only new events and kept drafts already have an explicit reminder decision.
    internal ReminderRow[]? Read(bool explicitRows) =>
        !explicitRows && Matches(initial) ? null : [.. Rows.Select(row => row.Value)];
}
