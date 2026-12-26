// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace SilentSuite;

// A hint that is there at once, under the pointer or the keys, as in the web app.
internal sealed class Hint
{
    private readonly ToolTip tip;
    private readonly Func<string?> text;
    // It may say how long ago something was.
    private readonly DispatcherTimer second = new() { Interval = TimeSpan.FromSeconds(1) };

    private Hint(ToolTip tip, Func<string?> text)
    {
        (this.tip, this.text) = (tip, text);
        second.Tick += (_, _) => tip.Content = text();
    }

    // None while there is no text.
    public static void Add(FrameworkElement target, PlacementMode place, double distance, string? style, Func<string?> text)
    {
        var tip = new ToolTip { Placement = place, PlacementTarget = target };
        if (style is not null) tip.Style = (Style)Application.Current.Resources[style];
        if (place == PlacementMode.Right) tip.HorizontalOffset = distance;
        else tip.VerticalOffset = distance;
        ToolTipService.SetToolTip(target, tip);
        var hint = new Hint(tip, text);
        target.PointerEntered += (_, _) => hint.Show(true);
        target.PointerExited += (_, _) => hint.Show(false);
        target.GotFocus += (_, _) => hint.Show(target is Control { FocusState: FocusState.Keyboard });
        target.LostFocus += (_, _) => hint.Show(false);
        tip.Closed += (_, _) => hint.second.Stop();
        target.Unloaded += (_, _) => hint.Show(false);
        // Windows opens it as well, after a while.
        tip.Opened += (_, _) =>
        {
            if (text() is null) tip.IsOpen = false;
        };
    }

    private void Show(bool isWanted)
    {
        var words = isWanted ? text() : null;
        if (words is not null) tip.Content = words;
        tip.IsOpen = words is not null;
        if (tip.IsOpen) second.Start();
        else second.Stop();
    }
}
