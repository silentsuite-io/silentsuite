// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.Foundation;

namespace SilentSuite;

// A non-interactive popup stays visible under the pointer without taking focus from the button.
internal static class Hint
{
    public static void Add(Control target, PlacementMode place, Func<string?> text)
    {
        bool beside = place == PlacementMode.Right;
        var label = new ContentControl
        {
            Style = (Style)Application.Current.Resources[beside ? "SidebarHint" : "SyncHint"],
            IsTabStop = false,
            IsHitTestVisible = false,
        };
        var popup = new Popup { Child = label, IsHitTestVisible = false };
        var second = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        second.Tick += (_, _) => Show();

        void Hide()
        {
            second.Stop();
            popup.IsOpen = false;
        }

        void Show()
        {
            if (target.XamlRoot is not { } root || text() is not { } words)
            {
                Hide();
                return;
            }
            if (!popup.IsOpen) popup.XamlRoot = root;
            label.RequestedTheme = target.ActualTheme;
            label.Content = words;
            label.Measure(root.Size);
            var position = target.TransformToVisual(root.Content).TransformPoint(new Point());
            popup.HorizontalOffset = position.X + (beside
                ? target.ActualWidth + 8 : (target.ActualWidth - label.DesiredSize.Width) / 2);
            popup.VerticalOffset = position.Y + (beside
                ? (target.ActualHeight - label.DesiredSize.Height) / 2 : target.ActualHeight + 4);
            popup.IsOpen = true;
            if (!beside && !second.IsEnabled) second.Start();
        }

        target.PointerEntered += (_, _) => Show();
        target.PointerExited += (_, _) => Hide();
        target.GotFocus += (_, _) => { if (target.FocusState == FocusState.Keyboard) Show(); };
        target.LostFocus += (_, _) => Hide();
        target.Unloaded += (_, _) => Hide();
        target.SizeChanged += (_, _) => Hide();
    }
}
