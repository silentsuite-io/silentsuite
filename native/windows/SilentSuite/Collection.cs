// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.UI;

namespace SilentSuite;

// A calendar, a list of tasks or an address book.
internal sealed partial class Collection(ItemList item, bool isShown, bool isLocked)
{
    private static readonly Dictionary<string, SolidColorBrush> brushes = [];

    public ProviderStatus? Provider { get; init; }
    public string Id => item.Id;
    public string Name => item.Name;
    public string Hex => item.Color;
    public bool CanWrite => item.CanWrite;
    public SolidColorBrush Brush { get; } = BrushFor(item.Color);
    public bool IsShown { get; set; } = isShown;
    public bool IsLocked => isLocked;
    public string Hint => isLocked ? "Read-only" : "";

    // Its name for a screen reader where it is an entry of a box.
    public override string ToString() => Name;

    // The core always gives #RRGGBB. One brush for each color, so that lines with it can be equal.
    internal static SolidColorBrush BrushFor(string hex)
    {
        if (brushes.TryGetValue(hex, out var brush)) return brush;
        return brushes[hex] = new SolidColorBrush(ParseColor(hex));
    }

    internal static Color ParseColor(string hex)
    {
        var rgb = uint.Parse(hex.AsSpan(1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
        return Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb);
    }
}
