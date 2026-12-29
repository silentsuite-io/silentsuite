// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

// A link belongs to the account, never to the Markdown or vCard being edited.
internal sealed record LinkSource(ScrollViewer Host, bool IsNote, string Id, string Revision, string Book, bool Paused = false);

public sealed partial class ItemEditor
{
    internal LinkSource? LinkRow => replaces is not null || sessionEnded ? null : form switch
    {
        NoteForm note => note.LinkedContacts,
        ContactForm contact when !HasUnsavedText => contact.LinkedNotes,
        _ => null,
    };
}

public sealed partial class MainPage
{
    private sealed record LinkTarget(string Id, string Revision, string Book, string Name, string Detail, bool Linked);

    private LinkSource? linkSource;
    private int linkRequest;
    private int linkOpenRequest;
    private LinkTarget[]? renderedLinks;
    private bool writingNoteLinks;
    private CancellationTokenSource? linkPrompt;
    private readonly List<Button> linkActions = [];

    private LinkSource? DisplayedSource()
    {
        if (!IsLoaded || IsDemo || IsLocked || session is not SessionState.SignedIn { Hosted: false }) return null;
        if (Current == Notes && Notes.VisibilityKnown)
        {
            var note = Notes.InlineEditor is { } editor ? editor.LinkRow : Notes.PreviewLinks;
            return note is not null && Notes.Collections.Any(c => c.Id == note.Book && c.IsShown) ? note : null;
        }
        if (Current == Contacts && Contacts.VisibilityKnown && Contacts.InlineEditor?.LinkRow is { } contact &&
            Contacts.Collections.Any(c => c.Id == contact.Book && c.IsShown)) return contact;
        return null;
    }

    private bool CurrentLink(LinkSource source, SessionState.SignedIn owner) =>
        !source.Paused && ReferenceEquals(session, owner) && source == linkSource && source == DisplayedSource();

    // A reconnect starts with Syncing even when the server is still unreachable.
    // Never queue a link inventory behind that retry on the shared account thread.
    private bool LinkConnected => CopyStatus is { Phase: SyncPhase.Idle } ||
        (!isOffline && CopyStatus is { Phase: SyncPhase.Syncing, LastSynced: not null });

    private bool LinkAccess => CanManageLists && !IsDemo && !IsLocked && !writingList && !SavingLabel &&
        (writingNoteLinks || !IsSaving) && waiting.Length == 0 &&
        CopyStatus is { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };

    internal bool CanPickContacts => !writingNoteLinks && LinkAccess && session is SessionState.SignedIn owner &&
        linkSource is { IsNote: true } source && CurrentLink(source, owner) && linkPrompt is null;

    private void ClearNoteLinks()
    {
        linkRequest++;
        linkOpenRequest++;
        renderedLinks = null;
        linkPrompt?.Cancel();
        linkActions.Clear();
        if (linkSource is { } source)
        {
            source.Host.Visibility = Visibility.Collapsed;
            source.Host.Content = null;
            source.Host.IsEnabled = true;
            linkSource = null;
        }
    }

