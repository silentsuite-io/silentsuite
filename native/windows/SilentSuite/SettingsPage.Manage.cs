// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private void AddManagedGroup(ListKind kind, List<ManagedList> rows, IReadOnlyDictionary<string, string> names)
    {
        if (rows.Count == 0) return;
        var (collection, item) = kind switch
        {
            ListKind.Event => ("calendar", "event"),
            ListKind.Task => ("task list", "task"),
            ListKind.Contact => ("address book", "contact"),
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
        var group = new StackPanel { Spacing = 4 };
        group.Children.Add(new TextBlock
        {
            Style = (Style)Resources["ManagedHeading"],
            Text = (collection + "s").ToUpperInvariant(),
        });
        // A confirmed deletion can precede the next sync of the local list index.
        var hasAnother = rows.Count(row => row.List.CanWrite) > 1;
        for (var index = 0; index < rows.Count; index++)
        {
            var row = rows[index];
            var name = names[row.List.Id];
            var count = row.Controls.Count;
            var items = $"{count} {item}{(count == 1 ? "" : "s")}";
            var grid = new Grid { Style = (Style)Resources["ManagedRow"], ColumnSpacing = 8 };
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var label = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
            var title = new Grid { ColumnSpacing = 8 };
            title.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            title.ColumnDefinitions.Add(new ColumnDefinition());
            title.Children.Add(new Border
            {
                Background = Collection.BrushFor(row.List.Color), Width = 12, Height = 12,
                CornerRadius = new CornerRadius(2), VerticalAlignment = VerticalAlignment.Center,
            });
            var text = new TextBlock { Text = name, FontWeight = FontWeights.Medium, TextTrimming = TextTrimming.CharacterEllipsis };
            Grid.SetColumn(text, 1);
            title.Children.Add(text);
            label.Children.Add(title);
            label.Children.Add(new TextBlock { Style = (Style)Resources["Label"], Text = items });
            grid.Children.Add(label);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
            actions.Children.Add(ActionButton(false, $"Clear {item}s"));
            if (hasAnother && row.CanDelete) actions.Children.Add(ActionButton(true, $"Delete {collection}"));
            Grid.SetColumn(actions, 1);
            grid.Children.Add(actions);
            grid.SizeChanged += (_, e) =>
            {
                var stacked = e.NewSize.Width < 440;
                Grid.SetColumnSpan(label, stacked ? 2 : 1);
                Grid.SetRow(actions, stacked ? 1 : 0);
                Grid.SetColumn(actions, stacked ? 0 : 1);
                Grid.SetColumnSpan(actions, stacked ? 2 : 1);
                grid.RowSpacing = stacked ? 8 : 0;
            };
            group.Children.Add(grid);

            Button ActionButton(bool delete, string action)
            {
                var button = new Button
                {
                    Style = (Style)Resources[delete ? "DeleteListButton" : "ManageButton"],
                    Content = action, IsEnabled = delete ? row.CanDelete : row.CanClear,
                };
                if (delete)
                {
                    var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
                    content.Children.Add(new Icon { Symbol = "trash-2", FontSize = 12 });
                    content.Children.Add(new TextBlock { Text = action, FontSize = 12 });
                    button.Content = content;
                }
                AutomationProperties.SetAutomationId(button, $"{(delete ? "Delete" : "Clear")}{kind}{index}");
                AutomationProperties.SetName(button, $"{action} · {name} · {items}");
                var contents = count > 1 ? $"all {items}" : items;
                var question = !delete ? $"Delete {contents} from “{name}”? The {collection} will remain."
                    : count == 0 ? $"Delete {collection} “{name}” ({items})?"
                    : $"Delete {collection} “{name}” and {contents} in it?";
                button.Click += (_, _) => Manage(kind, row, button, delete, action, question);
                return button;
            }
        }
        ManageRows.Children.Add(group);
    }

    private async void Manage(ListKind kind, ManagedList row, Button button, bool delete, string action, string question)
    {
        var request = detailRequest;
        if (!IsLoaded || !button.IsLoaded || !button.IsEnabled || selected != "Import" || overview ||
            guide != GuideStep.None || !ManageOptions.IsEnabled || page.CopyStatus?.WaitingChanges != 0 ||
            page.ImportOwner is not { } owner || !page.BeginImport(this)) return;
        using var stop = new CancellationTokenSource();
        importStop = stop;
        var id = row.List.Id;
        var started = false;
        uint deleted = 0;
        string? message = null;
        bool Current() => IsLoaded && request == detailRequest && ReferenceEquals(page.ImportOwner, owner);
        async Task<bool> MayContinue() => !stop.IsCancellationRequested && Current() &&
            await CurrentAccount(owner, request) && !stop.IsCancellationRequested && page.CopyStatus?.WaitingChanges == 0;
        void Progress(uint count)
        {
            deleted = count;
            if (Current()) NoticeText(ManageStatus, $"Clearing… {count} of {row.Controls.Count} deleted.");
        }
        try
        {
            if (!await Messages.Confirm(XamlRoot, action + "?",
                question + " This syncs to all devices and cannot be undone.", action, stop: stop.Token)) return;
            importApproved = !delete;
            // Bind the visible name as well as the revision. The list and its controls were read separately.
            if (!Current() || stop.IsCancellationRequested) return;
            var lists = await FileLists(kind);
            if (!lists.Any(list => list.Id == id && list.Name == row.List.Name && list.Color == row.List.Color && list.CanWrite) ||
                !await MayContinue())
            {
                message = "Nothing deleted. Sync and open Import again to check the list.";
                return;
            }
            started = true;
            ImportActivity.Visibility = Visibility.Collapsed;
            NoticeText(ManageStatus, delete ? "Deleting…" : "Clearing…");
            ManageStatus.StartBringIntoView();
            ListStatus? status;
            if (delete)
            {
                status = (await core.DeleteList(id, row.Controls.Revision)).Status;
                if (status == ListStatus.Done) deleted = row.Controls.Count;
            }
            else
            {
                StopClear.IsEnabled = true;
                StopClear.Visibility = Visibility.Visible;
                StopClear.Focus(FocusState.Keyboard);
                status = await ManagedList.Clear(row.Controls.Revision, MayContinue,
                    revision => core.ClearList(id, revision), Progress);
            }
            message = status switch
            {
                ListStatus.Done when deleted == row.Controls.Count => delete ? "List deleted." : "List cleared.",
                ListStatus.Conflict => "The list changed. Sync and open Import again to check it.",
                ListStatus.Refused => "The change was refused. Sync and open Import again to check the list.",
                null => "Clearing stopped. Sync and check the list.",
                _ => "Deletion was not confirmed. Sync and check the list before continuing.",
            };
            if (Current())
            {
                if (status == ListStatus.Done || status is null)
                    await LoadRows(request, refreshFiles: delete, removed: delete ? id : null);
                else ManageRows.Children.Clear();
            }
        }
        catch (CoreException.Unsupported)
        {
            message = "This action requires a sync server.";
        }
        catch (Exception)
        {
            message = started ? "Deletion was not confirmed. Sync and check the list before continuing."
                : "Nothing deleted. Sync and open Import again to check the list.";
            if (Current()) ManageRows.Children.Clear();
        }
        finally
        {
            StopClear.Visibility = Visibility.Collapsed;
            importStop = null;
            importApproved = false;
            if (started) message += $" Confirmed deletions · {deleted} of {row.Controls.Count}.";
            if (page.EndImport(this, owner) && Current())
            {
                // A completed change replaces the clicked row. Avoid focusing another destructive action.
                if (started || !button.IsLoaded || !button.IsEnabled) ManageHeading.Focus(FocusState.Keyboard);
                else button.Focus(FocusState.Keyboard);
                if (message is not null)
                {
                    NoticeText(ManageStatus, message);
                    ManageStatus.StartBringIntoView();
                }
            }
            else if (started && message is not null) page.ShowImportSummary(message);
        }
    }
}
