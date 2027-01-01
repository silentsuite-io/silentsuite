// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using SilentSuite.Core;

namespace SilentSuite;

internal static class Dates
{
    // For pictures of the made-up account, which must always be the same.
    private static DateTime? stopped;
    private static string? otherZone;

    internal static DesktopSettings? Settings { get; set; }
    public static bool Uses24Hours => Settings?.TimeFormat == "24h";
    public static DayOfWeek FirstDay => Settings?.FirstDayOfWeek == "sunday" ? DayOfWeek.Sunday : DayOfWeek.Monday;
    public static DateTime Now
    {
        get
        {
            if (Settings?.DefaultTimezone is not { } target || target == "system"
                || !TimeZoneInfo.TryFindSystemTimeZoneById(target, out var zone)) return stopped ?? DateTime.Now;
            if (stopped is { } demo && otherZone is not null && TimeZoneInfo.TryFindSystemTimeZoneById(otherZone, out var source))
                return TimeZoneInfo.ConvertTime(DateTime.SpecifyKind(demo, DateTimeKind.Unspecified), source, zone);
            return TimeZoneInfo.ConvertTimeFromUtc(DateTime.UtcNow, zone);
        }
    }

    public static DateOnly Today => DateOnly.FromDateTime(Now);

    public static string DeviceZone => otherZone ?? SilentsuiteCoreMethods.DeviceZone();

    public static string Zone => Settings?.DefaultTimezone is { } zone && zone != "system"
        ? zone : DeviceZone;

    public static void StopTheClock(string? time, string? zone) =>
        (stopped, otherZone) = (time is null ? null : DateTime.Parse(time, CultureInfo.InvariantCulture), zone);

    public static CivilDate ToCivil(this DateOnly date) => new(date.Year, date.Month, date.Day);

    public static DateOnly ToDate(this CivilDate date) => new(date.Year, date.Month, date.Day);

    public static TaskDate TaskOnDay(TaskDate? original, CivilDate day) =>
        original is TaskDate.Timed timed
            ? new TaskDate.Timed(new CivilDateTime(day, timed.At.Hour, timed.At.Minute, timed.At.Second), timed.Zone)
            : new TaskDate.Day(day);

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

    public static string Name(DateOnly day)
    {
        return (day.DayNumber - Today.DayNumber) switch
        {
            -1 => "Yesterday",
            0 => "Today",
            1 => "Tomorrow",
            _ => Date(day, day.Year == Today.Year ? "M" : "d"),
        };
    }

    // Empty without a date.
    public static string Text(TaskDate? date) => date switch
    {
        TaskDate.Day day => Name(day.On.ToDate()),
        TaskDate.Timed timed => $"{Name(timed.At.Date.ToDate())} {Time(timed.At)}",
        _ => "",
    };

    public static string Time(DateTime value) => value.ToString(Uses24Hours ? "HH:mm" : "h:mm tt", CultureInfo.CurrentCulture);

    public static bool TryTaskTime(string input, bool uses24Hours, out TimeOnly time)
    {
        var text = input.Trim();
        const DateTimeStyles spaces = DateTimeStyles.AllowWhiteSpaces;
        string[] formats = ["h:mm tt", "h tt"];
        if (TimeOnly.TryParseExact(text, formats, CultureInfo.CurrentCulture, spaces, out time)) return true;
        var english = text.Replace("a.m.", "AM", StringComparison.OrdinalIgnoreCase)
            .Replace("p.m.", "PM", StringComparison.OrdinalIgnoreCase);
        if (TimeOnly.TryParseExact(english, formats, CultureInfo.InvariantCulture, spaces, out time)) return true;
        // A bare 1 through 12 is ambiguous when the user expects AM or PM.
        return (TimeOnly.TryParseExact(text, "H:mm", CultureInfo.InvariantCulture, spaces, out time)
            || TimeOnly.TryParseExact(text, "H:mm", CultureInfo.CurrentCulture, spaces, out time))
            && (uses24Hours || time.Hour is 0 or > 12);
    }

    public static string Date(DateOnly day, string fallback) => Settings?.DateFormat switch
    {
        "DD/MM/YYYY" => day.ToString("dd/MM/yyyy", CultureInfo.InvariantCulture),
        "MM/DD/YYYY" => day.ToString("MM/dd/yyyy", CultureInfo.InvariantCulture),
        "DD.MM.YYYY" => day.ToString("dd.MM.yyyy", CultureInfo.InvariantCulture),
        "YYYY/MM/DD" => day.ToString("yyyy/MM/dd", CultureInfo.InvariantCulture),
        "YYYY-MM-DD" => day.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
        _ => day.ToString(fallback, CultureInfo.CurrentCulture),
    };

    public static string Time(CivilDateTime time) => Time(time.ToDateTime());

    // The first day, in the user's week, of the week that holds `day`.
    public static DateOnly StartOfWeek(DateOnly day)
    {
        var first = FirstDay;
        return day.AddDays(-(((int)day.DayOfWeek - (int)first + 7) % 7));
    }
}