    internal async void RefreshNoteLinks(bool force = false)
    {
        var next = DisplayedSource();
        if (linkSource is { } previous && next != previous)
        {
            // While editing the same note, keep the space and the scroll position.
            // A new revision is used only by the next click, never by an in-flight action.
            if (next is { IsNote: true } && previous.Host == next.Host && previous.Id == next.Id &&
                previous.Book == next.Book && renderedLinks is not null)
            {
                linkRequest++;
                linkOpenRequest++;
                linkPrompt?.Cancel();
                linkSource = next;
                // A refreshed preview can supersede an in-flight inventory. An
                // editor revision instead comes from the user's own autosave.
                if (Notes.InlineEditor is null && previous.Revision != next.Revision) force = true;
            }
            else if (next is { IsNote: true, Paused: false } && Notes.InlineEditor is not null &&
                previous == (next with { Host = previous.Host }) && renderedLinks is { } preview &&
                LinkConnected && session is SessionState.SignedIn account)
            {
                // Starting to type immediately after Edit must not race a second inventory.
                ClearNoteLinks();
                linkSource = next;
                renderedLinks = preview;
                ShowLinks(next, account, preview);
            }
            else ClearNoteLinks();
        }
        if (next is null) return;
        if (next == linkSource)
        {
            next.Host.IsEnabled = !next.Paused && LinkConnected;
            foreach (var button in linkActions)
            {
                // Keep keyboard focus through a background sync without permitting writes.
                if (!next.Paused && LinkAccess)
                {
                    button.IsEnabled = true;
                    button.AllowFocusWhenDisabled = false;
                }
                else
                {
                    button.AllowFocusWhenDisabled = !next.Paused && CopyStatus?.Phase == SyncPhase.Syncing &&
                        button.FocusState != FocusState.Unfocused;
                    button.IsEnabled = false;
                }
            }
            if (!LinkConnected && renderedLinks is null) ClearNoteLinks();
            if (!force) return;
        }
        if (next.Paused || CopyStatus is not { Phase: SyncPhase.Idle } || writingNoteLinks || linkPrompt is not null ||
            session is not SessionState.SignedIn owner) return;
        linkSource = next;
        var request = ++linkRequest;
        LinkTarget[]? rows = null;
        try
        {
            rows = await LinkTargets(next, owner);
            if (request != linkRequest || !CurrentLink(next, owner)) return;
            if (rows is not null && !await SavedEndpoints(next, owner)) rows = next.IsNote ? null : [];
        }
        catch (CoreException) { rows = null; }
        if (request != linkRequest || !CurrentLink(next, owner) || !LinkConnected) return;
        if (rows is null && CopyStatus?.Phase != SyncPhase.Idle) return;
        var linked = rows?.Where(r => r.Linked).ToArray();
        if (linked is not null && renderedLinks is not null && linked.SequenceEqual(renderedLinks)) return;
        renderedLinks = linked;
        ShowLinks(next, owner, linked);
    }

    private static NoteContactLink Pair(LinkSource source, LinkTarget target) => source.IsNote
        ? new NoteContactLink(source.Id, target.Id) : new NoteContactLink(target.Id, source.Id);

    // Check the revision that was actually shown. Never substitute newer data
    // under the user's pending choice.
    private async Task<bool> SavedEndpoints(LinkSource source, SessionState.SignedIn owner, LinkTarget? target = null)
    {
        if (!CurrentLink(source, owner)) return false;
        if (source.IsNote || target is not null)
        {
            var note = await core.NoteDetails(source.IsNote ? source.Id : target!.Id);
            if (note.Revision != (source.IsNote ? source.Revision : target!.Revision) ||
                note.Draft.NotebookId != (source.IsNote ? source.Book : target!.Book) ||
                !Notes.Collections.Any(c => c.IsShown && c.Id == note.Draft.NotebookId) || !CurrentLink(source, owner)) return false;
        }
        if (!source.IsNote)
        {
            // The open contact may no longer be in the search or Favorites results.
            if (!(await core.Contacts("")).Any(c => c.Id == source.Id && c.Revision == source.Revision &&
                c.BookId == source.Book && !c.Waiting) || !CurrentLink(source, owner)) return false;
        }
        else if (target is not null)
        {
            var contact = await core.ContactDetails(target.Id);
            if (contact.Revision != target.Revision || contact.Draft.BookId != target.Book ||
                !Contacts.Collections.Any(c => c.IsShown && c.Id == target.Book) || !CurrentLink(source, owner)) return false;
        }
        return await core.SessionState() == owner && CurrentLink(source, owner);
    }

