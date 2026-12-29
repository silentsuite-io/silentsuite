// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private const string ChoiceFailed = "Couldn’t confirm your choices. Check your connection and try again.";
    private readonly List<Control> freeControls = [];
    private bool choiceFailed;

    private void ClearSubscription()
    {
        foreach (var control in freeControls)
        {
            if (control is DropDownButton button) button.Flyout?.Hide();
            control.IsEnabled = false;
        }
        freeControls.Clear();
    }

    private static bool ReadyForChoice(SyncStatus? status) =>
        status is { Phase: SyncPhase.Idle, WaitingChanges: 0, LastSynced: not null,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };

    internal void RefreshSubscription(SyncStatus? previous, SyncStatus status)
    {
        if (selected == "Subscription" && !overview && IsLoaded && !page.IsLocked && !page.ChoosingFree &&
            (previous?.Phase != status.Phase || ReadyForChoice(previous) != ReadyForChoice(status) ||
                ManagedList.SyncFinished(previous, status)))
            LoadSubscription();
    }

    private bool CurrentSubscription(int request, SessionState.SignedIn owner) =>
        detailRequest == request && IsLoaded && !overview && selected == "Subscription" &&
        signedIn && hostedSession && !page.IsLocked && ReferenceEquals(page.TaskSession, owner);

    private void LoadSubscription(string? focus = null)
    {
        if (page.TaskSession is not SessionState.SignedIn { Hosted: true } owner) return;
        var request = ++detailRequest;
        ClearSubscription();
        void Message(string text) => AccountDetails.Children.Add(new TextBlock
        {
            Text = page.Translate(text), TextWrapping = TextWrapping.Wrap,
        });
        // Keep the last confirmed choices disabled during sync and readback.
        if (AccountDetails.Children.Count == 0) Message("Loading…");
        if (page.CopyStatus?.Phase == SyncPhase.Syncing) return;
        bool Current() => CurrentSubscription(request, owner);
        page.Try(async () =>
        {
            DesktopAccount? account = null;
            FreeLists? lists = null;
            FreeNotes? notes = null;
            try
            {
                if (await core.SessionState() != owner || !Current()) return;
                account = await core.AccountDetails();
                if (!Current()) return;
                if (account is { Plan: "free", StoragePercent: <= 100 } &&
                    owner.Access == AccountAccess.ReadWrite && ReadyForChoice(page.CopyStatus))
                {
                    lists = await core.FreeLists(owner);
                    if (!Current()) return;
                    notes = await core.FreeNotes(owner);
                    if (!Current()) return;
                    if (notes.Revision != lists.Revision) lists = null;
                }
            }
            catch (CoreException) { /* A note read can fail independently of the list choices. */ }
            if (!Current()) return;
            try
            {
                if (await core.SessionState() != owner || !Current()) return;
            }
            catch (CoreException)
            {
                if (!Current()) return;
                account = null;
                lists = null;
                notes = null;
            }
            AccountDetails.Children.Clear();
            if (choiceFailed) Message(ChoiceFailed);
            if (account?.Plan is "premium" or "free")
                Value(AccountDetails, page.Translate("Your plan"), account.Plan == "premium" ? "Premium" : "Free");
            if (account?.TrialDaysLeft is { } days)
                Value(AccountDetails, page.Translate("Trial days left"), days.ToString());
            if (account?.Plan == "premium") return;
            if (account is { Plan: "free", StoragePercent: uint used } && used <= 100)
            {
                var storage = page.Translate("Storage");
                Value(AccountDetails, storage, $"{used}%");
                var bar = new ProgressBar
                {
                    Value = used, Maximum = 100, Height = 8,
                    Foreground = (Brush)Application.Current.Resources[used >= 80 ? "amber-500" : "primary-text"],
                };
                AutomationProperties.SetName(bar, storage);
                AutomationProperties.SetAutomationId(bar, "FreeStorage");
                AccountDetails.Children.Add(bar);
            }
            if (lists is not null && ReadyForChoice(page.CopyStatus))
            {
                ShowFreeLists(request, owner, lists);
                if (notes is not null) ShowFreeNotes(request, owner, notes);
            }
            if (lists is null || notes is null)
            {
                if (!choiceFailed) Message(ChoiceFailed);
                var check = new Button { Content = page.Translate("Check storage and collections") };
                AutomationProperties.SetAutomationId(check, "CheckUsage");
                check.Click += (_, _) =>
                {
                    if (!Current() || page.ChoosingFree) return;
                    choiceFailed = false;
                    LoadSubscription();
                };
                freeControls.Add(check);
                AccountDetails.Children.Add(check);
            }
            if (focus is not null)
                freeControls.FirstOrDefault(c => AutomationProperties.GetAutomationId(c) == focus)?.Focus(FocusState.Keyboard);
        });
    }

    // Labels are for display only. Never expose a share or note UID to disambiguate names.
    private static string[] ChoiceNames(IEnumerable<string> names, string fallback)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return names.Select((name, index) =>
        {
            var title = string.IsNullOrWhiteSpace(name) ? $"{fallback} {index + 1}" : name.Trim();
            var unique = title;
            for (var n = 2; !seen.Add(unique); n++) unique = $"{title} ({n})";
            return unique;
        }).ToArray();
    }

    private void ShowFreeLists(int request, SessionState.SignedIn owner, FreeLists lists)
    {
        var groups = lists.Lists.GroupBy(row => row.OwnedKind)
            .Where(group => group.Count() > 1 || !group.First().Selected).OrderBy(group => group.Key is null).ToArray();
        if (groups.Length == 0) return;
        AccountDetails.Children.Add(new TextBlock
        {
            Text = page.Translate("Choose which collections to use on Free. Your other collections stay available to read and export. Extra incoming shares are paused."),
            TextWrapping = TextWrapping.Wrap,
        });
        foreach (var group in groups)
        {
            var label = page.Translate(group.Key switch
            {
                ListKind.Event => "Calendar",
                ListKind.Contact => "Address book",
                ListKind.Task => "Task list",
                ListKind.Note => "Notebook",
                null => "Shared with you",
                _ => throw new ArgumentOutOfRangeException(),
            });
            var names = ChoiceNames(group.Select(row => row.Name), label);
            var menu = new MenuFlyout();
            var current = page.Translate("Choose a collection");
            var id = "Free" + (group.Key?.ToString() ?? "Incoming");
            var index = 0;
            foreach (var row in group)
            {
                var item = new MenuFlyoutItem { Text = names[index++] };
                if (row.Selected) current = item.Text;
                else item.Click += (_, _) => SaveChoice(request, owner, id,
                    () => core.ChooseFreeList(owner, lists.Revision, row.Id));
                menu.Items.Add(item);
            }
            AccountDetails.Children.Add(new TextBlock { Text = label, Style = (Style)Resources["Label"] });
            var button = new DropDownButton
            {
                Content = new TextBlock { Text = current, TextTrimming = TextTrimming.CharacterEllipsis },
                Flyout = menu, HorizontalAlignment = HorizontalAlignment.Stretch,
            };
            AutomationProperties.SetName(button, $"{label}: {current}");
            AutomationProperties.SetAutomationId(button, id);
            freeControls.Add(button);
            AccountDetails.Children.Add(button);
        }
    }

    private void ShowFreeNotes(int request, SessionState.SignedIn owner, FreeNotes notes)
    {
        const int limit = 10;
        if (notes.Notes.Length <= limit) return;
        AccountDetails.Children.Add(new TextBlock
        {
            Text = page.Translate("Choose up to 10 notes to edit on Free. The rest stay readable.") + " " +
                page.Translate("Notes stay read-only in this Windows app."),
            TextWrapping = TextWrapping.Wrap,
        });
        var rows = new StackPanel();
        var names = ChoiceNames(notes.Notes.Select(note => note.Title), page.Translate("Untitled"));
        var chosen = notes.Notes.Where(note => note.Selected).Select(note => note.Id).ToArray();
        var index = 0;
        foreach (var note in notes.Notes)
        {
            var id = $"FreeNote{index}";
            var box = new CheckBox
            {
                Content = new TextBlock { Text = names[index], TextWrapping = TextWrapping.Wrap },
                MinHeight = 44, IsChecked = note.Selected, IsEnabled = note.Selected || chosen.Length < limit,
                HorizontalAlignment = HorizontalAlignment.Stretch,
            };
            AutomationProperties.SetName(box, names[index++]);
            AutomationProperties.SetAutomationId(box, id);
            // Keyboard and automation both change ToggleState. Roll it back until confirmed.
            void Toggle(object sender, RoutedEventArgs args)
            {
                if (box.IsChecked == note.Selected) return;
                box.IsChecked = note.Selected;
                var ids = note.Selected ? chosen.Where(uid => uid != note.Id).ToArray() : chosen.Append(note.Id).ToArray();
                if (ids.Length <= limit)
                    SaveChoice(request, owner, id, () => core.ChooseFreeNotes(owner, notes.Revision, notes.NoteRevision, ids));
            }
            box.Checked += Toggle;
            box.Unchecked += Toggle;
            freeControls.Add(box);
            rows.Children.Add(box);
        }
        AccountDetails.Children.Add(new ScrollViewer { MaxHeight = 240, Content = rows });
    }

    private void SaveChoice(int request, SessionState.SignedIn owner, string focus, Func<Task<ListStatus>> write)
    {
        bool Current() => CurrentSubscription(request, owner) && owner.Access == AccountAccess.ReadWrite &&
            ReadyForChoice(page.CopyStatus);
        if (!Current() || !page.BeginFreeChoice(this)) return;
        page.Try(async () =>
        {
            var confirmed = false;
            try
            {
                foreach (var control in freeControls) control.IsEnabled = false;
                // The core compares the reviewed revision again at the point of mutation.
                if (await core.SessionState() != owner || !Current()) return;
                if (await core.AccountDetails() is not { Plan: "free", StoragePercent: <= 100 } || !Current()) return;
                if (!ReadyForChoice(await core.SyncStatus()) || !Current()) return;
                if (await core.SessionState() != owner || !Current()) return;
                confirmed = await write() == ListStatus.Done;
            }
            catch (CoreException) { /* Read back once. Never replay a possibly committed choice. */ }
            finally
            {
                if (page.EndFreeChoice(this, owner) && IsLoaded && selected == "Subscription" && !overview && !page.IsLocked)
                {
                    if (CurrentSubscription(request, owner))
                    {
                        choiceFailed = !confirmed;
                        LoadSubscription(focus);
                    }
                    else ShowDetails();
                }
            }
        });
    }
}
