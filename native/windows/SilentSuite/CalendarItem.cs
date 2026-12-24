// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace SilentSuite;

internal sealed partial class CalendarItem(Core.Calendar calendar, bool isShown, bool isLocked)
{
    public string Id => calendar.Id;
    public string Name => calendar.Name;
    public bool CanWrite => calendar.CanWrite;
    public SolidColorBrush Brush { get; } = BrushFor(calendar.Color);
    public bool IsShown { get; set; } = isShown;
    public bool IsLocked => isLocked;
    public string Hint => isLocked ? "Read-only" : "";

    // The core always gives #RRGGBB.
    private static SolidColorBrush BrushFor(string hex)
    {
        var rgb = uint.Parse(hex.AsSpan(1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
        return new SolidColorBrush(
            Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));
    }
}
