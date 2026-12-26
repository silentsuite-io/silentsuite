// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class NoteSection : Section
{
    private readonly ObservableCollection<NoteLine> lines = [];
    private int latestSearch;
    private int latestOpen;
    private NoteLine? selected;
    private NoteDetails? previewed;

    internal NoteSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        List.ItemsSource = lines;
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Notes;
    private protected override CoreChange ItemsChange => CoreChange.Notes;
    private protected override Task<ItemList[]> ReadCollections() => Core.Notebooks();

    internal void ShowAccess()
    {
        NewButton.Visibility = VisibleIf(Page.CanEditNotes);
        ReadOnlyLabel.Visibility = VisibleIf(!Page.CanEditNotes);
        EditButton.Visibility = VisibleIf(Page.CanEditNotes && previewed?.CanWrite == true);
    }

    private void OnNew(object sender, RoutedEventArgs e)
    {
        if (!Page.CanEditNotes || Page.IsEditing || DefaultCollection is not { } book) return;
        ClearPreview();
        Page.Edit(new NoteForm(Core, Collections, null, new NoteDraft(book, "", "")));
    }

    private void OnEdit(object sender, RoutedEventArgs e)
    {
        if (!Page.CanEditNotes || Page.IsEditing || previewed is not { CanWrite: true } note) return;
        // Edit the exact revision the user saw, even when a refresh is in flight.
        latestOpen++;
        Page.Edit(new NoteForm(Core, Collections, note, note.Draft));
    }

    internal override void OnEditorClosed()
    {
        ShowItems();
        if (selected is not null) ClosePreview.Focus(FocusState.Programmatic);
        else if (!NewButton.Focus(FocusState.Programmatic)) SearchBox.Focus(FocusState.Programmatic);
    }

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (!Page.CanEditNotes || change.Content is not WaitingContent.ForNote kept) return null;
        NoteDetails? details = null;
        try
        {
            if (kept.NoteId is { } id) details = await Core.NoteDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // Recover a deleted note as a new one.
        }
        if (!Page.CanEditNotes) return null;
        if (kept.Draft is not null && details is not null)
        {
            details = MustMove(details.Draft.NotebookId, details.CanWrite)
                ? null : details with { Revision = kept.Revision ?? "" };
        }
        return new NoteForm(Core, Collections, details, kept.Draft ?? details!.Draft);
    }

    internal override void ShowItems() => Page.Try(LoadItems);

    private protected override async Task LoadItems()
    {
        var request = ++latestSearch;
        var books = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        if (selected is { } current && !books.ContainsKey(current.BookId)) ClearPreview();
        var query = SearchBox.Text;
        var notes = await Core.Notes(query, books.Keys.ToArray());
        if (request != latestSearch) return;
        NoteLine[] now = [.. notes.Select(n => NoteLine.For(n, books[n.NotebookId], books.Count > 1))];
        Lines.KeepFocus(List, () => Lines.Update(lines, now));
        EmptyText.Text = now.Length > 0 ? "" : books.Count == 0 ? "No visible notes"
            : string.IsNullOrWhiteSpace(query) ? "No notes yet" : "No matching notes";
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
        if (lines.FirstOrDefault(line => line.Id == id) is { } line) await ReadNote(line, focus: true);
    }

    private async Task ReadNote(NoteLine line, bool focus)
    {
        var request = ++latestOpen;
        var details = await Core.NoteDetails(line.Id);
        if (request != latestOpen || Page.IsEditing || details.Revision != line.Revision
            || !lines.Contains(line) || !Collections.Any(c => c.Id == details.Draft.NotebookId && c.IsShown)) return;
        selected = line;
        previewed = details;
        ShowAccess();
        NoteTitle.Text = line.Title;
        // Treat all Markdown as text. Opening a note must never fetch linked content.
        NoteBody.Text = details.Draft.Text;
        ArrangePanes();
        if (focus)
        {
            Reader.ChangeView(null, 0, null, true);
            if (IsLoaded) ClosePreview.Focus(FocusState.Programmatic);
        }
    }

    private void ClearPreview()
    {
        latestOpen++;
        selected = null;
        previewed = null;
        ShowAccess();
        NoteTitle.Text = NoteBody.Text = "";
        ArrangePanes();
    }

    private void OnClose(object sender, RoutedEventArgs e)
    {
        var id = selected?.Id;
        ClearPreview();
        if (!Lines.Focus(List, id)) SearchBox.Focus(FocusState.Programmatic);
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => ArrangePanes();

    private void ArrangePanes()
    {
        var wide = ActualWidth >= 720;
        ListWidth.Width = wide ? new GridLength(320) : selected is null ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
        Browser.Visibility = VisibleIf(wide || selected is null);
        Browser.BorderThickness = new Thickness(0, 0, wide ? 1 : 0, 0);
        Browser.Padding = new Thickness(0, 0, wide ? 16 : 0, 0);
        Preview.Margin = new Thickness(wide ? 16 : 0, 0, 0, 0);
        Preview.Visibility = VisibleIf(selected is not null);
        Prompt.Visibility = VisibleIf(wide && selected is null);
    }

    private void OnSearch(object sender, TextChangedEventArgs e) => ShowItems();

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (Page.IsEditing) return;
        if (Browser.Visibility == Visibility.Collapsed) ClearPreview();
        SearchBox.Focus(FocusState.Keyboard);
    }
}

internal sealed partial record NoteLine(string Id, string Revision, string Title, string Excerpt, string Edited,
    string BookId, string Book, SolidColorBrush Color, bool ShowBook, bool CanWrite) : ILine
{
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
            edited = local.ToString(DateOnly.FromDateTime(local) == Dates.Today ? "t"
                : local.Year == Dates.Today.Year ? "MMM d" : "MMM d, yyyy");
        }
        var title = string.IsNullOrWhiteSpace(note.Title) ? "Untitled" : note.Title;
        return new(note.Id, note.Revision, title, note.Excerpt, edited, book.Id, book.Name, book.Brush, showBook, note.CanWrite);
    }

    public override string ToString() => $"{Title}, {Book}, {Edited}, {Excerpt}";
}
