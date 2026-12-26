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
}
