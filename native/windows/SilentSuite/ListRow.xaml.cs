// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

// A calendar, a list of tasks or an address book in the sidebar.
public sealed partial class ListRow : UserControl
{
    private readonly Collection list;
    private readonly Place place;
    private readonly bool isDefault;

    // `count` is how many are in it, if the row shows that.
    internal ListRow(Collection list, Place place, bool isDefault, int? count, Action<Collection>? createNote)
    {
        (this.list, this.place, this.isDefault) = (list, place, isDefault);
        InitializeComponent();
        NameText.Text = PaleName.Text = list.Name;
        Square.BorderBrush = list.Brush;
        if (place == Place.Notes)
        {
            ToggleName.Visibility = Visibility.Collapsed;
            FilterBook.Visibility = Visibility.Visible;
            AutomationProperties.SetName(FilterBook, $"Show notes from: {list.Name}");
            const string hint = "Ctrl+click or Ctrl+Enter to add to or remove from selection";
            AutomationProperties.SetHelpText(FilterBook, hint);
            ToolTipService.SetToolTip(FilterBook, hint);
        }
        if (place == Place.Notes && list.CanWrite && createNote is not null)
        {
            ActionsWidth.Width = new GridLength(isDefault ? 64 : 48);
            NewInBook.Margin = new Thickness(isDefault ? 16 : 0, 0, 0, 0);
            NewInBook.Visibility = Visibility.Visible;
            var label = $"New note in {list.Name}";
            AutomationProperties.SetName(NewInBook, label);
            ToolTipService.SetToolTip(NewInBook, label);
            NewInBook.Click += (_, _) => createNote(list);
        }
        Star.Symbol = isDefault ? "star" : "";
        if (list.Provider is not null) MenuButton.Visibility = Visibility.Collapsed;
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
    internal event Action<bool>? BookSelected;

    internal void MarkBook(bool active)
    {
        ShowState();
        BookStripe.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
        AutomationProperties.SetItemStatus(FilterBook, active ? "Selected" : "");
    }

    private static bool Additive()
    {
        static bool Down(VirtualKey key) => Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(key)
            .HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);
        return Down(VirtualKey.Control) || Down(VirtualKey.LeftWindows) || Down(VirtualKey.RightWindows);
    }

    private void OnFilterBook(object sender, RoutedEventArgs args) => BookSelected?.Invoke(Additive());

    private void OnFilterKey(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key is not (VirtualKey.Enter or VirtualKey.Space)) return;
        args.Handled = true;
        if (!args.KeyStatus.WasKeyDown) BookSelected?.Invoke(Additive());
    }

    internal Collection List => list;
    internal event Action<ListRow>? ActionsRequested;

    // Rename in the label slot so the swatch and actions stay in their normal columns.
    internal void EditCalendarName(Grid? editor)
    {
        Height = editor is null ? 28 : 32;
        LabelArea.Visibility = editor is null ? Visibility.Visible : Visibility.Collapsed;
        RenameHost.Visibility = editor is null ? Visibility.Collapsed : Visibility.Visible;
        RenameHost.Child = editor;
    }

    internal void FocusMenu() => MenuButton.Focus(FocusState.Keyboard);

    private void ShowState()
    {
        Square.Background = list.IsShown ? list.Brush : null;
        NameText.Visibility = list.IsShown ? Visibility.Visible : Visibility.Collapsed;
        PaleName.Visibility = list.IsShown ? Visibility.Collapsed : Visibility.Visible;
        AutomationProperties.SetName(ShowButton, $"{(list.IsShown ? "Hide" : "Show")} {list.Name}");
    }

    private void OnToggled(object sender, RoutedEventArgs e)
    {
        // Notes must flush an open draft before changing visibility.
        if (place != Place.Notes)
        {
            list.IsShown = !list.IsShown;
            ShowState();
        }
        Toggled?.Invoke();
    }

    private void OnEntered(object sender, PointerRoutedEventArgs e) => Hover.Visibility = Visibility.Visible;

    private void OnExited(object sender, PointerRoutedEventArgs e) => Hover.Visibility = Visibility.Collapsed;

    private void OnMenu(object sender, RoutedEventArgs e) => ActionsRequested?.Invoke(this);

    internal void ShowMenu(ListControls controls, bool writable, Action rename, Action choose, Action color, Action delete)
    {
        if (!IsLoaded) return;
        var menu = new MenuFlyout { MenuFlyoutPresenterStyle = StyleFor("ListMenu") };
        var canEdit = writable && controls.CanEdit && controls.DeleteBlock != ListBlock.Generated;
        Add("pencil", "Rename", canEdit, rename);
        if (place == Place.Notes)
        {
            var selected = BookStripe.Visibility == Visibility.Visible;
            Add(selected ? "list-minus" : "list-plus", selected ? "Remove from selection" : "Add to selection",
                true, () => BookSelected?.Invoke(true));
            Add(list.IsShown ? "eye-off" : "eye", list.IsShown ? "Hide notebook" : "Show notebook",
                true, () => Toggled?.Invoke());
        }
        var star = Add("star", isDefault ? $"Default {place.List}" : "Set as default",
            !isDefault && list.CanWrite && controls.DeleteBlock != ListBlock.Generated, choose);
        if (isDefault)
        {
            star.IsFilled = true;
            star.IconForeground = Star.Foreground;
        }
        Add("palette", "Change color", canEdit, color);
        var mayDelete = writable && controls.DeleteBlock is null;
        Add("trash-2", $"Delete {place.List}", mayDelete, delete, mayDelete);
        var reason = controls.DeleteBlock switch
        {
            ListBlock.LastOne => $"Create another {place.List} before deleting.",
            ListBlock.NotAdmin => $"Only an admin of this shared {place.List} can delete it.",
            ListBlock.Generated => "Managed automatically.",
            ListBlock.WaitingChanges => "Wait for pending changes to sync.",
            ListBlock.NotLoaded => "Wait for the list to load.",
            ListBlock.Unreadable => "Some items could not be read.",
            ListBlock.ReadOnly => "Read-only",
            _ => null,
        };
        if (reason is not null) menu.Items.Add(new MenuFlyoutItem { Style = StyleFor("MenuHint"), Text = reason });
        MenuItem.EnableNavigation(menu, MenuButton);
        menu.Opened += (_, _) => Open.Visibility = Visibility.Visible;
        menu.Closed += (_, _) => Open.Visibility = Visibility.Collapsed;
        menu.ShowAt(Line, new FlyoutShowOptions { Placement = FlyoutPlacementMode.BottomEdgeAlignedRight });

        MenuItem Add(string symbol, string text, bool enabled, Action action, bool danger = false)
        {
            var item = new MenuItem
            {
                Symbol = symbol, Text = text, IsEnabled = enabled,
                Style = StyleFor(danger ? "DangerMenuItem" : "SmallMenuItem"),
            };
            item.Click += (_, _) => action();
            menu.Items.Add(item);
            return item;
        }
    }

    private static Style StyleFor(string key) => (Style)Application.Current.Resources[key];
}
