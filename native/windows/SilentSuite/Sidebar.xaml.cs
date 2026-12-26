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
    private Func<string, string> translate = text => text;

    internal void Translate(Func<string, string> label)
    {
        translate = label;
        foreach (var (place, button) in buttons) button.Content = label(place.Title);
        CollapseButton.Content = label("Collapse");
        SetCollapsed(isCollapsed);
    }
    private Grid? nameEditor;
    private Place? editingPlace;
    private Action? deferredLists;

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

    internal event Action<Collection>? ListToggled;
    internal event Action? AllRequested;
    internal event Action<ListRow>? ActionsRequested;
    internal event Action? AddRequested;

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
        Hint.Add(button, PlacementMode.Right, 8, null, () => isCollapsed ? translate(place.Title) : null);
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

    internal void FocusOn(Place place) => buttons[place].Focus(FocusState.Pointer);

    // `count` says how many are in a list, if that is known and shown.
    internal void ShowLists(Place place, Collection[] lists, string? preferred, Func<string, int?> count)
    {
        if (nameEditor is not null && editingPlace == place)
        {
            deferredLists = () => ShowLists(place, lists, preferred, count);
            return;
        }
        deferredLists = null;
        ListPanel.Visibility = place.Lists == "" ? Visibility.Collapsed : Visibility.Visible;
        ListTitle.Text = place.Lists.ToUpperInvariant();
        AutomationProperties.SetName(ListTitle, place.Lists);
        AutomationProperties.SetName(AddList, $"Add {place.List}");
        nameEditor = null;
        Rows.Children.Clear();
        if (place == Place.Notes)
        {
            var all = new Button
            {
                Content = "All notebooks", Style = (Style)Application.Current.Resources["QuietButton"],
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left,
                FontSize = 12, Height = 28, MinHeight = 28, Padding = new Thickness(12, 0, 12, 0),
            };
            all.Click += (_, _) => AllRequested?.Invoke();
            Rows.Children.Add(all);
        }
        foreach (var list in lists)
        {
            var row = new ListRow(list, place, list.Id == preferred, count(list.Id));
            row.Toggled += () => ListToggled?.Invoke(list);
            row.ActionsRequested += source => ActionsRequested?.Invoke(source);
            Rows.Children.Add(row);
        }
    }

    internal void AllowListCreation(bool allow) => AddList.IsEnabled = allow;

    internal void FocusList(string id)
    {
        if (Rows.Children.OfType<ListRow>().FirstOrDefault(row => row.List.Id == id) is { } row) row.FocusMenu();
        else AddList.Focus(FocusState.Keyboard);
    }

    internal void EditName(Place place, ListRow? row, string color, string initial, Action<string> save)
    {
        if (nameEditor is not null || !Rows.IsLoaded || row?.IsLoaded == false) return;
        var editor = new Grid { Height = 28, ColumnSpacing = 4 };
        nameEditor = editor;
        editingPlace = place;
        editor.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(20) });
        editor.ColumnDefinitions.Add(new ColumnDefinition());
        editor.Children.Add(new Border
        {
            Width = 12, Height = 12, CornerRadius = new CornerRadius(2), Background = Collection.BrushFor(color),
        });
        var placeholder = place == Place.Tasks ? "List name" : $"{char.ToUpperInvariant(place.List[0])}{place.List[1..]} name";
        var field = new TextBox
        {
            Text = initial, FontSize = 12, MinHeight = 24, Padding = new Thickness(4, 0, 4, 0),
            PlaceholderText = placeholder,
        };
        AutomationProperties.SetName(field, field.PlaceholderText);
        AutomationProperties.SetAutomationId(field, "ListName");
        Grid.SetColumn(field, 1);
        editor.Children.Add(field);
        if (row is null) Rows.Children.Add(editor);
        else
        {
            Rows.Children.Insert(Rows.Children.IndexOf(row), editor);
            row.Visibility = Visibility.Collapsed;
        }

        void Finish(bool accept, bool focus)
        {
            if (nameEditor != editor) return;
            nameEditor = null;
            var name = field.Text.Trim();
            Rows.Children.Remove(editor);
            if (row is not null) row.Visibility = Visibility.Visible;
            deferredLists?.Invoke();
            if (focus) FocusList(row?.List.Id ?? "");
            if (accept && name.Length > 0 && name != row?.List.Name) save(name);
        }

        field.KeyDown += (_, e) =>
        {
            if (e.Handled || e.Key is not (Windows.System.VirtualKey.Enter or Windows.System.VirtualKey.Escape)) return;
            e.Handled = true;
            Finish(e.Key == Windows.System.VirtualKey.Enter, true);
        };
        field.LostFocus += (_, _) => Finish(true, false);
        field.Loaded += (_, _) =>
        {
            field.Focus(FocusState.Keyboard);
            field.SelectAll();
        };
    }

    internal void SetCollapsed(bool collapsed)
    {
        isCollapsed = collapsed;
        Width = collapsed ? CollapsedWidth : OpenWidth;
        Brand.Visibility = Block.Visibility = collapsed ? Visibility.Collapsed : Visibility.Visible;
        CollapseButton.Tag = collapsed ? "chevron-right" : "chevron-left";
        AutomationProperties.SetName(CollapseButton, translate(collapsed ? "Expand sidebar" : "Collapse sidebar"));
    }

    private void OnCollapse(object sender, RoutedEventArgs e)
    {
        SetCollapsed(!isCollapsed);
        Collapsed?.Invoke(isCollapsed);
    }

    private void OnAddList(object sender, RoutedEventArgs e) => AddRequested?.Invoke();
}
