// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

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

    private static DependencyProperty Property<T>(string name, T value) =>
        DependencyProperty.Register(name, typeof(T), typeof(MenuItem), new PropertyMetadata(value));
}
