// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace SilentSuite;

internal static class CalendarColor
{
    // The core always gives #RRGGBB.
    public static SolidColorBrush Brush(string hex)
    {
        var rgb = uint.Parse(hex.AsSpan(1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
        return new SolidColorBrush(
            Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));
    }
}
