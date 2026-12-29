// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class NoteSection : Section
{
    private readonly ObservableCollection<NoteLine> lines = [];
    // A 768 px window with a collapsed sidebar leaves 320 for the list, 16 for the gap and 344 for the editor.
    private const double Wide = 320 + 16 + 344;
    private int latestSearch;
    private Task latestLoad = Task.CompletedTask;
    private int latestOpen;
    private NoteLine? selected;
    private NoteDetails? previewed;
    // Unlike visibility, narrowing belongs to this visit and is never stored on the device.
    private readonly HashSet<string> filter = [];
    internal IReadOnlySet<string> Filter => filter;
    private SessionState? menuOwner;
    private string? requestedBook;
    private (string Id, string Target, SessionState Owner)? moved;

    internal NoteSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        List.ItemsSource = lines;
        Loaded += (_, _) =>
        {
            if (previewed is { } note) NoteBody.Show(Page, note.Draft.Text);
        };
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Notes;
    private protected override CoreChange ItemsChange => CoreChange.Notes;
    private protected override async Task<Collection[]> ReadCollections() => Lists(await Core.Notebooks());

    internal void ShowSetup(string? message, bool retry, bool ready)
    {
        SetupMessage.Text = message ?? "";
        SetupPanel.Visibility = VisibleIf(message is not null);
        EmptyText.Visibility = VisibleIf(message is null);
        RetryNotebook.Content = Page.Translate("Retry");
        RetryNotebook.Visibility = VisibleIf(retry);
        RetryNotebook.IsEnabled = ready;
    }

    internal void AnnounceSetupFailure() =>
        FrameworkElementAutomationPeer.FromElement(RetryNotebook)?.RaiseNotificationEvent(
            AutomationNotificationKind.Other, AutomationNotificationProcessing.MostRecent, SetupMessage.Text, "NotebookSetup");

    private void OnRetryNotebook(object sender, RoutedEventArgs args) => Page.CheckFirstNotebook(retry: true);

    internal void ShowManageNotebooks(bool collapsed) => ManageNotebooks.Visibility = VisibleIf(collapsed);

    private void OnManageNotebooks(object sender, RoutedEventArgs args) => Page.RevealNotebooks();

    internal void ShowAccess()
    {
        PromptText.Text = Page.CanManageLists ? "Select a note to edit, or create a new one." : "Select a note to preview.";
        CreateBar.Visibility = VisibleIf(Page.CanManageLists);
        ReadOnlyLabel.Visibility = VisibleIf(!Page.CanManageLists);
        EditButton.Visibility = VisibleIf(Page.CanManageLists && previewed?.CanWrite == true);
    }

    internal bool IsPending(NoteDetails note) => lines.FirstOrDefault(line => line.Id == note.NoteId)?.Waiting
        ?? (selected is { Waiting: true } current && current.Id == note.NoteId);

    internal ItemEditor? InlineEditor => InlineHost.Content as ItemEditor;

    internal void Host(ItemEditor? editor)
    {
        InlineHost.Content = editor;
        ArrangePanes();
    }

    private void Highlight(string? id)
    {
        for (var i = 0; i < lines.Count; i++)
        {
            var active = lines[i].Id == id;
            if (lines[i].Active != active) lines[i] = lines[i] with { Active = active };
        }
    }

    internal void ResetFilter()
    {
        moved = null;
        if (filter.Count == 0 && SearchBox.Text.Length == 0) return;
        filter.Clear();
        SearchBox.Text = "";
        ShowItems(announce: false);
    }

    private async void OnClearFilter(object sender, RoutedEventArgs args)
    {
        await ChangeFilter(null);
        if (IsLoaded && filter.Count == 0) SearchBox.Focus(FocusState.Keyboard);
    }

    internal async Task ChangeFilter(Collection? requested, bool additive = false, bool visibility = false)
    {
        if (requested is null && filter.Count == 0) return;
        var owner = Page.TaskSession;
        if (!IsLoaded || !Page.CanReadNotes(owner) || Messages.IsAsking
            || (requested is not null && !Collections.Any(b => b.Id == requested.Id)) || !await Page.LeaveNote()) return;
        // A flush may have refreshed the collection instances, or left this account.
        if (!IsLoaded || !Page.CanReadNotes(owner) || Page.IsEditing) return;
        moved = null;
        latestOpen++;
        if (requested is null) filter.Clear();
        else
        {
            if (Collections.FirstOrDefault(b => b.Id == requested.Id) is not { } book) return;
            if (visibility)
            {
                // The sidebar retains the old row until an open notebook name form closes.
                requested.IsShown = book.IsShown = !book.IsShown;
                Toggle(book);
                return;
            }
            var remove = filter.Contains(book.Id) && (additive || filter.Count == 1);
            if (!additive) filter.Clear();
            if (remove) filter.Remove(book.Id);
            else filter.Add(book.Id);
            // Choosing a different notebook in a single pane returns to the results.
            // A resize or a background refresh alone must never dismiss the reader.
            if (ActualWidth < Wide && selected is { } open && filter.Count != 0 && !filter.Contains(open.BookId))
                ClearPreview();
            if (!book.IsShown)
            {
                requested.IsShown = book.IsShown = true;
                Toggle(book);
                return;
            }
        }
        ShowItems();
    }

    private void ShowFilter(bool announce)
    {
        var books = Collections.Where(b => b.IsShown && filter.Contains(b.Id)).ToArray();
        filter.IntersectWith(books.Select(b => b.Id));
        Page.MarkNotebooks();
        FilterBar.Visibility = VisibleIf(books.Length != 0);
        FilterDots.Children.Clear();
        foreach (var book in books.Take(3))
            FilterDots.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 8, Height = 8, Fill = book.Brush });
        FilterLabel.Text = books.Length switch
        {
            0 => "",
            1 => books[0].Name,
            _ => $"{books[0].Name} and {books.Length - 1} more",
        };
        var names = string.Join(", ", books.Select(b => b.Name));
        if (announce && IsLoaded && names != AutomationProperties.GetName(FilterLabel))
            FrameworkElementAutomationPeer.FromElement(List)?.RaiseNotificationEvent(
                AutomationNotificationKind.Other, AutomationNotificationProcessing.MostRecent,
                names.Length == 0 ? "Showing notes from all notebooks" : $"Showing notes in {FilterLabel.Text}", "NotebookFilter");
        AutomationProperties.SetName(FilterLabel, names);
        ToolTipService.SetToolTip(FilterLabel, names);
    }

    private Collection? NewBook
    {
        get
        {
            var preferred = Preferred;
            return Collections.Where(b => b.IsShown && b.CanWrite)
                .OrderByDescending(b => filter.Contains(b.Id))
                .ThenByDescending(b => b.Id == preferred)
                .ThenByDescending(b => b.Id == selected?.BookId)
                .ThenBy(b => b.Name, StringComparer.CurrentCultureIgnoreCase)
                .FirstOrDefault();
        }
    }

    internal void ShowBooks()
    {
        var book = NewBook;
        NewButton.IsEnabled = book is not null;
        if (book is not null) AutomationProperties.SetName(ChooseBook, $"Choose the notebook for a new note: {book.Name}");
        ChooseBook.Visibility = VisibleIf(book is not null);
        BookDot.Fill = book?.Brush;
        BookName.Text = book?.Name ?? "";
    }

    private void OnBooksOpened(object sender, object args)
    {
        menuOwner = Page.TaskSession;
        if (InlineEditor is { } editor) editor.ChoosingNotebook = true;
        BookSearch.Text = "";
        FilterBooks();
        BookSearch.Focus(FocusState.Keyboard);
    }

    private void OnFilterBooks(object sender, TextChangedEventArgs args) => FilterBooks();

    private void FilterBooks()
    {
        var query = BookSearch.Text.Trim();
        var matches = Collections.Where(b => b.IsShown && b.CanWrite && b.Name.Contains(query, StringComparison.OrdinalIgnoreCase)).ToArray();
        var current = NewBook?.Id;
        BookChoices.ItemsSource = matches.Select(b => new NotebookChoice(b, b.Id == current)).ToArray();
        NoBooks.Visibility = VisibleIf(matches.Length == 0);
    }

    private void OnChooserKey(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key != VirtualKey.Escape) return;
        args.Handled = true;
        BookMenu.Hide();
    }

    private void OnBookKey(object sender, KeyRoutedEventArgs args)
    {
        if (BookChoices.Items.Count == 0) return;
        if (args.Key == VirtualKey.Enter)
        {
            args.Handled = true;
            Choose(((NotebookChoice)BookChoices.Items[0]).Book);
        }
        else if (args.Key == VirtualKey.Down && BookChoices.ContainerFromIndex(0) is ListViewItem first)
            args.Handled = first.Focus(FocusState.Keyboard);
    }

    private void OnChooseBook(object sender, ItemClickEventArgs args) => Choose(((NotebookChoice)args.ClickedItem).Book);

    private void Choose(Collection book)
    {
        requestedBook = book.Id;
        BookMenu.Hide();
    }

    private async void OnBooksClosed(object sender, object args)
    {
        var id = requestedBook;
        requestedBook = null;
        var owner = menuOwner;
        menuOwner = null;
        if (InlineEditor is { } editor) editor.ChoosingNotebook = false;
        if (owner != Page.TaskSession || !IsLoaded) return;
        if (id is not null) await CreateIn(id);
        else ChooseBook.Focus(FocusState.Keyboard);
    }

    private async void OnNew(object sender, RoutedEventArgs e)
    {
        if (menuOwner is null && NewBook is { } book) await CreateIn(book.Id);
    }

    internal async Task CreateIn(string id)
    {
        var owner = Page.TaskSession;
        if (!Page.CanManageLists || Page.IsLocked || Messages.IsAsking || !await Page.LeaveNote()) return;
        // A flush can outlive the account, the notebook or its write permission.
        if (!IsLoaded || Page.IsEditing || Page.IsLocked || owner != Page.TaskSession || !Page.CanManageLists
            || Collections.FirstOrDefault(b => b.Id == id && b.CanWrite) is not { } book) return;
        ClearPreview();
        SearchBox.Text = "";
        RevealBook(book);
        Page.Edit(new NoteForm(Core, Collections, null, new NoteDraft(id, "", "")));
    }

    private void OnEdit(object sender, RoutedEventArgs e)
    {
        if (!Page.CanManageLists || Page.IsEditing || previewed is not { CanWrite: true } note) return;
        // Edit the exact revision the user saw, even when a refresh is in flight.
        latestOpen++;
        Page.Edit(new NoteForm(Core, Collections, note, note.Draft));
    }

    internal void AfterMove(string id, string target, SessionState owner)
    {
        ClearPreview();
        if (!ReferenceEquals(owner, Page.TaskSession) || Page.IsLocked || !IsLoaded) return;
        SearchBox.Text = "";
        if (Collections.FirstOrDefault(b => b.Id == target) is { } book) RevealBook(book);
        moved = (id, target, owner);
    }

    // A sidebar plus, a new draft's own picker and a move can all target a book outside the results.
    internal void RevealBook(Collection book)
    {
        // The first autosave can arrive after the user has started a different search.
        if (filter.Count != 0) filter.Add(book.Id);
        if (!book.IsShown)
        {
            book.IsShown = true;
            Toggle(book);
        }
        else ShowItems();
    }

    internal override void OnEditorClosed()
    {
        ShowItems();
        if (selected is not null) ClosePreview.Focus(FocusState.Programmatic);
        else if (!NewButton.Focus(FocusState.Programmatic)) SearchBox.Focus(FocusState.Programmatic);
    }

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (!Page.CanManageLists || change.Content is not WaitingContent.ForNote kept) return null;
        if (kept.Draft is not { } draft) return null;
        NoteDetails? details = null;
        try
        {
            if (kept.NoteId is { } id) details = await Core.NoteDetails(id);
        }
        catch (CoreException.NotFound)
        {
            // Recover a deleted note as a new one.
        }
        if (!Page.CanManageLists) return null;
        // No revision of a newer note may be used for a kept edit.
        return new NoteForm(Core, Collections, details, draft, conflict: true);
    }

    internal override void ShowItems() => ShowItems(announce: true);

    private void ShowItems(bool announce)
    {
        ShowFilter(announce);
        ShowBooks();
        InlineEditor?.RefreshNoteMoves();
        Page.Try(LoadItems);
    }

    private protected override Task LoadItems() => latestLoad = ReadNotes();

    private async Task ReadNotes()
    {
        var request = ++latestSearch;
        // A resize can hide the list. Keep the reader current until its notebook is hidden or gone.
        var books = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        if (selected is { } current && !books.ContainsKey(current.BookId)) ClearPreview();
        var query = SearchBox.Text;
        var ids = books.Keys.Where(id => filter.Count == 0 || filter.Contains(id) || id == selected?.BookId).ToArray();
        var notes = await Core.Notes(query, ids);
        if (request != latestSearch) return;
        var showBook = (filter.Count == 0 ? books.Count : filter.Count) > 1;
        var visible = notes.Select(n => NoteLine.For(n, books[n.NotebookId], showBook)
            with { Active = selected?.Id == n.Id }).ToArray();
        var now = filter.Count == 0 ? visible : visible.Where(line => filter.Contains(line.BookId)).ToArray();
        Lines.KeepFocus(List, () => Lines.Update(lines, now));
        EmptyText.Text = now.Length > 0 ? "" : books.Count == 0 ? "No visible notes"
            : !string.IsNullOrWhiteSpace(query) ? "No matching notes"
            : filter.Count == 1 ? $"No notes in {books[filter.First()].Name}"
            : filter.Count > 1 ? "No notes in the selected notebooks" : "No notes yet";
        if (moved is { } next && !Page.IsEditing)
        {
            moved = null;
            if (IsLoaded && !Page.IsLocked && ReferenceEquals(next.Owner, Page.TaskSession)
                && lines.FirstOrDefault(line => line.Id == next.Id && line.BookId == next.Target) is { } movedLine)
            {
                List.ScrollIntoView(movedLine);
                await ReadNote(movedLine, focus: true);
            }
            return;
        }
        if (selected is null) return;
        var match = visible.FirstOrDefault(line => line.Id == selected.Id);
        if (match is null) ClearPreview();
        else if (InlineEditor is { } editor)
        {
            // Sync can confirm the note while editing. Keep the revision the user opened.
            if (selected.Waiting != match.Waiting)
            {
                selected = selected with { Waiting = match.Waiting };
                editor.RefreshNoteMoves();
            }
        }
        else if (match.Revision != selected.Revision || match.CanWrite != selected.CanWrite
            || match.Book != selected.Book || match.Color != selected.Color) await ReadNote(match, focus: false);
        else selected = match;
        Page.RefreshNoteLinks();
    }

    private void OnOpen(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is NoteLine line) Page.Try(() => Open(line.Id));
    }

    internal LinkSource? PreviewLinks => previewed is { } note && !IsPending(note)
        ? new(LinkRows, true, note.NoteId, note.Revision, note.Draft.NotebookId) : null;

    internal async Task OpenLinked(string id, string revision, SessionState owner)
    {
        ClearPreview();
        ResetFilter();
        var request = ++latestOpen;
        bool Current() => request == latestOpen && !Page.IsEditing && !Page.IsLocked &&
            ReferenceEquals(Page.TaskSession, owner);
        await LoadCollections();
        if (!Current()) return;
        var load = LoadItems();
        while (true)
        {
            await load;
            if (!Current() || !IsLoaded || SearchBox.Text.Length != 0 || filter.Count != 0) return;
            if (load == latestLoad) break;
            load = latestLoad;
        }
        if (VisibilityKnown && lines.FirstOrDefault(line => line.Id == id && line.Revision == revision && !line.Waiting) is { } target)
            await ReadNote(target, focus: true);
        else Page.Tell(Page.Translate("This linked note is unavailable."));
    }

    internal override async Task Open(string id)
    {
        if (!await Page.LeaveNote()) return;
        moved = null;
        if (lines.FirstOrDefault(line => line.Id == id) is { } line) await ReadNote(line, focus: true);
    }

    private async Task ReadNote(NoteLine line, bool focus)
    {
        var request = ++latestOpen;
        var search = latestSearch;
        var owner = Page.TaskSession;
        var details = await Core.NoteDetails(line.Id);
        if (!IsLoaded || !Page.CanReadNotes(owner)
            || request != latestOpen || Page.IsEditing || details.Revision != line.Revision
            || (focus ? !lines.Any(current => current.Id == line.Id && current.Revision == line.Revision)
                : search != latestSearch || selected?.Id != line.Id)
            || !Collections.Any(c => c.Id == details.Draft.NotebookId && c.IsShown)) return;
        // An access refresh can change CanWrite without changing the note.
        // Leave the reader on its current page and keep any text selection.
        var sameBody = !focus && previewed is { } prior && prior.NoteId == details.NoteId
            && prior.Draft.Text == details.Draft.Text;
        Highlight(line.Id);
        selected = line;
        previewed = details;
        ShowAccess();
        PreviewDot.Fill = line.Color;
        PreviewBook.Text = line.Book;
        ShowBooks();
        NoteTitle.Text = line.Title;
        ArrangePanes();
        if (!sameBody) NoteBody.Show(Page, details.Draft.Text);
        Page.RefreshNoteLinks();
        if (focus)
        {
            Reader.ChangeView(null, 0, null, true);
            if (IsLoaded) ClosePreview.Focus(FocusState.Programmatic);
        }
    }

    internal void ClearPreview()
    {
        latestOpen++;
        selected = null;
        Highlight(null);
        previewed = null;
        Page.RefreshNoteLinks();
        ShowBooks();
        ShowAccess();
        PreviewBook.Text = NoteTitle.Text = "";
        NoteBody.ClearPreview();
        ArrangePanes();
    }

    private void OnClose(object sender, RoutedEventArgs e)
    {
        if (menuOwner is not null)
        {
            BookMenu.Hide();
            return;
        }
        var id = selected?.Id;
        ClearPreview();
        if (!Lines.Focus(List, id)) SearchBox.Focus(FocusState.Programmatic);
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => ArrangePanes();

    private void ArrangePanes()
    {
        var wide = ActualWidth >= Wide;
        var editing = InlineHost.Content is not null;
        var browsing = selected is null && !editing;
        ListWidth.Width = wide ? new GridLength(320) : browsing ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
        Grid.SetColumnSpan(Browser, wide ? 1 : 2);
        Browser.Visibility = VisibleIf(wide || browsing);
        Browser.BorderThickness = new Thickness(0, 0, wide ? 1 : 0, 0);
        Browser.Padding = new Thickness(0, 0, wide ? 16 : 0, 0);
        Preview.Margin = new Thickness(wide ? 16 : 0, 0, 0, 0);
        InlineHost.Margin = Preview.Margin;
        InlineHost.Visibility = VisibleIf(editing);
        Preview.Visibility = VisibleIf(!editing && selected is not null);
        Prompt.Visibility = VisibleIf(wide && browsing);
    }

    private void OnSearch(object sender, TextChangedEventArgs e)
    {
        if (SearchBox.Text.Length != 0) moved = null;
        Page.Try(LoadItems);
    }

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (Page.IsEditing) return;
        if (Browser.Visibility == Visibility.Collapsed) ClearPreview();
        SearchBox.Focus(FocusState.Keyboard);
    }
}

