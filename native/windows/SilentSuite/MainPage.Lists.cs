// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private static readonly string[] palette =
        ["#10B981", "#3B82F6", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#06B6D4", "#F97316"];
    private bool writingList;
    private readonly Dictionary<Section, (string Id, bool Creation)> unconfirmedLists = [];

    private void AddList()
    {
        if (!CanManageLists || writingList || Current is not { } section || !Contacts.Leave()) return;
        if (SetupPending) return;
        if (unconfirmedLists.TryGetValue(section, out var pending) && pending.Creation)
        {
            Tell("A previous change is still unconfirmed. Check the list after sync.");
            return;
        }
        var colors = section.Collections.Select(c => c.Hex).ToHashSet(StringComparer.OrdinalIgnoreCase);
        // The preferred starting color varies by section, but the palette stays in the same order.
        int[] order = section.Kind switch
        {
            ListKind.Task => [1, 0, 2, 3, 4, 5, 6, 7],
            ListKind.Contact => [4, 0, 1, 2, 3, 5, 6, 7],
            ListKind.Note => [2, 1, 0, 3, 4, 5, 6, 7],
            _ => [0, 1, 2, 3, 4, 5, 6, 7],
        };
        var color = order.Select(i => palette[i]).FirstOrDefault(c => !colors.Contains(c))
            ?? palette[order[section.Collections.Length % order.Length]];
        AskListName(section, color, "");
    }

    private void AskListName(Section section, string color, string name)
    {
        if (section != Current || !CanManageLists) return;
        Side.EditName(place, null, color, name, (next, chosen) => Try(() =>
            Change(section, () => core.CreateList(section.Kind, next, chosen), () => AskListName(section, chosen, next))), palette);
    }

    private async Task ListMenu(ListRow row)
    {
        if (Current is not { } section || writingList) return;
        var list = row.List;
        var controls = await core.ListControls(list.Id);
        if (!row.IsLoaded || section != Current || !Contacts.Leave() || IsEditing) return;
        row.ShowMenu(controls, CanManageLists,
            () => Side.EditName(place, row, list.Hex, list.Name, (name, _) => Try(() =>
                Change(section, () => core.ChangeList(list.Id, controls.Revision, name, null)))),
            () => section.SetDefault(list),
            () => Try(async () =>
            {
                var picker = new ColorPicker { Color = list.Brush.Color, IsAlphaEnabled = false };
                if (!await Messages.Choose(XamlRoot, "Change color", picker)) return;
                var c = picker.Color;
                var hex = $"#{c.R:X2}{c.G:X2}{c.B:X2}";
                if (!hex.Equals(list.Hex, StringComparison.OrdinalIgnoreCase))
                    await Change(section, () => core.ChangeList(list.Id, controls.Revision, null, hex));
            }),
            () => Try(async () =>
            {
                var title = $"Delete {place.List}";
                if (section != Current || !row.IsLoaded) return;
                var items = section.Kind switch
                {
                    ListKind.Note => controls.Count == 1 ? "1 note" : $"{controls.Count} notes",
                    ListKind.Task => "all tasks",
                    ListKind.Contact => "all contacts",
                    _ => "all events",
                };
                if (controls.DeleteBlock is null && await Messages.Confirm(XamlRoot, title + "?",
                    $"Delete {Messages.Quoted(list.Name)} and {items} in it? This cannot be undone.", title))
                    await Change(section, () => core.DeleteList(list.Id, controls.Revision));
            }));
    }

    private async Task Change(Section section, Func<Task<ListOutcome>> write, Action? restore = null)
    {
        if (writingList || !CanManageLists || Current != section || !IsLoaded || IsEditing) return;
        writingList = true;
        try
        {
            ListOutcome result;
            try { result = await write(); }
            catch (CoreException)
            {
                restore?.Invoke();
                throw;
            }
            if (!IsLoaded) return;
            switch (result.Status)
            {
                case ListStatus.Unconfirmed:
                    // The server may already have applied this. Refresh by ID, never submit it again.
                    unconfirmedLists[section] = (result.Id, restore is not null);
                    Tell("The server did not confirm the change. Check the list after sync.");
                    await core.SyncNow();
                    break;
                case ListStatus.Conflict:
                    Tell("This list changed elsewhere. Check it before making another change.");
                    break;
                case ListStatus.Refused:
                    Tell("The list change was not saved.");
                    restore?.Invoke();
                    return;
            }
            await section.LoadCollections();
            if (Current == section && !IsEditing) Side.FocusList(result.Id);
        }
        finally
        {
            writingList = false;
        }
    }
}
