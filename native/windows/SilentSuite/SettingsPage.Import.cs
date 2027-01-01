// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Windows.Storage.Pickers;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private const string MarkdownKey = "import.markdown";
    private bool? markdownEnabled;
    private bool destinationsReady;
    private readonly Dictionary<ListKind, string> selectedDestinations = [];
    private bool restoreHeaders;
    private bool importApproved;
    private bool loadingRows;
    private bool rowsIncomplete;
    private bool syncFinishedSinceRead;
    private string? manageWarning;
    private CancellationTokenSource? importStop;
    private TaskCompletionSource<DuplicateChoice?>? decision;

    private void ClearImport()
    {
        StopImport();
        if (guide != GuideStep.None) ShowGuide(GuideStep.None, reset: true);
        ResumeWelcome.Visibility = Visibility.Collapsed;
        markdownEnabled = null;
        loadingRows = rowsIncomplete = syncFinishedSinceRead = false;
        destinationsReady = false;
        selectedDestinations.Clear();
        restoreHeaders = false;
        MarkdownCard.Visibility = ImportActivity.Visibility = Visibility.Collapsed;
        ImportRows.Children.Clear();
        ManageCard.Visibility = StopClear.Visibility = Visibility.Collapsed;
        ManageRows.Children.Clear();
        manageWarning = null;
        NoticeText(ManageStatus, null);
        ImportStatus.Text = "";
        ImportTitles.ItemsSource = null;
    }

    private static void NoticeText(TextBlock block, string? text)
    {
        block.Text = text ?? "";
        block.Visibility = string.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
    }

    internal void ShowImportAccess(bool syncFinished = false)
    {
        if (selected is not ("Experimental" or "Import")) return;
        MarkdownImport.Visibility = markdownEnabled.HasValue ? Visibility.Visible : Visibility.Collapsed;
        var reason = page.ImportRestriction(importApproved, Welcome);
        if (Welcome)
        {
            var ready = !loadingRows && reason is null && !page.IsSaving;
            WelcomeFiles.IsEnabled = ready;
            ImportOptions.IsEnabled = destinationsReady && ready;
            if (decision is not null) ContinueImport.IsEnabled = reason is null && importStop?.IsCancellationRequested == false;
            NoticeText(WelcomeNotice, reason is null ? null : page.Translate(reason));
            if (page.CopyStatus?.Phase is SyncPhase.Offline or SyncPhase.Failed || page.IsLocked) StopImport();
            return;
        }
        GuideAccess(reason);
        syncFinishedSinceRead |= syncFinished;
        ImportOptions.IsEnabled = destinationsReady && !loadingRows && reason is null && !page.IsSaving;
        ManageOptions.IsEnabled = ImportOptions.IsEnabled && page.CopyStatus?.WaitingChanges == 0;
        NoticeText(ManageNotice, page.CopyStatus?.WaitingChanges > 0
            ? "Resolve unsaved changes or sync pending edits before clearing or deleting." : manageWarning);
        if (decision is not null) ContinueImport.IsEnabled = reason is null && importStop?.IsCancellationRequested == false;
        CheckResume(syncFinished);
        ShowImportReason(reason);
        MarkdownImport.IsEnabled = markdownEnabled.HasValue && reason is null && !page.IsSaving;
        NoticeText(MarkdownStatus, reason ?? (markdownEnabled.HasValue ? null : "Markdown import setting unavailable."));
        if (page.CopyStatus?.Phase is SyncPhase.Offline or SyncPhase.Failed || page.IsLocked) StopImport();

        // Sync may finish during a list read or a confirmation. Recheck only incomplete
        // controls once per completed sync, leaving the file pickers and results intact.
        if (selected == "Import" && IsLoaded && !overview && ManageOptions.IsEnabled &&
            rowsIncomplete && syncFinishedSinceRead && importStop is null)
            page.Try(() => LoadRows(detailRequest, refreshFiles: false));
    }

    private async void LoadImport(int request)
    {
        ImportIntro.Text = "Import calendar events, tasks and contacts from other apps. Files are read on this device.";
        ShowImportAccess();
        if (!page.CanManageLists || page.IsLocked) return;
        if (selected == "Import")
        {
            ImportStatus.Text = "Loading destinations…";
            ImportActivity.Visibility = Visibility.Visible;
        }
        try
        {
            var enabled = await core.DeviceValue(MarkdownKey) == "true";
            if (request != detailRequest) return;
            markdownEnabled = enabled;
        }
        catch (CoreException)
        {
            if (request != detailRequest) return;
            markdownEnabled = null;
        }
        if (selected == "Experimental")
        {
            MarkdownImport.IsEnabled = false;
            MarkdownImport.IsOn = markdownEnabled == true;
            MarkdownCard.Visibility = Visibility.Visible;
            ShowImportAccess();
            return;
        }
        if (markdownEnabled == true)
            ImportIntro.Text = "Import calendar events, tasks, contacts and notes from other apps. Files are read on this device.";
        await LoadRows(request, refreshFiles: true);
    }

    private async Task LoadRows(int request, bool refreshFiles, string? removed = null)
    {
        loadingRows = true;
        syncFinishedSinceRead = false;
        rowsIncomplete = page.CopyStatus?.WaitingChanges > 0;
        ShowImportAccess();
        if (refreshFiles)
        {
            destinationsReady = false;
            ImportRows.Children.Clear();
        }
        ManageRows.Children.Clear();
        manageWarning = null;
        ManageCard.Visibility = Visibility.Visible;
        try
        {
            foreach (var kind in Enum.GetValues<ListKind>())
            {
                if (kind == ListKind.Note && (!refreshFiles || markdownEnabled != true)) continue;
                var lists = await FileLists(kind);
                if (request != detailRequest) return;
                var ordinary = lists.Where(list => list.Id != removed &&
                    !list.Id.StartsWith("caldav:hosted:", StringComparison.Ordinal)).ToArray();
                var names = ImportReader.DestinationNames(ordinary);
                if (refreshFiles) AddImportRow(kind, ordinary.Where(list => list.CanWrite).ToArray(), names);
                if (kind == ListKind.Note) continue;
                var rows = new List<ManagedList>();
                foreach (var list in ordinary)
                {
                    // A missing list must not block importing files to the others.
                    ListControls? controls;
                    try { controls = await core.ListControls(list.Id); }
                    catch (CoreException) { controls = null; }
                    if (request != detailRequest) return;
                    if (controls is null || controls.DeleteBlock is ListBlock.NotLoaded or ListBlock.WaitingChanges)
                        rowsIncomplete = true;
                    if (controls is null || controls.DeleteBlock == ListBlock.NotLoaded)
                        manageWarning = "Some lists are unavailable. Sync to refresh them.";
                    else if (controls.DeleteBlock != ListBlock.Generated)
                        rows.Add(new ManagedList(list, controls));
                }
                AddManagedGroup(kind, rows, names);
            }
            destinationsReady = true;
            if (refreshFiles) ImportActivity.Visibility = Visibility.Collapsed;
        }
        catch (CoreException)
        {
            if (request != detailRequest) return;
            ManageRows.Children.Clear();
            rowsIncomplete = true;
            manageWarning = "Could not load lists. Sync and open Import again.";
            if (refreshFiles) ReportImport("Could not load destinations. Sync and open Import again.");
        }
        finally
        {
            if (request == detailRequest)
            {
                loadingRows = false;
                ShowImportAccess();
            }
        }
    }

    private async void OnMarkdownImport(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded || selected != "Experimental" || !MarkdownImport.IsEnabled || markdownEnabled == MarkdownImport.IsOn) return;
        var enable = MarkdownImport.IsOn;
        var request = detailRequest;
        if (page.ImportOwner is not { } owner || !page.BeginImport(this))
        {
            MarkdownImport.IsOn = markdownEnabled == true;
            return;
        }
        var failed = true;
        try
        {
            if (!await CurrentAccount(owner, request)) return;
            await core.SetDeviceValue(MarkdownKey, enable ? "true" : null);
            var actual = await core.DeviceValue(MarkdownKey) == "true";
            if (request == detailRequest) markdownEnabled = actual;
            failed = actual != enable;
        }
        catch (CoreException)
        {
            if (request == detailRequest) markdownEnabled = null;
            failed = true;
        }
        finally
        {
            if (request == detailRequest) MarkdownImport.IsOn = markdownEnabled == true;
            page.EndImport(this, owner);
            if (request == detailRequest)
            {
                if (failed) NoticeText(MarkdownStatus, "Could not confirm the change. Reopen Experimental to check.");
                if (MarkdownImport.IsEnabled) MarkdownImport.Focus(FocusState.Keyboard);
            }
        }
    }

    private async Task<bool> CurrentAccount(SessionState.SignedIn owner, int request, string? destination = null)
    {
        if (Welcome)
        {
            if (destination is null || page.ImportRestriction(importApproved, true) is not null) return false;
            // A routine sync may start after approval. ImportStep checks access again at write time.
            if (!importApproved && !(await core.ImportDestinations()).Contains(destination))
                return false;
        }
        var state = await core.SessionState();
        return IsLoaded && request == detailRequest && ReferenceEquals(page.ImportOwner, owner)
            && page.ImportRestriction(importApproved, Welcome) is null
            && state is SessionState.SignedIn { Remembered: true, Access: AccountAccess.ReadWrite } user
            && (!user.Hosted || Welcome) && user.Hosted == owner.Hosted
            && user.Username == owner.Username && user.ServerUrl == owner.ServerUrl;
    }

    private void AddImportRow(ListKind kind, ItemList[] lists, IReadOnlyDictionary<string, string> names)
    {
        var (title, label, formats) = kind switch
        {
            ListKind.Event => ("Calendar Events", "Calendar", "iCalendar (.ics), up to 10 MiB per file"),
            ListKind.Task => ("Tasks", "Task list", "iCalendar (.ics) or Todoist (.csv), up to 10 MiB per file"),
            ListKind.Contact => ("Contacts", "Address book", "vCard (.vcf), up to 50 MiB per file"),
            _ => ("Notes", "Notebook", "Markdown (.md), up to 512 KiB per file"),
        };
        if (Welcome)
        {
            title = page.Translate(kind == ListKind.Event ? "Calendar" : title);
            label = page.Translate(label);
            formats = page.Translate(formats);
        }
        var row = new StackPanel
        {
            Tag = kind.ToString(), Spacing = 8, Style = (Style)Resources["Card"],
            Visibility = guide == GuideStep.None || GuidedKind == kind ? Visibility.Visible : Visibility.Collapsed,
        };
        var heading = new TextBlock { Text = title, Style = (Style)Resources["ConnectionName"] };
        row.Children.Add(heading);
        row.Children.Add(new TextBlock { Text = formats, Style = (Style)Resources["Label"] });
        ImportRows.Children.Add(row);
        if (lists.Length == 0)
        {
            row.Children.Add(new TextBlock { Text = "No writable destination. Sync and open Import again.", TextWrapping = TextWrapping.Wrap });
            return;
        }
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var destination = new ComboBox { Header = label, HorizontalAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetAutomationId(destination, $"Import{kind}List");
        AutomationProperties.SetName(destination, label);
        foreach (var list in lists) destination.Items.Add(names[list.Id]);
        // Deleting another list can rebuild the pickers. Keep choices by ID, never by position.
        destination.SelectionChanged += (_, _) =>
        {
            if (destination.SelectedIndex >= 0) selectedDestinations[kind] = lists[destination.SelectedIndex].Id;
        };
        var selectedId = selectedDestinations.GetValueOrDefault(kind);
        destination.SelectedIndex = Math.Max(0, Array.FindIndex(lists, list => list.Id == selectedId));
        grid.Children.Add(destination);
        var choose = new Button
        {
            Content = Welcome ? page.Translate("Choose files") : "Choose files", Style = (Style)Application.Current.Resources["OutlineButton"],
            VerticalAlignment = VerticalAlignment.Bottom, MinHeight = 44,
        };
        AutomationProperties.SetAutomationId(choose, $"Import{kind}");
        AutomationProperties.SetName(choose, Welcome ? $"{page.Translate("Choose files")} · {title}" : $"Choose files for {title}");
        Grid.SetColumn(choose, 1);
        grid.Children.Add(choose);
        row.Children.Add(grid);
        CheckBox? restore = null;
        if (kind == ListKind.Note)
        {
            restore = new CheckBox { Content = "Restore SilentSuite export headers", IsChecked = restoreHeaders };
            restore.Checked += (_, _) => restoreHeaders = true;
            restore.Unchecked += (_, _) => restoreHeaders = false;
            AutomationProperties.SetAutomationId(restore, "RestoreHeaders");
            row.Children.Add(restore);
            row.Children.Add(new TextBlock
            {
                Text = "Use saved titles and dates and remove matching export headers. Otherwise keep the whole file.",
                Style = (Style)Resources["Label"],
            });
        }
        choose.Click += (_, _) =>
        {
            var index = destination.SelectedIndex;
            if (index < 0) return;
            var id = lists[index].Id;
            Import(kind, id, names[id], restore?.IsChecked == true, choose);
        };
    }

    private void ReportImport(string message)
    {
        ImportStatus.Text = Welcome ? page.Translate(message) : message;
        ImportActivity.Visibility = Visibility.Visible;
        ImportStatus.StartBringIntoView();
    }

    private void OnImportKey(object sender, Microsoft.UI.Xaml.Input.KeyRoutedEventArgs e)
    {
        if (e.Key != Windows.System.VirtualKey.Escape) return;
        if (Welcome)
        {
            e.Handled = true;
            LeaveWelcome();
            return;
        }
        if (importStop is null) return;
        e.Handled = true;
        StopImport();
    }

    private void ImportActionChanged(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded) return;
        var next = ImportUpdate.IsChecked == true ? "Update and import" : "Continue";
        ContinueImport.Content = Welcome ? page.Translate(next) : next;
    }

    private void OnCancelImport(object sender, RoutedEventArgs e)
    {
        if (Welcome) LeaveWelcome();
        else StopImport();
    }

    internal void StopImport()
    {
        if (importStop is null || importStop.IsCancellationRequested) return;
        importStop.Cancel();
        StopClear.IsEnabled = false;
        decision?.TrySetResult(null);
        CancelImport.IsEnabled = ContinueImport.IsEnabled = false;
        CancelImport.Content = Welcome ? page.Translate("Stopping…") : "Stopping…";
    }

    private void OnContinueImport(object sender, RoutedEventArgs e)
    {
        var choice = ImportUpdate.IsChecked == true ? DuplicateChoice.Update
            : ImportAddCopies.IsChecked == true ? DuplicateChoice.AddCopies : DuplicateChoice.Skip;
        decision?.TrySetResult(choice);
    }

    private async Task<DuplicateChoice?> Review(ImportPreview preview, string destination)
    {
        var items = preview.Titles.Length == 1 ? "1 item" : $"{preview.Titles.Length} items";
        var matches = preview.Matches == 1 ? "1 match" : $"{preview.Matches} matches";
        ReportImport((Welcome ? page.AppLanguage : "en") switch
        {
            "de" => $"Import nach {destination} · {preview.Titles.Length} Einträge · {preview.Matches} Treffer · {preview.Ambiguous} unklar · {preview.Skipped} übersprungen",
            "it" => $"Importa in {destination} · {preview.Titles.Length} elementi · {preview.Matches} corrispondenze · {preview.Ambiguous} ambigue · {preview.Skipped} ignorati",
            _ => $"Import to {destination} · {items} · {matches} · {preview.Ambiguous} ambiguous · {preview.Skipped} skipped",
        });
        ImportTitles.ItemsSource = preview.Titles;
        var count = preview.Incomplete;
        ImportIncomplete.Text = (page.AppLanguage, count) switch
        {
            ("de", 1) => "Bei 1 Aufgabe gehen beim Import Wiederholung, Datum, Dauer oder Frist verloren.",
            ("de", _) => $"Bei {count} Aufgaben gehen beim Import Wiederholung, Datum, Dauer oder Frist verloren.",
            ("it", 1) => "1 attività perderà una ripetizione, una data, una durata o una scadenza durante l’importazione.",
            ("it", _) => $"{count} attività perderanno una ripetizione, una data, una durata o una scadenza durante l’importazione.",
            (_, 1) => "1 task will lose a repeat, date, duration or deadline during import.",
            _ => $"{count} tasks will lose a repeat, date, duration or deadline during import.",
        };
        ImportIncomplete.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
        ImportSkip.IsChecked = true;
        ImportReview.Visibility = ContinueImport.Visibility = Visibility.Visible;
        ContinueImport.IsEnabled = page.ImportRestriction(welcome: Welcome) is null;
        decision = new TaskCompletionSource<DuplicateChoice?>(TaskCreationOptions.RunContinuationsAsynchronously);
        ImportSkip.Focus(FocusState.Keyboard);
        try { return await decision.Task; }
        finally
        {
            decision = null;
            ImportReview.Visibility = ContinueImport.Visibility = Visibility.Collapsed;
            ImportTitles.ItemsSource = null;
        }
    }

    private string Totals(long saved, long skipped, long pending, long refused) => (Welcome ? page.AppLanguage : "en") switch
    {
        "de" => $"{saved} gespeichert · {skipped} übersprungen · {pending} ausstehend · {refused} abgelehnt",
        "it" => $"{saved} salvati · {skipped} ignorati · {pending} in attesa · {refused} rifiutati",
        _ => $"{saved} saved · {skipped} skipped · {pending} pending · {refused} refused",
    };

    private async void Import(ListKind kind, string listId, string destination, bool restore, Button choose)
    {
        var request = detailRequest;
        if (Welcome && (kind == ListKind.Note || restore)) return;
        if (loadingRows || !destinationsReady || selected != "Import" || !IsLoaded || overview || !choose.IsLoaded ||
            (guide != GuideStep.None && (GuidedKind != kind || ImportOptions.Visibility != Visibility.Visible)) ||
            page.ImportOwner is not { } owner || !page.BeginImport(this)) return;
        using var stop = new CancellationTokenSource();
        importStop = stop;
        string? previewId = null;
        var started = false;
        var completed = false;
        var totals = "";
        var message = "Import cancelled.";
        bool Current() => IsLoaded && request == detailRequest && ReferenceEquals(page.ImportOwner, owner);
        try
        {
            var picker = new FileOpenPicker(XamlRoot.ContentIslandEnvironment.AppWindowId);
            foreach (var extension in ImportReader.Extensions(kind)) picker.FileTypeFilter.Add(extension);
            var selection = await picker.PickMultipleFilesAsync();
            if (selection is null || selection.Count == 0 || !Current()) return;
            if (selection.Count > 10_000) throw new InvalidDataException();
            stop.Token.ThrowIfCancellationRequested();
            ImportOptions.Visibility = Visibility.Collapsed;
            CancelImport.Content = Welcome ? page.Translate("Not now") : "Cancel";
            CancelImport.Visibility = Visibility.Visible;
            CancelImport.IsEnabled = true;
            ReportImport("Reading files…");
            CancelImport.Focus(FocusState.Keyboard);
            var paths = selection.Select(file => file.Path).ToArray();
            var files = await Task.Run(() => ImportReader.Read(kind, paths, stop.Token), stop.Token);
            stop.Token.ThrowIfCancellationRequested();
            if (!await CurrentAccount(owner, request, listId))
            {
                message = "Sync and choose files again to review this import.";
                return;
            }
            stop.Token.ThrowIfCancellationRequested();
            ReportImport("Checking for matches…");
            var preview = await core.PreviewImport(kind, listId, files, restore);
            previewId = preview.Id;
            stop.Token.ThrowIfCancellationRequested();
            if (!Current()) return;
            totals = Totals(0, preview.Skipped, 0, 0);
            if (preview.Titles.Length == 0)
            {
                message = "Nothing to import.";
                return;
            }
            var choice = await Review(preview, destination);
            if (choice is null || stop.IsCancellationRequested) return;
            importApproved = true;
            if (!await CurrentAccount(owner, request, listId))
            {
                message = "Sync and choose files again to review this import.";
                return;
            }
            CancelImport.Content = Welcome ? page.Translate("Stop") : "Stop after this batch";
            CancelImport.Focus(FocusState.Keyboard);
            while (Current() && !stop.IsCancellationRequested)
            {
                ReportImport($"{(Welcome ? page.Translate("Importing…") : "Importing…")} {totals}");
                started = true;
                // Only the first batch carries consent for this exact preview.
                var progress = await core.ImportStep(preview.Id, choice);
                choice = null;
                totals = Totals(progress.Saved, progress.Skipped, progress.Pending, progress.Refused);
                if (progress.Done)
                {
                    previewId = null;
                    completed = progress.Saved > 0 && progress.Pending == 0 && progress.Refused == 0;
                    message = progress.Pending > 0 ? "Sync to confirm pending changes before importing again."
                        : progress.Refused > 0 ? "Import stopped. Review refused changes before importing again." : "Import finished.";
                    return;
                }
                if (progress.Pending > 0 || progress.Refused > 0)
                {
                    message = "Import stopped. Sync and review changes before importing again.";
                    return;
                }
                // Yield to Stop and session notifications even when a batch completes synchronously.
                await Task.Yield();
            }
            if (started) message = "Import stopped. Saved changes remain.";
        }
        catch (OperationCanceledException) when (!started) { }
        catch (Exception error)
        {
            message = error switch
            {
                NotSupportedException => "Choose local files on this device.",
                InvalidDataException => "Check the file types and sizes. Choose at most 10,000 files and 64 MiB in total.",
                IOException or UnauthorizedAccessException => "Could not read the selected files. Check access and choose them again.",
                CoreException.InvalidInput when !started => "No files were imported. Check the file format or choose a smaller selection (up to 100,000 items).",
                CoreException.Unsupported => "This import is not supported.",
                CoreException.WaitingChanges => "Resolve pending changes and sync before importing.",
                CoreException.ReadOnly or CoreException.SessionEnded or CoreException.AccessUnconfirmed => Messages.For((CoreException)error),
                _ => "Could not confirm the import. Sync and choose the files again for a new review.",
            };
            if (started) message = "Import interrupted. Check the destination before choosing files again. Last confirmed totals ·";
            if (Current() && !stop.IsCancellationRequested &&
                (error is CoreException.ServerUnreachable or CoreException.NotFound || (started && error is CoreException.InvalidInput)))
            {
                // A failed step consumes consent. Sync, then require a new selection and review.
                try { await core.SyncNow(); }
                catch (Exception) { message = "Sync failed. Check the destination before importing again."; }
            }
        }
        finally
        {
            CancelImport.Visibility = Visibility.Collapsed;
            if (previewId is not null)
            {
                try { await core.CancelImport(previewId); }
                catch (Exception) { message = "Could not confirm cancellation. Sync and check the destination."; }
            }
            if (!Welcome && started && Current())
            {
                NoticeText(ManageStatus, null);
                await LoadRows(request, refreshFiles: false);
            }
            importStop = null;
            importApproved = false;
            ImportOptions.Visibility = Visibility.Visible;
            if (Welcome) message = page.Translate(message);
            var result = $"{message} {totals}".TrimEnd();
            if (page.EndImport(this, owner) && Current())
            {
                if (Welcome && leaveWelcome && !started) page.CloseWelcome();
                else if (completed && !stop.IsCancellationRequested && GuidedKind == kind)
                {
                    ImportStatus.Text = result;
                    ShowGuide(guide, saved: true);
                }
                else
                {
                    if (choose.IsEnabled) choose.Focus(FocusState.Keyboard);
                    ReportImport(result);
                }
            }
            else if (started) page.ShowImportSummary(result);
        }
    }
}
