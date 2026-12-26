// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml.Controls;

namespace SilentSuite;

// Where something is kept: its calendar, list or address book.
public sealed partial class CollectionField : UserControl
{
    public CollectionField() => InitializeComponent();

    internal string? Id => (CollectionBox.SelectedItem as Collection)?.Id;

    internal void Fill(string header, Collection[] collections, string id, bool isNew, bool allowFallback = true)
    {
        var choices = collections.Where(c => isNew ? c.CanWrite : c.Id == id).ToArray();
        CollectionBox.Header = header;
        CollectionBox.ItemsSource = choices;
        CollectionBox.SelectedItem = choices.FirstOrDefault(c => c.Id == id) ?? (allowFallback ? choices.FirstOrDefault() : null);
        CollectionBox.IsEnabled = isNew; // The core cannot move anything yet.
    }
}
