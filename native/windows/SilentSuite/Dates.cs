// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using SilentSuite.Core;

namespace SilentSuite;

internal static class Dates
{
    public static DateOnly Today => DateOnly.FromDateTime(DateTime.Today);

    public static CivilDate ToCivil(this DateOnly date) => new(date.Year, date.Month, date.Day);

    public static DateOnly ToDate(this CivilDate date) => new(date.Year, date.Month, date.Day);

    public static CivilDateTime ToCivilTime(this DateTime time) =>
        new(DateOnly.FromDateTime(time).ToCivil(), time.Hour, time.Minute, time.Second);

    public static DateTime ToDateTime(this CivilDateTime time) =>
        time.Date.ToDate().ToDateTime(new TimeOnly(time.Hour, time.Minute, time.Second));

    // Like the Linux editor, only change the fields the picker shows.
    public static CivilDateTime PickedTime(DateOnly day, TimeSpan clock, int second) =>
        new(day.ToCivil(), clock.Hours, clock.Minutes, second);

    public static TimeSpan StartDelta(DateTime previous, DateTime current, bool allDay) =>
        allDay ? current.Date - previous.Date : current - previous;

    // The all-day end is inclusive. The picker has no seconds, so remember a midnight
    // adjustment separately and give the day back when the event gets its times again.
    public static DateTime ToggleAllDayEnd(DateTime start, DateTime end, bool allDay, ref bool restoreMidnight)
    {
        if (allDay)
        {
            restoreMidnight = end > start && end.TimeOfDay == TimeSpan.Zero;
            return restoreMidnight ? end.AddDays(-1) : end;
        }

        // A zero-length midnight event may have gained another inclusive day.
        if (!restoreMidnight && !(end > start && end.TimeOfDay == TimeSpan.Zero)) return end;
        restoreMidnight = false;
        return end.Date == DateTime.MaxValue.Date ? end : end.Date.AddDays(1);
    }

    public static Weekday ToWeekday(this DayOfWeek day) => (Weekday)(((int)day + 6) % 7);

    public static DayOfWeek ToDayOfWeek(this Weekday day) => (DayOfWeek)(((int)day + 1) % 7);

    // The first day, in the user's week, of the week that holds `day`.
    public static DateOnly StartOfWeek(DateOnly day)
    {
        var first = CultureInfo.CurrentCulture.DateTimeFormat.FirstDayOfWeek;
        return day.AddDays(-(((int)day.DayOfWeek - (int)first + 7) % 7));
    }
}