internal sealed partial record NotebookChoice(Collection Book, bool Current)
{
    public override string ToString() => Book.Name;
}

internal sealed partial record NoteLine(string Id, string Revision, string Title, string Excerpt, string Edited,
    string BookId, string Book, SolidColorBrush Color, bool ShowBook, bool CanWrite, bool Waiting) : ILine
{
    public bool Active { get; init; }

    public static NoteLine For(NoteEntry note, Collection book, bool showBook)
    {
        var edited = "";
        // Imported timestamps can exceed the range of DateTimeOffset.
        if (note.EditedMs >= DateTimeOffset.MinValue.ToUnixTimeMilliseconds()
            && note.EditedMs <= DateTimeOffset.MaxValue.ToUnixTimeMilliseconds())
        {
            var instant = DateTimeOffset.FromUnixTimeMilliseconds(note.EditedMs);
            var local = TimeZoneInfo.TryFindSystemTimeZoneById(Dates.Zone, out var zone)
                ? TimeZoneInfo.ConvertTime(instant, zone).DateTime : instant.LocalDateTime;
            var day = DateOnly.FromDateTime(local);
            edited = day == Dates.Today ? Dates.Time(local)
                : Dates.Date(day, local.Year == Dates.Today.Year ? "MMM d" : "MMM d, yyyy");
        }
        var title = string.IsNullOrWhiteSpace(note.Title) ? "Untitled" : note.Title;
        var excerpt = string.Join(" ", note.Excerpt.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return new(note.Id, note.Revision, title, excerpt.Length == 0 ? "Empty note" : excerpt, edited, book.Id, book.Name, book.Brush, showBook, note.CanWrite, note.Waiting);
    }

    public override string ToString() => $"{Title}, {Book}, {Edited}, {Excerpt}";
}
