// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml.Controls;

namespace SilentSuite;

// Where something is kept: its calendar, list or address book.
public sealed partial class CollectionField : UserControl
{
    public CollectionField() => InitializeComponent();

    internal void SetDestinations(Collection[] choices, string selected, bool enabled)
    {
        CollectionBox.ItemsSource = choices;
        CollectionBox.SelectedItem = choices.FirstOrDefault(c => c.Id == selected);
        CollectionBox.IsEnabled = enabled;
    }

    internal void Compact()
    {
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(CollectionBox, (string)CollectionBox.Header);
        CollectionBox.Header = null;
        CollectionBox.Width = double.NaN;
        CollectionBox.MinWidth = 0;
        CollectionBox.MinHeight = 40;
        CollectionBox.HorizontalAlignment = Microsoft.UI.Xaml.HorizontalAlignment.Stretch;
    }

    internal void OnChoice(Action changed) => CollectionBox.SelectionChanged += (_, _) =>
    {
        if (Id is not null) changed();
    };

    internal bool IsOpen => CollectionBox.IsDropDownOpen;

    internal string? Id => (CollectionBox.SelectedItem as Collection)?.Id;

    internal void Fill(string header, Collection[] collections, string id, bool isNew, bool allowFallback = true)
    {
        var choices = collections.Where(c => isNew ? c.CanWrite : c.Id == id).ToArray();
        CollectionBox.Header = header;
        CollectionBox.ItemsSource = choices;
        CollectionBox.SelectedItem = choices.FirstOrDefault(c => c.Id == id) ?? (allowFallback ? choices.FirstOrDefault() : null);
        CollectionBox.IsEnabled = isNew;
    }
}
