// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

// The fields of one event, task or contact, and how it is saved. ItemEditor has everything around
// them that is the same for all three.
public abstract partial class EditorForm : UserControl
{
    internal virtual LabelEditor? LabelInput => null;
    internal abstract string Kind { get; }
    internal abstract bool IsNew { get; }
    internal abstract bool CanWrite { get; }
    // The version the fields were filled from. Null for something new.
    internal abstract string? Revision { get; }
    internal abstract Control FirstField { get; }

    // Whether the fields have something that would be lost. With `isKept` the core still has the draft
    // they started with, otherwise only what is stored.
    internal abstract bool HasChanges(bool isKept);

    // Why this cannot be saved. Null if it can.
    internal virtual string? Mistake => null;

    // For what only the core can tell.
    internal virtual string InvalidText => "Something went wrong.";

    // Both may ask something at the button first. `submit` gives the call the entry it replaces.
    internal abstract void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit);
    internal abstract void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit);

    internal abstract Task<StoredItem> ReadStored();

    private protected void ConfirmDelete(Button at, Action delete)
    {
        var flyout = new MenuFlyout();
        flyout.Items.Add(MenuItem($"Delete {Kind}", delete));
        flyout.ShowAt(at);
    }

    private protected static MenuFlyoutItem MenuItem(string text, Action chosen)
    {
        var item = new MenuFlyoutItem { Text = text };
        item.Click += (_, _) => chosen();
        return item;
    }

    private protected static Visibility VisibleIf(bool visible) =>
        visible ? Visibility.Visible : Visibility.Collapsed;
}

// What the core has now of the thing in an editor.
internal sealed record StoredItem(string Revision, bool CanWrite, Func<EditorForm> Open);