    private async Task<LinkTarget[]?> LinkTargets(LinkSource source, SessionState.SignedIn owner)
    {
        if (!await SavedEndpoints(source, owner)) return source.IsNote ? null : [];
        if (CopyStatus is not { Phase: SyncPhase.Idle }) return null;
        var links = await core.NoteLinks(owner);
        if (!CurrentLink(source, owner)) return null;
        Section other = source.IsNote ? Contacts : Notes;
        await other.LoadCollections();
        if (!CurrentLink(source, owner) || !other.VisibilityKnown) return null;
        var books = other.Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        if (books.Count == 0) return [];
        if (source.IsNote)
        {
            var ids = links.Where(l => l.NoteId == source.Id).Select(l => l.ContactId).ToHashSet();
            var contacts = await core.Contacts("");
            return [.. contacts.Where(c => !c.Waiting && books.ContainsKey(c.BookId)).Select(c =>
            {
                var line = ContactLine.For(c);
                var name = string.IsNullOrWhiteSpace(c.Name) ? Translate("Unnamed contact") : line.Name;
                return new LinkTarget(c.Id, c.Revision, c.BookId, name,
                    string.Join(" · ", new[] { books[c.BookId].Name, line.Detail }.Where(s => s.Length > 0)),
                    ids.Contains(c.Id));
            })];
        }
        var linked = links.Where(l => l.ContactId == source.Id).Select(l => l.NoteId).ToHashSet();
        var notes = await core.Notes("", [.. books.Keys]);
        return [.. notes.Where(n => linked.Contains(n.Id) && !n.Waiting && books.ContainsKey(n.NotebookId))
            .OrderByDescending(n => n.EditedMs).Select(n =>
            {
                var line = NoteLine.For(n, books[n.NotebookId], true);
                var title = string.IsNullOrWhiteSpace(n.Title) ? Translate("Untitled") : line.Title;
                var edited = line.Edited.Length == 0 ? "" : Translate("Edited {date}").Replace("{date}", line.Edited);
                return new LinkTarget(n.Id, n.Revision, n.NotebookId, title,
                    string.Join(" · ", new[] { line.Book, edited }.Where(s => s.Length > 0)), true);
            })];
    }

