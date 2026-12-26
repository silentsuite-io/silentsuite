// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace SilentSuite;

// An entry of a menu with one of the web app's icons.
public sealed partial class MenuItem : MenuFlyoutItem
{
    public static readonly DependencyProperty SymbolProperty = Property(nameof(Symbol), "");
    public static readonly DependencyProperty EndSymbolProperty = Property(nameof(EndSymbol), "");
    public static readonly DependencyProperty IsFilledProperty = Property(nameof(IsFilled), false);
    public static readonly DependencyProperty IconSizeProperty = Property(nameof(IconSize), 16.0);
    public static readonly DependencyProperty IconForegroundProperty = Property<Brush?>(nameof(IconForeground), null);
    public static readonly DependencyProperty HoverProperty = Property<Brush?>(nameof(Hover), null);

    public string Symbol { get => (string)GetValue(SymbolProperty); set => SetValue(SymbolProperty, value); }

    // At the other end.
    public string EndSymbol { get => (string)GetValue(EndSymbolProperty); set => SetValue(EndSymbolProperty, value); }

    public bool IsFilled { get => (bool)GetValue(IsFilledProperty); set => SetValue(IsFilledProperty, value); }

    public double IconSize { get => (double)GetValue(IconSizeProperty); set => SetValue(IconSizeProperty, value); }

    public Brush? IconForeground
    {
        get => (Brush?)GetValue(IconForegroundProperty);
        set => SetValue(IconForegroundProperty, value);
    }

    public Brush? Hover { get => (Brush?)GetValue(HoverProperty); set => SetValue(HoverProperty, value); }

    // The first entry has the focus when a menu opens, and shows it, also after a click.
    protected override void OnGotFocus(RoutedEventArgs e)
    {
        base.OnGotFocus(e);
        VisualStateManager.GoToState(this, "Focused", false);
    }

    // A row menu is anchored to the whole row, but Escape must return to its actions button.
    internal static void EnableNavigation(MenuFlyout menu, Button opener)
    {
        bool returnFocus = false;
        FocusNavigationDirection? move = null;
        menu.Opened += (_, _) =>
        {
            returnFocus = false;
            move = null;
            menu.Items.FirstOrDefault(item => item.IsEnabled)?.Focus(FocusState.Programmatic);
        };
        menu.Closed += (_, _) =>
        {
            if (!returnFocus || !opener.Focus(FocusState.Keyboard) || move is not { } direction) return;
            var options = new FindNextElementOptions { SearchRoot = opener.XamlRoot.Content };
            if (FocusManager.FindNextElement(direction, options) is UIElement next) next.Focus(FocusState.Keyboard);
        };
        foreach (var item in menu.Items.OfType<MenuItem>())
        {
            item.PreviewKeyDown += (_, e) =>
            {
                if (e.Key is VirtualKey.Tab or VirtualKey.Escape)
                {
                    e.Handled = true;
                    returnFocus = true;
                    if (e.Key == VirtualKey.Tab)
                    {
                        var shift = Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift);
                        move = shift.HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down)
                            ? FocusNavigationDirection.Previous : FocusNavigationDirection.Next;
                    }
                    menu.Hide();
                    return;
                }
                if (e.Key is not (VirtualKey.Home or VirtualKey.End or VirtualKey.Up or VirtualKey.Down)) return;
                var enabled = menu.Items.Where(entry => entry.IsEnabled).ToList();
                var index = enabled.IndexOf(item);
                var next = e.Key switch
                {
                    VirtualKey.Home => 0,
                    VirtualKey.End => enabled.Count - 1,
                    VirtualKey.Up => (index + enabled.Count - 1) % enabled.Count,
                    _ => (index + 1) % enabled.Count,
                };
                e.Handled = enabled[next].Focus(FocusState.Keyboard);
            };
        }
    }

    private static DependencyProperty Property<T>(string name, T value) =>
        DependencyProperty.Register(name, typeof(T), typeof(MenuItem), new PropertyMetadata(value));
}
