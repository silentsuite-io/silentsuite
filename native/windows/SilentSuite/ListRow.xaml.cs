// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace SilentSuite;

// A calendar, a list of tasks or an address book in the sidebar.
public sealed partial class ListRow : UserControl
{
    private readonly Collection list;
    private readonly Place place;
    private readonly bool isDefault;
    private readonly bool isOnly;

    // `count` is how many are in it, if the row shows that.
    internal ListRow(Collection list, Place place, bool isDefault, bool isOnly, int? count)
    {
        (this.list, this.place, this.isDefault, this.isOnly) = (list, place, isDefault, isOnly);
        InitializeComponent();
        NameText.Text = PaleName.Text = list.Name;
        Square.BorderBrush = list.Brush;
        Star.Symbol = isDefault ? "star" : "";
        AutomationProperties.SetName(MenuButton, $"Open {list.Name} actions");
        if (isDefault) AutomationProperties.SetFullDescription(ShowButton, $"Default {place.List}");
        AutomationProperties.SetHelpText(ShowButton, list.Hint);
        if (list.IsLocked) ToolTipService.SetToolTip(Line, list.Hint);
        if (count is { } number)
        {
            Count.Text = number.ToString(CultureInfo.CurrentCulture);
            AutomationProperties.SetName(Count, number == 1 ? "1 contact" : $"{number} contacts");
            Count.Visibility = Visibility.Visible;
        }
        ShowState();
    }

    internal event Action? Toggled;

    internal event Action? NotYetRequested;

    private void ShowState()
    {
        Square.Background = list.IsShown ? list.Brush : null;
        NameText.Visibility = list.IsShown ? Visibility.Visible : Visibility.Collapsed;
        PaleName.Visibility = list.IsShown ? Visibility.Collapsed : Visibility.Visible;
        AutomationProperties.SetName(ShowButton, $"{(list.IsShown ? "Hide" : "Show")} {list.Name}");
    }

    private void OnToggled(object sender, RoutedEventArgs e)
    {
        list.IsShown = !list.IsShown;
        ShowState();
        Toggled?.Invoke();
    }

    private void OnEntered(object sender, PointerRoutedEventArgs e) => Hover.Visibility = Visibility.Visible;

    private void OnExited(object sender, PointerRoutedEventArgs e) => Hover.Visibility = Visibility.Collapsed;

    private void OnMenu(object sender, RoutedEventArgs e)
    {
        var menu = new MenuFlyout { MenuFlyoutPresenterStyle = StyleFor("ListMenu") };
        Add(menu, "pencil", "Rename", "SmallMenuItem");
        var star = Add(menu, "star", isDefault ? $"Default {place.List}" : "Set as default", "SmallMenuItem");
        if (isDefault)
        {
            (star.IsEnabled, star.IsFilled) = (false, true);
            star.IconForeground = Star.Foreground;
        }
        Add(menu, "palette", "Change color", "SmallMenuItem");
        var mayDelete = list.CanWrite && !isOnly;
        Add(menu, "trash-2", $"Delete {place.List}", mayDelete ? "DangerMenuItem" : "SmallMenuItem").IsEnabled = mayDelete;
        // Why it cannot be deleted.
        var reason = !list.CanWrite ? $"Only an admin of this shared {place.List} can delete it."
            : isOnly ? $"Create another {place.List} before deleting." : null;
        if (reason is not null) menu.Items.Add(new MenuFlyoutItem { Style = StyleFor("MenuHint"), Text = reason });
        menu.Opened += (_, _) =>
        {
            Open.Visibility = Visibility.Visible;
            menu.Items[0].Focus(FocusState.Programmatic);
        };
        menu.Closed += (_, _) =>
        {
            Open.Visibility = Visibility.Collapsed;
            MenuButton.Focus(FocusState.Programmatic);
        };
        menu.ShowAt(Line, new FlyoutShowOptions { Placement = FlyoutPlacementMode.BottomEdgeAlignedRight });
    }

    private MenuItem Add(MenuFlyout menu, string symbol, string text, string style)
    {
        var item = new MenuItem { Symbol = symbol, Text = text, Style = StyleFor(style) };
        item.Click += (_, _) => NotYetRequested?.Invoke();
        menu.Items.Add(item);
        return item;
    }

    private static Style StyleFor(string key) => (Style)Application.Current.Resources[key];
}
