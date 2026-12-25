// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace SilentSuite;

// The small calendar, the lists of the page on screen, and the way to the other pages.
public sealed partial class Sidebar : UserControl
{
    private const double OpenWidth = 240, CollapsedWidth = 56;

    private readonly Dictionary<Place, RadioButton> buttons = [];
    private readonly RadioButton admin;
    private bool isCollapsed;

    public Sidebar()
    {
        InitializeComponent();
        foreach (var place in new[] { Place.Calendar, Place.Tasks, Place.Notes, Place.Contacts })
        {
            Navigation.Children.Add(ButtonFor(place));
        }
        admin = ButtonFor(Place.Admin);
        Bottom.Children.Insert(0, admin);
        Bottom.Children.Insert(1, ButtonFor(Place.Settings));
        SetCollapsed(false);
    }

    internal event Action<Place>? PlaceChosen;

    internal event Action? ListToggled;

    internal event Action? NotYetRequested;

    // The user has chosen it.
    internal event Action<bool>? Collapsed;

    internal SmallCalendar Month => Calendar;

    private RadioButton ButtonFor(Place place)
    {
        var button = new RadioButton
        {
            Content = place.Title,
            Style = (Style)Application.Current.Resources["NavigationButton"],
            Tag = place.Symbol,
        };
        AutomationProperties.SetAutomationId(button, $"{place.Title}Item");
        button.Checked += (_, _) => PlaceChosen?.Invoke(place);
        Hint.Add(button, PlacementMode.Right, 0, null, () => isCollapsed ? place.Title : null);
        buttons.Add(place, button);
        return button;
    }

    internal void SetAccount(bool isHosted)
    {
        BrandName.Text = isHosted ? "silentsuite" : "SilentSuite";
        BrandStart.Visibility = BrandEnd.Visibility = isHosted ? Visibility.Visible : Visibility.Collapsed;
        admin.Visibility = isHosted ? Visibility.Collapsed : Visibility.Visible;
    }

    internal void Choose(Place place) => buttons[place].IsChecked = true;

    internal void FocusOn(Place place) => buttons[place].Focus(FocusState.Programmatic);

    // `count` says how many are in a list, if that is known and shown.
    internal void ShowLists(Place place, Collection[] lists, Func<string, int?> count)
    {
        ListPanel.Visibility = place.Lists == "" ? Visibility.Collapsed : Visibility.Visible;
        ListTitle.Text = place.Lists.ToUpperInvariant();
        AutomationProperties.SetName(ListTitle, place.Lists);
        AutomationProperties.SetName(AddList, $"Add {place.List}");
        Rows.Children.Clear();
        // The core does not know which one the user chose. New events go to this one. For the other lists the
        // web app marks none until one was chosen.
        var preferred = place == Place.Calendar ? lists.FirstOrDefault(list => list.CanWrite) : null;
        foreach (var list in lists)
        {
            var row = new ListRow(list, place, list == preferred, lists.Length == 1, count(list.Id));
            row.Toggled += () => ListToggled?.Invoke();
            row.NotYetRequested += () => NotYetRequested?.Invoke();
            Rows.Children.Add(row);
        }
    }

    internal void SetCollapsed(bool collapsed)
    {
        isCollapsed = collapsed;
        Width = collapsed ? CollapsedWidth : OpenWidth;
        Brand.Visibility = Block.Visibility = collapsed ? Visibility.Collapsed : Visibility.Visible;
        CollapseButton.Tag = collapsed ? "chevron-right" : "chevron-left";
        AutomationProperties.SetName(CollapseButton, collapsed ? "Expand sidebar" : "Collapse sidebar");
    }

    private void OnCollapse(object sender, RoutedEventArgs e)
    {
        SetCollapsed(!isCollapsed);
        Collapsed?.Invoke(isCollapsed);
    }

    private void OnAddList(object sender, RoutedEventArgs e) => NotYetRequested?.Invoke();
}
