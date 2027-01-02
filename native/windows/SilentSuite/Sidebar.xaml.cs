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
    internal bool EditingList => nameEditor is not null;
    internal bool EditingNotebook => nameEditor is not null && editingPlace == Place.Notes;
    internal event Action? NotebookNameCancelled;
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
        Bottom.Children.Insert(Bottom.Children.IndexOf(TrialLink) + 1, ButtonFor(Place.Settings));
        TrialLink.Click += (_, _) => TrialRequested?.Invoke();
        Hint.Add(TrialLink, PlacementMode.Right, 8,
            () => isCollapsed && TrialLink.Visibility == Visibility.Visible ? TrialWords.Text : null);
        Hint.Add(CollapseButton, PlacementMode.Right, 8, () => isCollapsed ? translate("Expand sidebar") : null);
        SetCollapsed(false);
    }

    internal event Action<Place>? PlaceChosen;
    internal event Action? TrialRequested;

    internal void ShowTrial(string? label, string name)
    {
        TrialWords.Text = label ?? "";
        AutomationProperties.SetName(TrialLink, name);
        AutomationProperties.SetHelpText(TrialLink, label ?? "");
        TrialLink.Visibility = label is null ? Visibility.Collapsed : Visibility.Visible;
        if (label is null && ToolTipService.GetToolTip(TrialLink) is ToolTip tip) tip.IsOpen = false;
    }

    internal event Action<Collection>? ListToggled;
    internal event Action? AllRequested;
    internal event Action<Collection, bool>? BookSelected;
    internal event Action<Collection>? CreateNoteRequested;
    private void OnAllBooks(object sender, RoutedEventArgs e) => AllRequested?.Invoke();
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
        Hint.Add(button, PlacementMode.Right, 8, () => isCollapsed ? translate(place.Title) : null);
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
    internal void ShowLists(Place place, Collection[] lists, string? preferred, Func<string, int?> count, bool allowNotes, IReadOnlySet<string> filter)
    {
        if (nameEditor is not null && editingPlace == place)
        {
            deferredLists = () => ShowLists(place, lists, preferred, count, allowNotes, filter);
            return;
        }
        deferredLists = null;
        ListPanel.Visibility = place.Lists == "" ? Visibility.Collapsed : Visibility.Visible;
        ListTitle.Text = place.Lists.ToUpperInvariant();
        AutomationProperties.SetName(ListTitle, place.Lists);
        Hint.Name(AddList, $"New {place.List}");
        AddList.Tag = place.Add;
        nameEditor = null;
        ListPanel.Margin = new Thickness(12, 8, 12, 8);
        Rows.Children.Clear();
        AllBooks.Visibility = place == Place.Notes ? Visibility.Visible : Visibility.Collapsed;

        foreach (var list in lists)
        {
            var row = new ListRow(list, place, list.Id == preferred, count(list.Id),
                allowNotes ? CreateNoteRequested : null);
            row.Toggled += () => ListToggled?.Invoke(list);
            row.BookSelected += additive => BookSelected?.Invoke(list, additive);
            row.ActionsRequested += source => ActionsRequested?.Invoke(source);
            Rows.Children.Add(row);
        }
        if (place == Place.Notes) MarkBooks(filter);
    }

    internal void MarkBooks(IReadOnlySet<string> filter)
    {
        BooksSelected.Visibility = filter.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        AutomationProperties.SetItemStatus(AllBooksButton, filter.Count == 0 ? "Selected" : "");
        foreach (var row in Rows.Children.OfType<ListRow>()) row.MarkBook(filter.Contains(row.List.Id));
    }

    internal void AllowListCreation(bool allow) => AddList.IsEnabled = allow;

    internal void FocusList(string id)
    {
        if (Rows.Children.OfType<ListRow>().FirstOrDefault(row => row.List.Id == id) is { } row) row.FocusMenu();
        else AddList.Focus(FocusState.Keyboard);
    }

    private void OnSidebarSizeChanged(object sender, SizeChangedEventArgs args)
    {
        if (editingPlace != Place.Calendar || nameEditor is null) return;
        // The Windows scrollbar overlays the content. Leave room for it while editing.
        var scrolls = ScrollContent.ActualHeight > ListScroll.ActualHeight;
        ListPanel.Margin = new Thickness(12, 8, scrolls ? 22 : 12, 8);
    }

    internal void EditName(Place place, ListRow? row, string color, string initial, Action<string, string> save, params string[] palette)
    {
        if (nameEditor is not null || !Rows.IsLoaded || row?.IsLoaded == false) return;
        var editor = new Grid { Height = 28, ColumnSpacing = 4 };
        nameEditor = editor;
        editingPlace = place;
        var placeholder = place == Place.Tasks ? "List name" : $"{char.ToUpperInvariant(place.List[0])}{place.List[1..]} name";
        var field = new TextBox
        {
            Text = initial, FontSize = 12, MinHeight = 24, Padding = new Thickness(4, 0, 4, 0),
            PlaceholderText = placeholder,
        };
        AutomationProperties.SetName(field, field.PlaceholderText);
        AutomationProperties.SetAutomationId(field, "ListName");
        if (place == Place.Calendar)
        {
            field.VerticalContentAlignment = VerticalAlignment.Center;
            field.CornerRadius = new CornerRadius(5);
            field.Resources["TextControlBorderBrushFocused"] = Application.Current.Resources["focus-ring"];
        }
        if (row is null)
        {
            editor.Height = double.NaN;
            var form = new StackPanel { Spacing = 8, Margin = new Thickness(4, 8, 4, 8) };
            editor.Children.Add(form);
            field.MinHeight = 30;
            field.Padding = new Thickness(8, 4, 8, 4);
            field.VerticalContentAlignment = VerticalAlignment.Center;
            if (place == Place.Calendar)
            {
                var input = new Grid();
                var ring = new Border { Style = (Style)Resources["CalendarNameRing"], Visibility = Visibility.Collapsed };
                field.GotFocus += (_, _) => ring.Visibility = Visibility.Visible;
                field.LostFocus += (_, _) => ring.Visibility = Visibility.Collapsed;
                input.Children.Add(field);
                input.Children.Add(ring);
                form.Children.Add(input);
            }
            else form.Children.Add(field);
            var swatches = new Grid { ColumnSpacing = 4, RowSpacing = 4 };
            swatches.RowDefinitions.Add(new RowDefinition());
            swatches.RowDefinitions.Add(new RowDefinition());
            for (var i = 0; i < 6; i++) swatches.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(28) });
            form.Children.Add(swatches);
            var choices = new List<Button>();
            var ink = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["foreground"];
            var custom = new Button();
            void SelectColor(string hex)
            {
                color = hex;
                var preset = palette.Contains(hex, StringComparer.OrdinalIgnoreCase);
                custom.Tag = preset ? null : hex;
                custom.Content = new Border
                {
                    Width = 20, Height = 20, CornerRadius = new CornerRadius(10),
                    BorderBrush = ink, BorderThickness = new Thickness(1),
                    Background = preset ? null : Collection.BrushFor(hex),
                    Child = preset ? new TextBlock { Text = "+", FontSize = 14, Foreground = ink,
                        HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center } : null,
                };
                foreach (var choice in choices)
                {
                    var selected = string.Equals(choice.Tag as string, hex, StringComparison.OrdinalIgnoreCase);
                    choice.BorderThickness = new Thickness(selected ? 2 : 0);
                    AutomationProperties.SetItemStatus(choice, selected ? "Selected" : "");
                }
            }
            foreach (var hex in palette)
            {
                var choice = new Button { Tag = hex, Content = new Border
                    { Background = Collection.BrushFor(hex), Width = 20, Height = 20, CornerRadius = new CornerRadius(10) } };
                Hint.Name(choice, $"Select color {hex.ToLowerInvariant()}");
                choice.Click += (_, _) => SelectColor(hex);
                choices.Add(choice);
            }
            Hint.Name(custom, "Custom color");
            custom.Click += async (_, _) =>
            {
                var picker = new ColorPicker { Color = Collection.BrushFor(color).Color, IsAlphaEnabled = false };
                if (!await Messages.Choose(XamlRoot, "Custom color", picker) || nameEditor != editor) return;
                var c = picker.Color;
                SelectColor($"#{c.R:X2}{c.G:X2}{c.B:X2}");
            };
            choices.Add(custom);
            foreach (var choice in choices)
            {
                choice.Width = choice.Height = choice.MinHeight = 28;
                choice.Padding = new Thickness(0);
                choice.CornerRadius = new CornerRadius(14);
                choice.BorderBrush = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["accent-line-500"];
                Grid.SetColumn(choice, swatches.Children.Count % 6);
                Grid.SetRow(choice, swatches.Children.Count / 6);
                swatches.Children.Add(choice);
            }
            SelectColor(color);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            var create = new Button { Content = "Create", Style = (Style)Application.Current.Resources["MainButton"],
                IsEnabled = !string.IsNullOrWhiteSpace(initial), MinHeight = 28, MinWidth = 0, Padding = new Thickness(12, 4, 12, 4), FontSize = 12 };
            var cancel = new Button { Content = "Cancel", Style = (Style)Application.Current.Resources["QuietButton"],
                MinHeight = 28, MinWidth = 0, Padding = new Thickness(4), FontSize = 12 };
            field.TextChanged += (_, _) => create.IsEnabled = !string.IsNullOrWhiteSpace(field.Text);
            create.Click += (_, _) => Finish(true, true);
            cancel.Click += (_, _) => Finish(false, true);
            actions.Children.Add(create);
            actions.Children.Add(cancel);
            form.Children.Add(actions);
            form.Children.Add(new TextBlock { Text = "Edit name and color later via ⋯", FontSize = 12, TextWrapping = TextWrapping.Wrap });
            Rows.Children.Add(editor);
        }
        else if (place == Place.Calendar)
        {
            field.Height = editor.Height = 24;
            field.Padding = new Thickness(5, 2, 5, 2);
            editor.Children.Add(field);
            row.EditCalendarName(editor);
        }
        else
        {
            editor.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(20) });
            editor.ColumnDefinitions.Add(new ColumnDefinition());
            editor.Children.Add(new Border
            {
                Width = 12, Height = 12, CornerRadius = new CornerRadius(2), Background = Collection.BrushFor(color),
            });
            Grid.SetColumn(field, 1);
            editor.Children.Add(field);
            Rows.Children.Insert(Rows.Children.IndexOf(row), editor);
            row.Visibility = Visibility.Collapsed;
        }

        void Finish(bool accept, bool focus)
        {
            if (nameEditor != editor) return;
            nameEditor = null;
            var name = field.Text.Trim();
            ListPanel.Margin = new Thickness(12, 8, 12, 8);
            if (row is not null && place == Place.Calendar) row.EditCalendarName(null);
            else
            {
                Rows.Children.Remove(editor);
                if (row is not null) row.Visibility = Visibility.Visible;
            }
            deferredLists?.Invoke();
            if (focus) FocusList(row?.List.Id ?? "");
            if (accept && name.Length > 0 && name != row?.List.Name) save(name, color);
            else if (place == Place.Notes && row is null) NotebookNameCancelled?.Invoke();
        }

        editor.KeyDown += (_, e) =>
        {
            if (e.Key != Windows.System.VirtualKey.Escape) return;
            e.Handled = true;
            Finish(false, true);
        };
        field.KeyDown += (_, e) =>
        {
            if (e.Handled || e.Key is not (Windows.System.VirtualKey.Enter or Windows.System.VirtualKey.Escape)) return;
            e.Handled = true;
            Finish(e.Key == Windows.System.VirtualKey.Enter, true);
        };
        if (row is not null) field.LostFocus += (_, _) => Finish(true, false);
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
        TrialWords.Visibility = collapsed ? Visibility.Collapsed : Visibility.Visible;
        Brand.Visibility = Block.Visibility = collapsed ? Visibility.Collapsed : Visibility.Visible;
        CollapseButton.Tag = collapsed ? "chevron-right" : "chevron-left";
        AutomationProperties.SetName(CollapseButton, translate(collapsed ? "Expand sidebar" : "Collapse sidebar"));
    }

    internal void RevealNotebooks()
    {
        SetCollapsed(false);
        Collapsed?.Invoke(false);
        UpdateLayout();
        AllBooksButton.Focus(FocusState.Keyboard);
    }

    private void OnCollapse(object sender, RoutedEventArgs e)
    {
        SetCollapsed(!isCollapsed);
        Collapsed?.Invoke(isCollapsed);
    }

    private void OnAddList(object sender, RoutedEventArgs e) => AddRequested?.Invoke();
}
