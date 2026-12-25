// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Path = Microsoft.UI.Xaml.Shapes.Path;

namespace SilentSuite;

// One of the web app's icons, see Tokens.xaml, in the size of the font. Its lines get thinner with it. A
// screen reader does not see it.
public sealed partial class Icon : UserControl
{
    private const double Drawn = 24; // The size of the drawing.

    public static readonly DependencyProperty SymbolProperty = DependencyProperty.Register(
        nameof(Symbol), typeof(string), typeof(Icon), new PropertyMetadata("", (icon, _) => ((Icon)icon).Draw()));

    public static readonly DependencyProperty IsFilledProperty = DependencyProperty.Register(
        nameof(IsFilled), typeof(bool), typeof(Icon), new PropertyMetadata(false, (icon, _) => ((Icon)icon).Draw()));

    private readonly Path path = new()
    {
        StrokeThickness = 2,
        StrokeStartLineCap = PenLineCap.Round,
        StrokeEndLineCap = PenLineCap.Round,
        StrokeLineJoin = PenLineJoin.Round,
    };

    public Icon()
    {
        AutomationProperties.SetAccessibilityView(this, AccessibilityView.Raw);
        IsHitTestVisible = false;
        IsTabStop = false;
        path.SetBinding(Shape.StrokeProperty, ToOwn(nameof(Foreground)));
        var drawing = new Canvas { Width = Drawn, Height = Drawn };
        drawing.Children.Add(path);
        Content = new Viewbox { Child = drawing };
        SetBinding(WidthProperty, ToOwn(nameof(FontSize)));
        SetBinding(HeightProperty, ToOwn(nameof(FontSize)));
    }

    // Without one it is as if it was not there.
    public string Symbol
    {
        get => (string)GetValue(SymbolProperty);
        set => SetValue(SymbolProperty, value);
    }

    public bool IsFilled
    {
        get => (bool)GetValue(IsFilledProperty);
        set => SetValue(IsFilledProperty, value);
    }

    private Binding ToOwn(string property) => new() { Source = this, Path = new PropertyPath(property) };

    private void Draw()
    {
        var hasOne = !string.IsNullOrEmpty(Symbol);
        Visibility = hasOne ? Visibility.Visible : Visibility.Collapsed;
        if (!hasOne) return;
        path.Data = (Geometry)XamlBindingHelper.ConvertValue(
            typeof(Geometry), Application.Current.Resources[$"lucide-{Symbol}"]);
        if (IsFilled) path.SetBinding(Shape.FillProperty, ToOwn(nameof(Foreground)));
        else path.ClearValue(Shape.FillProperty);
    }
}
