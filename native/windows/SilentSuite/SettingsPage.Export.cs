// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Windows.Storage.Pickers;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private bool exporting;

    private string ExportMessage
    {
        set
        {
            ExportStatus.Visibility = value.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            ExportStatus.Text = value;
        }
    }

    private async Task<ItemList[]> FileLists(ListKind kind) => kind switch
    {
        ListKind.Event => [.. (await core.Calendars()).Where(c => c.Provider is null).Select(c => new ItemList(c.Id, c.Name, c.Color, c.CanWrite))],
        ListKind.Task => await core.TaskLists(),
        ListKind.Contact => await core.AddressBooks(),
        _ => await core.Notebooks(),
    };

    private async Task ShowExport(int request)
    {
        ExportRows.Children.Clear();
        var available = false;
        foreach (var kind in Enum.GetValues<ListKind>())
        {
            if (request != detailRequest) return;
            var lists = await FileLists(kind);
            var counts = new List<long>();
            foreach (var list in lists)
            {
                if (request != detailRequest) return;
                counts.Add((await core.ListControls(list.Id)).Count);
            }
            if (request != detailRequest) return;
            if (kind == ListKind.Note && lists.Length == 0) continue;
            available |= counts.Sum() > 0;
            AddExport(kind, lists, counts);
        }
        ExportAll.IsEnabled = available;
        ExportMessage = available ? "" : "No items are available. Sync again, then export.";
    }

    private void AddExport(ListKind kind, ItemList[] lists, List<long> counts)
    {
        var (label, all, title, unit) = kind switch
        {
            ListKind.Event => ("Calendar", "All calendars", "Calendar", "event"),
            ListKind.Task => ("Task list", "All task lists", "Tasks", "task"),
            ListKind.Contact => ("Address book", "All address books", "Contacts", "contact"),
            _ => ("Notebook", "All notebooks", "Notes", "note"),
        };
        var row = new StackPanel { Spacing = 8 };
        var picker = new Grid();
        picker.ColumnDefinitions.Add(new ColumnDefinition { MaxWidth = 320 });
        var box = new ComboBox { Header = label, HorizontalAlignment = HorizontalAlignment.Stretch };
        picker.Children.Add(box);
        AutomationProperties.SetAutomationId(box, $"Export{kind}List");
        box.Items.Add(all);
        foreach (var list in lists) box.Items.Add(list.Name);
        var caption = new TextBlock { VerticalAlignment = VerticalAlignment.Center };
        var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        content.Children.Add(new Icon { Symbol = "download", FontSize = 16, Foreground = new SolidColorBrush(Microsoft.UI.Colors.White) });
        content.Children.Add(caption);
        var button = new Button
        {
            Content = content,
            Style = (Style)Application.Current.Resources["MainButton"], HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        AutomationProperties.SetAutomationId(button, $"Export{kind}");
        string? id = null;
        box.SelectionChanged += (_, _) =>
        {
            var index = box.SelectedIndex - 1;
            id = index < 0 ? null : lists[index].Id;
            var count = index < 0 ? counts.Sum() : counts[index];
            caption.Text = $"Export {title} ({count} {unit}{(count == 1 ? "" : "s")})";
            AutomationProperties.SetName(button, caption.Text);
            // Empty notebooks keep their folder when exporting a selection with notes.
            button.IsEnabled = count > 0;
        };
        box.SelectedIndex = 0;
        button.Click += (_, _) => Export(kind, id);
        row.Children.Add(picker);
        row.Children.Add(button);
        if (kind == ListKind.Note)
            row.Children.Add(new TextBlock
            {
                Text = "Saved as a .zip with one folder per notebook and one Markdown (.md) file per note. " +
                    "Counts are estimates. Synced notes require a connection.",
                Style = (Style)Resources["Label"], TextWrapping = TextWrapping.Wrap,
            });
        ExportRows.Children.Add(row);
    }

    private async void Export(ListKind? kind, string? id)
    {
        if (exporting || page.WritingExport || !signedIn || page.IsLocked || selected != "Export"
            || page.TaskSession is not SessionState.SignedIn owner) return;
        var request = detailRequest;
        exporting = true;
        ExportArea.IsEnabled = false;
        ExportMessage = "Preparing export…";
        try
        {
            async Task<bool> Current()
            {
                var state = await core.SessionState();
                return request == detailRequest && IsLoaded && selected == "Export" && !page.IsLocked && signedIn
                    && page.TaskSession == owner && state == owner;
            }
            var files = new List<ExportFile>();
            string[] folders = [];
            var name = "silentsuite-export.zip";
            long count = 0, skipped = 0;
            ListKind[] kinds = kind is { } one ? [one] : Enum.GetValues<ListKind>();
            foreach (var part in kinds)
            {
                if (!await Current()) return;
                var result = await core.ExportData(part, id);
                if (request != detailRequest) return;
                count += result.Count;
                skipped += result.Skipped;
                if (kind is not null) name = result.SuggestedName;
                if (part == ListKind.Note) folders = result.Folders;
                // Export All includes all three root files, even for empty collections.
                files.AddRange(result.Files);
            }
            var totals = $"{count} included, {skipped} skipped.";
            if (!await Current()) return;
            if (kind is not null && count == 0 && folders.Length == 0)
            {
                ExportMessage = $"Nothing to save. {totals}";
                return;
            }
            var extension = ExportWriter.Extension(kind, name);
            var picker = new FileSavePicker(XamlRoot.ContentIslandEnvironment.AppWindowId)
            {
                SuggestedFileName = Path.GetFileNameWithoutExtension(name),
            };
            picker.FileTypeChoices.Add(extension[1..].ToUpperInvariant(), new List<string> { extension });
            ExportMessage = $"Choose where to save. {totals}";
            var picked = await picker.PickSaveFileAsync();
            if (!await Current()) return;
            ExportMessage = "Export cancelled.";
            if (picked is null) return;
            if (!string.Equals(Path.GetExtension(picked.Path), extension, StringComparison.OrdinalIgnoreCase))
            {
                ExportMessage = $"Choose a file ending in {extension}.";
                return;
            }
            var replace = File.Exists(picked.Path);
            if (replace && !await Messages.Confirm(XamlRoot, "Replace existing file?",
                "This will replace the file you selected with the export.", "Replace")) return;
            if (!await Current()) return;
            ExportMessage = "Saving…";
            page.WritingExport = true;
            try
            {
                if (await ExportWriter.Write(picked.Path, replace, kind, files, folders, Current))
                    ExportMessage = $"Export saved. {totals}";
            }
            finally { page.WritingExport = false; }
        }
        catch (Exception error)
        {
            if (request != detailRequest) return;
            ExportMessage = error switch
            {
                CoreException.WaitingChanges => "Changes are waiting to sync. Sync again, then export.",
                CoreException.ServerUnreachable => "Data could not be loaded completely. Connect and sync again, then export.",
                CoreException coreError => Messages.For(coreError),
                _ => "Export failed. Check the destination and try again.",
            };
        }
        finally
        {
            exporting = false;
            ExportArea.IsEnabled = true;
        }
    }
}
