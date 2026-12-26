// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using SilentSuite.Core;

namespace SilentSuite;

internal static class Dates
{
    // For pictures of the made-up account, which must always be the same.
    private static DateTime? stopped;
    private static string? otherZone;

    public static DateTime Now => stopped ?? DateTime.Now;

    public static DateOnly Today => DateOnly.FromDateTime(Now);

    public static string Zone => otherZone ?? SilentsuiteCoreMethods.DeviceZone();

    public static void StopTheClock(string? time, string? zone) =>
        (stopped, otherZone) = (time is null ? null : DateTime.Parse(time, CultureInfo.InvariantCulture), zone);

    public static CivilDate ToCivil(this DateOnly date) => new(date.Year, date.Month, date.Day);

    public static DateOnly ToDate(this CivilDate date) => new(date.Year, date.Month, date.Day);

    public static CivilDateTime ToCivilTime(this DateTime time) =>
        new(DateOnly.FromDateTime(time).ToCivil(), time.Hour, time.Minute, time.Second);

    public static DateTime ToDateTime(this CivilDateTime time) =>
        time.Date.ToDate().ToDateTime(new TimeOnly(time.Hour, time.Minute, time.Second));

    // Changing the date drops imported seconds. They must not shift an all-day end across midnight.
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

        if (!restoreMidnight) return end;
        restoreMidnight = false;
        return end.Date == DateTime.MaxValue.Date ? end : end.Date.AddDays(1);
    }

    public static Weekday ToWeekday(this DayOfWeek day) => (Weekday)(((int)day + 6) % 7);

    public static DayOfWeek ToDayOfWeek(this Weekday day) => (DayOfWeek)(((int)day + 1) % 7);

    public static string Name(DateOnly day)
    {
        var culture = CultureInfo.CurrentCulture;
        return (day.DayNumber - Today.DayNumber) switch
        {
            -1 => "Yesterday",
            0 => "Today",
            1 => "Tomorrow",
            _ => day.ToString(day.Year == Today.Year ? "M" : "d", culture),
        };
    }

    // Empty without a date.
    public static string Text(TaskDate? date) => date switch
    {
        TaskDate.Day day => Name(day.On.ToDate()),
        TaskDate.Timed timed => $"{Name(timed.At.Date.ToDate())} {Time(timed.At)}",
        _ => "",
    };

    public static string Time(CivilDateTime time) => time.ToDateTime().ToString("t", CultureInfo.CurrentCulture);

    // The first day, in the user's week, of the week that holds `day`.
    public static DateOnly StartOfWeek(DateOnly day)
    {
        var first = CultureInfo.CurrentCulture.DateTimeFormat.FirstDayOfWeek;
        return day.AddDays(-(((int)day.DayOfWeek - (int)first + 7) % 7));
    }
}
