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
    private int latestSearch;
    private int latestOpen;
    private NoteLine? selected;
    private NoteDetails? previewed;
    private string? chosenBook;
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
    private protected override Task<ItemList[]> ReadCollections() => Core.Notebooks();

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

    internal void ShowAccess()
    {
        PromptText.Text = Page.CanManageLists ? "Select a note to edit, or create a new one." : "Select a note to preview.";
        CreateBar.Visibility = VisibleIf(Page.CanManageLists);
        ReadOnlyLabel.Visibility = VisibleIf(!Page.CanManageLists);
        EditButton.Visibility = VisibleIf(Page.CanManageLists && previewed?.CanWrite == true);
    }

    internal bool IsPending(NoteDetails note) => lines.Any(line => line.Id == note.NoteId && line.Waiting);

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

    private string? NewBook => Collections.FirstOrDefault(b => b.Id == chosenBook && b.CanWrite && b.IsShown)?.Id
        ?? DefaultCollection;

    private void ShowBooks()
    {
        var current = NewBook;
        var book = Collections.FirstOrDefault(b => b.Id == current);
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
        var matches = Collections.Where(b => b.CanWrite && b.Name.Contains(query, StringComparison.OrdinalIgnoreCase)).ToArray();
        var current = NewBook;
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
        if (menuOwner is null && NewBook is { } id) await CreateIn(id);
    }

    internal async Task CreateIn(string id)
    {
        var owner = Page.TaskSession;
        if (!Page.CanManageLists || Page.IsLocked || Messages.IsAsking || !await Page.LeaveNote()) return;
        // A flush can outlive the account, the notebook or its write permission.
        if (!IsLoaded || Page.IsEditing || Page.IsLocked || owner != Page.TaskSession || !Page.CanManageLists
            || Collections.FirstOrDefault(b => b.Id == id && b.CanWrite) is not { } book) return;
        chosenBook = id;
        if (!book.IsShown)
        {
            book.IsShown = true;
            Toggle(book);
            Page.ShowCollections(this);
        }
        else ShowBooks();
        ClearPreview();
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
        // A changed title or body might no longer match the search that opened the note.
        SearchBox.Text = "";
        if (Collections.FirstOrDefault(b => b.Id == target) is { IsShown: false } book)
        {
            book.IsShown = true;
            Toggle(book);
            Page.ShowCollections(this);
        }
        moved = (id, target, owner);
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

    internal override void ShowItems()
    {
        ShowBooks();
        InlineEditor?.RefreshNoteMoves();
        Page.Try(LoadItems);
    }

    private protected override async Task LoadItems()
    {
        var request = ++latestSearch;
        var books = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        if (selected is { } current && !books.ContainsKey(current.BookId)) ClearPreview();
        var query = SearchBox.Text;
        var notes = await Core.Notes(query, books.Keys.ToArray());
        if (request != latestSearch) return;
        NoteLine[] now = [.. notes.Select(n => NoteLine.For(n, books[n.NotebookId], books.Count > 1) with { Active = selected?.Id == n.Id })];
        Lines.KeepFocus(List, () => Lines.Update(lines, now));
        EmptyText.Text = now.Length > 0 ? "" : books.Count == 0 ? "No visible notes"
            : string.IsNullOrWhiteSpace(query) ? "No notes yet" : "No matching notes";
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
        var match = lines.FirstOrDefault(line => line.Id == selected.Id);
        if (match is null) ClearPreview();
        else if (match.Revision != selected.Revision || match.CanWrite != selected.CanWrite) await ReadNote(match, focus: false);
    }

    private void OnOpen(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is NoteLine line) Page.Try(() => Open(line.Id));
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
        var owner = Page.TaskSession;
        var details = await Core.NoteDetails(line.Id);
        if (!IsLoaded || !Page.CanReadNotes(owner)
            || request != latestOpen || Page.IsEditing || details.Revision != line.Revision
            || !lines.Any(current => current.Id == line.Id && current.Revision == line.Revision) || !Collections.Any(c => c.Id == details.Draft.NotebookId && c.IsShown)) return;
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
        if (focus && details.CanWrite)
        {
            chosenBook = line.BookId;
            ShowBooks();
        }
        NoteTitle.Text = line.Title;
        ArrangePanes();
        if (!sameBody) NoteBody.Show(Page, details.Draft.Text);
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
        var wide = ActualWidth >= 720;
        var editing = InlineHost.Content is not null;
        var browsing = selected is null && !editing;
        ListWidth.Width = wide ? new GridLength(320) : browsing ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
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
        ShowItems();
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