    private void ShowLinks(LinkSource source, SessionState.SignedIn owner, LinkTarget[]? rows)
    {
        linkActions.Clear();
        var panel = new StackPanel { Spacing = 4, Margin = new Thickness(0, 6, 0, 0) };
        if (rows is null)
        {
            panel.Children.Add(new TextBlock { Text = Translate("Could not load links."), TextWrapping = TextWrapping.Wrap });
            var retry = LinkButton(Translate("Reload links"));
            retry.Click += (_, _) => RefreshNoteLinks(force: true);
            panel.Children.Add(retry);
        }
        else
        {
            if (rows.Length > 0)
                panel.Children.Add(new TextBlock { Text = Translate(source.IsNote ? "Linked contacts" : "Linked notes") });
            foreach (var target in rows)
            {
                var row = new Grid { ColumnSpacing = 4 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                var open = LinkButton(target.Name);
                open.Content = new TextBlock { Text = target.Name + " · " + target.Detail, TextTrimming = TextTrimming.CharacterEllipsis };
                AutomationProperties.SetHelpText(open, target.Detail);
                open.Click += (_, _) =>
                {
                    if (ReferenceEquals(source.Host.Content, panel) && linkSource is { } current) OpenLinkedItem(current, owner, target);
                };
                row.Children.Add(open);
                if (owner.Access == AccountAccess.ReadWrite)
                {
                    var remove = LinkButton(Translate("Remove link to {name}").Replace("{name}", target.Name));
                    remove.Content = new FontIcon { Glyph = "", FontSize = 12 };
                    remove.IsEnabled = LinkAccess;
                    linkActions.Add(remove);
                    remove.Click += (_, _) =>
                    {
                        if (ReferenceEquals(source.Host.Content, panel) && linkSource is { } current) ChangeLinks(current, owner, [target], false);
                    };
                    Grid.SetColumn(remove, 1);
                    row.Children.Add(remove);
                }
                panel.Children.Add(row);
            }
            if (source.IsNote && Notes.InlineEditor is null && owner.Access == AccountAccess.ReadWrite)
            {
                var add = LinkButton(Translate("Link contacts…"));
                AutomationProperties.SetAutomationId(add, "LinkContacts");
                add.IsEnabled = LinkAccess;
                linkActions.Add(add);
                add.Click += (_, _) => PickContacts();
                panel.Children.Add(add);
            }
        }
        source.Host.Content = panel;
        source.Host.Visibility = VisibleIf(panel.Children.Count > 0);
    }

    private static Button LinkButton(string label)
    {
        var button = new Button { Content = label, Style = (Style)Application.Current.Resources["QuietButton"] };
        AutomationProperties.SetName(button, label);
        ToolTipService.SetToolTip(button, label);
        return button;
    }

    internal async void PickContacts()
    {
        if (!CanPickContacts || Messages.IsAsking || linkSource is not { } source ||
            session is not SessionState.SignedIn owner) return;
        linkOpenRequest++;
        using var stop = new CancellationTokenSource();
        linkPrompt = stop;
        LinkTarget[] chosen = [];
        try
        {
            var rows = await LinkTargets(source, owner);
            if (stop.IsCancellationRequested || !CurrentLink(source, owner)) return;
            if (rows is null || !await SavedEndpoints(source, owner) || !LinkAccess)
            {
                if (CurrentLink(source, owner)) Tell(Translate("Sync and reload links before making changes."));
                return;
            }
            chosen = await ChooseContacts(rows.Where(r => !r.Linked).ToArray(), stop.Token);
        }
        catch (CoreException)
        {
            if (LinkConnected && CurrentLink(source, owner)) Tell(Translate("Could not load links."));
        }
        finally
        {
            linkPrompt = null;
            if (stop.IsCancellationRequested) RefreshNoteLinks();
        }
        if (chosen.Length != 0 && !stop.IsCancellationRequested) ChangeLinks(source, owner, chosen, true);
        else if (!stop.IsCancellationRequested) RefreshNoteLinks(force: true);
    }

    private async Task<LinkTarget[]> ChooseContacts(LinkTarget[] choices, CancellationToken stop)
    {
        var search = new TextBox { PlaceholderText = Translate("Search contacts"), IsSpellCheckEnabled = false,
            IsTextPredictionEnabled = false };
        AutomationProperties.SetName(search, search.PlaceholderText);
        AutomationProperties.SetAutomationId(search, "LinkSearch");
        var list = new StackPanel { Spacing = 4 };
        var body = new StackPanel { Spacing = 12 };
        body.Children.Add(new TextBlock { Text = Translate("These links are private to your account."), TextWrapping = TextWrapping.Wrap });
        body.Children.Add(search);
        body.Children.Add(new ScrollViewer { MaxHeight = 240, Content = list });
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, RequestedTheme = ActualTheme, Title = Translate("Link contacts"),
            Content = body, Style = (Style)Application.Current.Resources["Question"],
            CloseButtonText = Translate("Cancel"), PrimaryButtonText = Translate("Link contacts"),
            DefaultButton = ContentDialogButton.None, IsPrimaryButtonEnabled = false,
        };
        var selected = new HashSet<string>();
        void Count()
        {
            dialog.IsPrimaryButtonEnabled = selected.Count != 0;
            dialog.PrimaryButtonText = selected.Count switch
            {
                0 => Translate("Link contacts"),
                1 => Translate("Link 1 contact"),
                _ => Translate("Link {count} contacts").Replace("{count}", selected.Count.ToString()),
            };
        }
        void Filter()
        {
            list.Children.Clear();
            var query = search.Text.Trim();
            foreach (var target in choices)
            {
                var label = $"{target.Name} · {target.Detail}";
                if (!label.Contains(query, StringComparison.CurrentCultureIgnoreCase)) continue;
                var box = new CheckBox { Content = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap },
                    IsChecked = selected.Contains(target.Id), HorizontalAlignment = HorizontalAlignment.Stretch };
                AutomationProperties.SetName(box, label);
                box.Click += (_, _) =>
                {
                    if (box.IsChecked == true) selected.Add(target.Id);
                    else selected.Remove(target.Id);
                    Count();
                };
                list.Children.Add(box);
            }
            if (list.Children.Count == 0)
                list.Children.Add(new TextBlock { Text = Translate(query.Length == 0
                    ? "No contacts available to link." : "No matching contacts."), TextWrapping = TextWrapping.Wrap });
        }
        search.TextChanged += (_, _) => Filter();
        dialog.Opened += (_, _) => search.Focus(FocusState.Keyboard);
        Filter();
        if (!await Messages.ShowDialog(dialog, stop)) return [];
        return [.. choices.Where(c => selected.Contains(c.Id))];
    }

    private async void ChangeLinks(LinkSource source, SessionState.SignedIn owner, LinkTarget[] chosen, bool active)
    {
        if (writingNoteLinks || Messages.IsAsking || !CurrentLink(source, owner)) return;
        if (!LinkAccess)
        {
            Tell(Translate("Sync and reload links before making changes."));
            return;
        }
        // Block conflicting actions through the final server answer. An
        // uncertain pair is never sent a second time, even in a multi-select.
        linkOpenRequest++;
        writingNoteLinks = true;
        Workspace.IsEnabled = false;
        var completed = 0;
        var uncertain = false;
        try
        {
            foreach (var target in chosen)
            {
                if (!CurrentLink(source, owner) || !LinkAccess) break;
                var pair = Pair(source, target);
                var latest = await core.NoteLinks(owner);
                if (latest.Any(link => link.NoteId == pair.NoteId && link.ContactId == pair.ContactId) == active || !await SavedEndpoints(source, owner, target) ||
                    (await core.WaitingChanges()).Length != 0 || await core.SyncStatus() is not
                        { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) } ||
                    await core.SessionState() != owner || !CurrentLink(source, owner) || !LinkAccess) break;
                uncertain = true;
                var result = await core.SetNoteLink(owner, pair, active);
                uncertain = result == ListStatus.Unconfirmed;
                if (result != ListStatus.Done) break;
                completed++;
            }
        }
        catch (CoreException)
        {
            // Read back below. The attempted write may have reached the server.
        }
        finally
        {
            writingNoteLinks = false;
            Workspace.IsEnabled = true;
            if (IsLoaded && !IsLocked && ReferenceEquals(session, owner) && completed != chosen.Length)
                Tell(Translate(uncertain ? "Link change unconfirmed. Reload links and check before trying again."
                    : active ? "Some contacts could not be linked. Reload links and check your selection."
                    : "Could not remove the link. Reload links and check before trying again."));
            RefreshNoteLinks(force: true);
            ResumeReminder(owner);
        }
    }

    // A cached read can finish before the newly selected section joins the visual tree.
    // Open only during the visit that followed this link, even if the user switches back.
    private void WhenSectionLoaded(Section section, SessionState owner, Func<Task> open)
    {
        if (Current != section) return;
        var visit = notesVisit;
        var ticket = linkOpenRequest;
        void Open()
        {
            if (ticket == linkOpenRequest && visit == notesVisit && Current == section && ReferenceEquals(session, owner) &&
                IsLoaded && !IsLocked && !IsEditing && !IsSaving) Try(open);
        }
        void Ready(object sender, RoutedEventArgs args)
        {
            section.Loaded -= Ready;
            Open();
        }
        if (section.IsLoaded) Open();
        else section.Loaded += Ready;
    }

    private async void OpenLinkedItem(LinkSource source, SessionState.SignedIn owner, LinkTarget target)
    {
        if (!LinkConnected || IsSaving || writingList || SavingLabel || Messages.IsAsking || !CurrentLink(source, owner)) return;
        var request = ++linkOpenRequest;
        try
        {
            var links = await core.NoteLinks(owner);
            var pair = Pair(source, target);
            if (links.Any(link => link.NoteId == pair.NoteId && link.ContactId == pair.ContactId) &&
                await SavedEndpoints(source, owner, target) &&
                request == linkOpenRequest && CurrentLink(source, owner) && !IsSaving && !writingList && !SavingLabel && !Messages.IsAsking)
            {
                if (!await LeaveNote() || !ReferenceEquals(session, owner) || IsLocked || IsEditing || IsSaving) return;
                Side.Choose(source.IsNote ? Place.Contacts : Place.Notes);
                if (source.IsNote) WhenSectionLoaded(Contacts, owner, () => Contacts.OpenLinked(target.Id, owner, target.Revision));
                else WhenSectionLoaded(Notes, owner, () => Notes.OpenLinked(target.Id, target.Revision, owner));
                return;
            }
        }
        catch (CoreException)
        {
            // No fallback to a name search or to a different revision.
        }
        if (request == linkOpenRequest && LinkConnected && CurrentLink(source, owner) &&
            !IsSaving && !writingList && !SavingLabel && !Messages.IsAsking)
        {
            Tell(Translate(source.IsNote ? "This linked contact is unavailable." : "This linked note is unavailable."));
            RefreshNoteLinks(force: true);
        }
    }
}
