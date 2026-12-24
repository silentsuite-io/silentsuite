// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace SilentSuite;

internal static class CalendarColor
{
    // Calendar colors are #RRGGBB or #RRGGBBAA. The alpha part is ignored, and anything
    // unreadable falls back to the brand emerald.
    public static SolidColorBrush Brush(string? hex)
    {
        var valid = hex is { Length: 7 or 9 } && hex[0] == '#'
            && uint.TryParse(hex.AsSpan(1, 6), NumberStyles.AllowHexSpecifier,
                CultureInfo.InvariantCulture, out _);
        var rgb = valid
            ? uint.Parse(hex.AsSpan(1, 6), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture)
            : 0x34d399;
        return new SolidColorBrush(
            Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));
    }
}
