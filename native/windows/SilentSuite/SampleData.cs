// SPDX-License-Identifier: AGPL-3.0-only
namespace SilentSuite;

// Placeholder until the shared core supplies this data. Synthetic content only.
internal sealed record SampleCalendar(string Id, string Name, string Color);

internal sealed record SampleEvent(
    string CalendarId, string Title, DateTime Start, DateTime End, bool AllDay = false);

internal static class SampleData
{
    public static readonly SampleCalendar[] Calendars =
    [
        new("personal", "Personal", "#34d399"),
        new("work", "Work", "#3b82f6"),
        new("family", "Familie", "#f59e0b"),
    ];

    // `End` is exclusive, as in iCalendar.
    public static IEnumerable<SampleEvent> EventsIn(DateOnly month)
    {
        DateTime At(int day, int hour, int minute = 0) =>
            month.ToDateTime(new TimeOnly(hour, minute)).AddDays(day - 1);

        yield return new("work", "Planning", At(3, 9), At(3, 10));
        yield return new("personal", "Zahnarzt Müller", At(8, 14, 30), At(8, 15));
        yield return new("family", "Ferien", At(11, 0), At(14, 0), AllDay: true);
        yield return new("personal", "日本語レッスン", At(17, 18), At(17, 19));
        yield return new("work", "Review", At(17, 10), At(17, 11));
        yield return new("family", "🎂 Zoë", At(17, 0), At(18, 0), AllDay: true);
        yield return new("work", "Release", At(17, 15), At(17, 16));
        yield return new("personal", "Klettern", At(17, 20), At(17, 22));
        yield return new("work", "Planning", At(24, 9), At(24, 10));
    }
}
