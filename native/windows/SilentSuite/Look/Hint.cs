// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;

namespace SilentSuite;

// The small text that says what a button with only a symbol does.
internal sealed class Hint
{
    private readonly ToolTip tip;
    private readonly Func<string?> text;
    // A little before Windows would open it, which puts it at the pointer and not at the button.
    private readonly DispatcherTimer rest = new() { Interval = TimeSpan.FromMilliseconds(350) };
    // It may say how long ago something was.
    private readonly DispatcherTimer second = new() { Interval = TimeSpan.FromSeconds(1) };

    private Hint(ToolTip tip, Func<string?> text)
    {
        (this.tip, this.text) = (tip, text);
        second.Tick += (_, _) => tip.Content = text();
        rest.Tick += (_, _) => Show(true);
    }

    // For the eye as well as for a screen reader. Windows shows it after a moment.
    public static void Name(FrameworkElement target, string name)
    {
        AutomationProperties.SetName(target, name);
        ToolTipService.SetToolTip(target, name);
    }

    // For a text that changes. None while there is no text.
    public static void Add(FrameworkElement target, PlacementMode place, double distance, Func<string?> text)
    {
        var tip = new ToolTip { Placement = place, PlacementTarget = target };
        if (place == PlacementMode.Right) tip.HorizontalOffset = distance;
        else tip.VerticalOffset = distance;
        ToolTipService.SetToolTip(target, tip);
        var hint = new Hint(tip, text);
        target.PointerEntered += (_, _) => hint.rest.Start();
        target.PointerExited += (_, _) => hint.Show(false);
        target.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, _) => hint.Show(false)), true);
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
        rest.Stop();
        var words = isWanted ? text() : null;
        if (words is not null) tip.Content = words;
        tip.IsOpen = words is not null;
        if (tip.IsOpen) second.Start();
        else second.Stop();
    }
}
