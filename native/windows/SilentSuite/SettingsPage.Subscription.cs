// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    internal bool BlockingNoticeNavigation => busy || exporting;
    internal bool ShowsEndedCard => !overview && selected == "Subscription" && EndedCard.Visibility == Visibility.Visible;

    internal void OpenNoticeSection(bool export)
    {
        var target = export ? "Export" : "Subscription";
        if (!signedIn || !hostedSession || page.IsLocked || page.IsSaving || BlockingNoticeNavigation ||
            !links.TryGetValue(target, out var link) || !link.IsEnabled) return;
        if (selected != target || overview)
        {
            // A newly mounted narrow Settings page would otherwise open its overview on first layout.
            narrow = page.XamlRoot.Size.Width < 1024;
            selected = target;
            overview = false;
            Show();
        }
        if (IsLoaded) FocusNoticeSection();
    }

    private void FocusNoticeSection()
    {
        if (overview) return;
        if (selected == "Subscription") SectionTitle.Focus(FocusState.Keyboard);
        if (selected != "Export") return;
        // The notice button is being removed. Let WinUI finish its fallback
        // focus move and lay out the newly visible Export panel first.
        var owner = page.TaskSession;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!IsLoaded || overview || selected != "Export" || page.IsLocked ||
                !ReferenceEquals(page.TaskSession, owner)) return;
            ExportArea.UpdateLayout();
            ExportHeading.Focus(FocusState.Keyboard);
        });
    }

    internal void ShowAccountNotice()
    {
        // A delayed account-details response must not repopulate either notice.
        var active = selected == "Subscription" && !overview && signedIn && hostedSession;
        var text = active ? page.TrialLabel : null;
        TrialSummary.Text = text ?? "";
        TrialSummary.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
        var title = active ? page.EndedTitle : null;
        EndedCard.Visibility = title is null ? Visibility.Collapsed : Visibility.Visible;
        EndedHeadline.Text = title ?? "";
        EndedDetail.Text = title is null ? "" : page.Translate("Your data is safe and read-only.");
        EndedCardExport.Content = page.Translate("Export your data");
        page.ShowEndedBanner();
    }

    private const string ChoiceFailed = "Couldn’t confirm your choices. Check your connection and try again.";
    private readonly List<Control> freeControls = [];
    private bool choiceFailed;
    private readonly TextBlock planWaitHint = new() { TextWrapping = TextWrapping.Wrap };

    internal void ShowPlanWait() =>
        planWaitHint.Visibility = page.HasPlanWait ? Visibility.Visible : Visibility.Collapsed;

    // A session notification and sync can each replace the same controls. Keep the
    // target across those requests, but don't pull focus back if the user moved on.
    private string? freeFocus;

    private static string FocusKey(Control control) =>
        control.Tag as string ?? AutomationProperties.GetAutomationId(control);

    private void ClearSubscription(string? chosen = null)
    {
        var active = IsLoaded && !overview && selected == "Subscription" && signedIn && !page.IsLocked;
        if (!active) freeFocus = null;
        if (chosen is null && freeControls.FirstOrDefault(c => c.FocusState != FocusState.Unfocused) is { } focused)
            chosen = FocusKey(focused);
        foreach (var control in freeControls)
        {
            if (control is DropDownButton button) button.Flyout?.Hide();
            control.IsEnabled = false;
        }
        freeControls.Clear();
        if (active && chosen is not null)
        {
            freeFocus = chosen;
            SectionTitle.Focus(FocusState.Keyboard);
        }
    }

    private void RestoreSubscriptionFocus(int request, SessionState.SignedIn owner)
    {
        if (freeFocus is null) return;
        var target = freeControls.FirstOrDefault(c => c.IsEnabled && FocusKey(c) == freeFocus);
        if (target is null)
        {
            // A group with a single newly selected list disappears. Stay on the heading.
            freeFocus = null;
            return;
        }
        void Restore()
        {
            if (!CurrentSubscription(request, owner)) return;
            freeFocus = null;
            if (SectionTitle.FocusState != FocusState.Unfocused) target.Focus(FocusState.Keyboard);
        }
        if (target.IsLoaded) Restore();
        else target.Loaded += (_, _) => Restore();
    }

    internal void RefreshSubscription(SyncStatus? previous, SyncStatus status)
    {
        // A manual check can change the permitted destination without changing the queue count.
        if (selected == "Subscription" && !overview && IsLoaded && !page.IsLocked && !page.ChoosingFree &&
            (previous?.Phase != status.Phase || previous?.WaitingChanges != status.WaitingChanges ||
                previous?.LastSynced != status.LastSynced || status is { Phase: SyncPhase.Idle, WaitingChanges: > 0 }))
            LoadSubscription();
    }

    private bool CurrentSubscription(int request, SessionState.SignedIn owner) =>
        detailRequest == request && IsLoaded && !overview && selected == "Subscription" &&
        signedIn && hostedSession && !page.IsLocked && ReferenceEquals(page.TaskSession, owner);

    private void LoadSubscription()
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
        // A session refresh clears CopyStatus until RefreshSubscription receives the new snapshot.
        if (page.CopyStatus?.Phase == SyncPhase.Syncing || (page.CopyStatus is null && freeFocus is not null)) return;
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
                    owner.Access == AccountAccess.ReadWrite && FreeChoice.CanReadLists(page.CopyStatus))
                {
                    lists = await core.FreeLists(owner);
                    if (!Current()) return;
                    if (lists.LimitedTo is null && FreeChoice.CanChooseNotes(page.CopyStatus))
                    {
                        notes = await core.FreeNotes(owner);
                        if (!Current()) return;
                        if (notes.Revision != lists.Revision) lists = null;
                    }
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
            if (account?.Plan == "premium")
            {
                freeFocus = null;
                return;
            }
            if (account is { Plan: "free", StoragePercent: uint used } && used <= 100)
            {
                var storage = page.Translate("Storage");
                Value(AccountDetails, storage, $"{used}%");
                var bar = new ProgressBar
                {
                    Value = used, Maximum = 100, Height = 8,
                    Style = (Style)Resources[used >= 80 ? "FreeStorageWarning" : "FreeStorageBar"],
                };
                AutomationProperties.SetName(bar, storage);
                AutomationProperties.SetAutomationId(bar, "FreeStorage");
                AccountDetails.Children.Add(bar);
            }
            var offered = lists is not null && ShowFreeLists(request, owner, lists);
            if (account?.Plan == "free" && !offered)
            {
                planWaitHint.Text = page.Translate("Collection and note choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again.");
                ShowPlanWait();
                AccountDetails.Children.Add(planWaitHint);
            }
            if (lists is { LimitedTo: null } && notes is not null && FreeChoice.CanChooseNotes(page.CopyStatus))
                ShowFreeNotes(request, owner, notes);
            if (lists is null || notes is null)
            {
                // Legacy and unknown plans both have no plan name. Neither implies a failed request.
                var expectedChoices = account?.Plan == "free" && owner.Access == AccountAccess.ReadWrite &&
                    FreeChoice.CanChooseNotes(page.CopyStatus);
                if (!choiceFailed && (account is null || expectedChoices)) Message(ChoiceFailed);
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
            RestoreSubscriptionFocus(request, owner);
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

    private bool ShowFreeLists(int request, SessionState.SignedIn owner, FreeLists lists)
    {
        var groups = lists.Lists.GroupBy(row => row.OwnedKind)
            .Where(group => group.Any(row => FreeChoice.CanChooseList(page.CopyStatus, lists.LimitedTo, row)))
            .OrderBy(group => group.Key is null).ToArray();
        if (groups.Length == 0) return false;
        if (lists.LimitedTo is not null)
        {
            AccountDetails.Children.Add(new TextBlock
            {
                Text = page.Translate("Only the collection with pending changes can be chosen. Other choices are paused until those changes sync."),
                TextWrapping = TextWrapping.Wrap,
            });
        }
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
                bool Allowed(SyncStatus? status) => FreeChoice.CanChooseList(status, lists.LimitedTo, row);
                var item = new MenuFlyoutItem { Text = names[index++] };
                if (row.Selected)
                {
                    current = item.Text;
                    if (lists.LimitedTo is null) menu.Items.Add(item);
                }
                else if (Allowed(page.CopyStatus))
                {
                    item.Click += (_, _) => SaveChoice(request, owner, id, Allowed,
                        () => core.ChooseFreeList(owner, lists.Revision, row.Id));
                    menu.Items.Add(item);
                }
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
        return true;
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
                // Use the opaque ID internally so a reorder cannot put focus on another note.
                Tag = "note:" + note.Id,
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
                    SaveChoice(request, owner, FocusKey(box), FreeChoice.CanChooseNotes,
                        () => core.ChooseFreeNotes(owner, notes.Revision, notes.NoteRevision, ids));
            }
            box.Checked += Toggle;
            box.Unchecked += Toggle;
            freeControls.Add(box);
            rows.Children.Add(box);
        }
        AccountDetails.Children.Add(new ScrollViewer { MaxHeight = 240, Content = rows });
    }

    private void SaveChoice(int request, SessionState.SignedIn owner, string focus,
        Func<SyncStatus?, bool> allowed, Func<Task<ListStatus>> write)
    {
        bool Current() => CurrentSubscription(request, owner) && owner.Access == AccountAccess.ReadWrite &&
            allowed(page.CopyStatus);
        if (!Current() || !page.BeginFreeChoice(this)) return;
        page.Try(async () =>
        {
            var confirmed = false;
            try
            {
                ClearSubscription(focus);
                // The core compares the reviewed revision again at the point of mutation.
                if (await core.SessionState() != owner || !Current()) return;
                if (await core.AccountDetails() is not { Plan: "free", StoragePercent: <= 100 } || !Current()) return;
                if (!allowed(await core.SyncStatus()) || !Current()) return;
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
                        LoadSubscription();
                    }
                    else ShowDetails();
                }
            }
        });
    }
}
