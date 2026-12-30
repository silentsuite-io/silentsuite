// SPDX-License-Identifier: AGPL-3.0-only
namespace SilentSuite;

// Places events that overlap side by side. Times are minutes of the day.
internal static class DayLayout
{
    // One result for each event, in the order given, which must be by start.
    public static (int Lane, int Lanes)[] Arrange(IReadOnlyList<(int Start, int End)> events)
    {
        var lanes = new int[events.Count];
        var result = new (int, int)[events.Count];
        var laneEnds = new List<int>();
        var first = 0; // Of the events that overlap directly or through others.

        for (var i = 0; i <= events.Count; i++)
        {
            if (i == events.Count || laneEnds.TrueForAll(end => end <= events[i].Start))
            {
                for (var j = first; j < i; j++) result[j] = (lanes[j], laneEnds.Count);
                first = i;
                laneEnds.Clear();
            }
            if (i == events.Count) break;
            var lane = laneEnds.FindIndex(end => end <= events[i].Start);
            if (lane < 0)
            {
                lane = laneEnds.Count;
                laneEnds.Add(0);
            }
            lanes[i] = lane;
            laneEnds[lane] = events[i].End;
        }
        return result;
    }

    // Each day contains a copy of every event crossing it. Reserve a single row
    // across the whole visible stretch before placing shorter events below it.
    internal static IEnumerable<(Core.Occurrence Item, int Column, int Width, int Row)> Bars(
        Core.Occurrence[][] week)
    {
        var occupied = new List<int>();
        var spans = week.SelectMany((events, column) => events.Select(item => (item, column)))
            .GroupBy(entry => entry.item.Id)
            .Select(group => (Item: group.First().item, Column: group.First().column,
                Width: group.Last().column - group.First().column + 1))
            .OrderByDescending(span => span.Width > 1 || span.Item.Span is Core.EventSpan.AllDay);
        foreach (var span in spans)
        {
            var mask = ((1 << span.Width) - 1) << span.Column;
            var row = occupied.FindIndex(used => (used & mask) == 0);
            if (row < 0)
            {
                row = occupied.Count;
                occupied.Add(0);
            }
            occupied[row] |= mask;
            yield return (span.Item, span.Column, span.Width, row);
        }
    }

    internal static (int Start, int End) MinutesOn(Core.EventSpan.Timed span, Core.CivilDate day)
    {
        var start = span.Start.Date == day ? span.Start.Hour * 60 + span.Start.Minute : 0;
        // A drag preserves seconds, so the grid must contain the entire duration.
        var end = span.End.Date == day ? span.End.Hour * 60 + span.End.Minute + (span.End.Second > 0 ? 1 : 0) : 1440;
        return (start, end > start ? end : Math.Min(start + 30, 1440));
    }

    // Snap the drag distance so moving a 09:15 event sideways keeps it at 09:15.
    internal static int MovedStart(int start, double delta) => start + Snap(delta);

    internal static int Snap(double minutes) => 30 * (int)Math.Floor((minutes + 15) / 30);
}

// Match the web Month thresholds. The first row includes weekday names. Reserve
// eight pixels below its last slot and scroll only when even one slot won't fit.
internal readonly record struct MonthLayout(int Limit, bool Compact, double Scale)
{
    internal const int MaxRows = 4;
    private const int CompactHeader = 31, RegularHeader = 61;
    private const int CompactSlot = 19, RegularPitch = 26;
    private const int Safety = 8;

    internal double Minimum => (CompactHeader + CompactSlot) * Scale + Safety;
    // The web estimates compact density with 19-pixel slots, but renders
    // 18-pixel chips with a 2-pixel gap. The safety margin covers the difference.
    internal double ChipHeight => (Compact ? 18 : 22) * Scale;
    internal double Pitch => (Compact ? 20 : RegularPitch) * Scale;
    // WeekLine adds the top border, giving 31 and 21 pixels from the row edge.
    internal double Top(bool first) => (Compact ? (first ? 30 : 20) : (first ? RegularHeader : 44)) * Scale;

    internal static MonthLayout Fit(double height, int weeks, double scale)
    {
        if (height <= 0 || weeks <= 0) return new(MaxRows, false, scale);
        var row = height / weeks;
        var limit = MaxRows;
        while (limit > 1 && row < (CompactHeader + limit * CompactSlot) * scale + Safety) limit--;
        return new(limit, row < (RegularHeader + MaxRows * RegularPitch) * scale + Safety, scale);
    }
}
