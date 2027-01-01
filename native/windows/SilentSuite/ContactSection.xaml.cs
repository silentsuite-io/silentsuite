// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media.Imaging;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ContactSection : Section
{
    private ObservableCollection<ContactLine> lines = [];
    private readonly Dictionary<string, (string Revision, BitmapImage? Image)> photos = [];
    private ContactEntry[]? contacts;
    private string search = ""; // What `contacts` was found with.
    private string? lastOpened;
    private Dictionary<string, int>? counts; // Of all contacts, by address book.
    private int latestRequest;
    private Task latestLoad = Task.CompletedTask;
    private int openRequest;
    private (string Id, int Ticket)? openingContact;
    private readonly Dictionary<string, Task> favoritesInFlight = [];

    internal const string DraftWarning = "Save or close this contact before leaving it.";
    internal bool HasLockedDraft => Page.IsLocked && InlineEditor?.HasUnsavedText == true;

    internal void ShowLock(bool locked)
    {
        if (locked) openRequest++;
        if (InlineEditor is { } editor)
        {
            editor.SetContactLocked(locked);
            if (locked && editor.CanLeaveContact) Page.CloseEditor();
        }
        LayoutContact();
    }

    internal ItemEditor? InlineEditor => ContactEditor.Content as ItemEditor;

    internal void Host(ItemEditor? editor)
    {
        ContactEditor.Content = editor;
        LayoutContact();
        ShowItems();
    }

    // Resizing changes only the columns. Keep one editor, including unsaved
    // text, the original revision, the photo and each stored row identity.
    private void OnLayoutChanged(object sender, SizeChangedEventArgs e) => LayoutContact();

    private void LayoutContact()
    {
        var split = !Page.IsLocked && ContactLayout.ActualWidth >= 664;
        var detailOnly = !split && InlineEditor is not null;
        ListWidth.Width = split ? new GridLength(312) :
            detailOnly ? new GridLength(0) : new GridLength(1, GridUnitType.Star);
        DetailWidth.Width = split || detailOnly ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
        ContactListPane.Visibility = ContactHeader.Visibility = VisibleIf(!detailOnly && !Page.IsLocked);
        LockedContact.Visibility = VisibleIf(HasLockedDraft);
        NewLabel.Visibility = VisibleIf(ContactLayout.ActualWidth >= 768);
        ContactDetailPane.Visibility = VisibleIf(split || detailOnly);
        ContactDetailPane.Margin = new Thickness(split ? 32 : 0, 0, 0, 0);
        SelectContact.Visibility = VisibleIf(split && InlineEditor is null && lines.Count > 0);
    }

    internal bool Leave()
    {
        if (InlineEditor is { CanLeaveContact: false } editor)
        {
            if (!editor.IsSaving) Page.Tell(DraftWarning);
            return false;
        }
        openRequest++;
        if (InlineEditor is not null) Page.CloseEditor();
        return true;
    }

    internal ContactSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        List.ItemsSource = lines;
        FavoriteContacts.Checked += (_, _) => ShowItems();
        AllContacts.Checked += (_, _) => ShowItems();
        Unloaded += (_, _) => openRequest++;
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Contacts;
    private protected override CoreChange ItemsChange => CoreChange.Contacts;

    private protected override async Task<Collection[]> ReadCollections() => Lists(await Core.AddressBooks());

    private protected override Task LoadItems()
    {
        // An edit can change the total even when the edited card is outside the search.
        counts = null;
        ContactCount.Text = "";
        return latestLoad = ReadContacts();
    }

    private async Task ReadContacts()
    {
        var (request, typed, saved) = (++latestRequest, SearchBox.Text, SavedChanges());
        var answer = await Core.Contacts(typed);
        if (request != latestRequest) return;
        contacts = answer;
        OnRead(saved);
        // Another search starts at the top.
        if (typed != search) List.ItemsSource = lines = [];
        search = typed;
        ShowItems();
        if (typed != "" && counts is not null) return;
        var all = typed == "" ? answer : await Core.Contacts("");
        if (request != latestRequest) return;
        ContactCount.Text = all.Length == 1 ? "1 contact" : $"{all.Length} contacts";
        counts = all.CountBy(contact => contact.BookId).ToDictionary();
        Page.ShowCollections(this);
    }

    internal override int? CountOf(string collection) => counts?.GetValueOrDefault(collection);

    internal override void ShowItems()
    {
        if (contacts is null) return;
        var shown = Collections.Where(c => c.IsShown).Select(c => c.Id).ToHashSet();
        var favorites = FavoriteContacts.IsChecked == true;
        ContactLine[] now = [.. contacts.Where(c => shown.Contains(c.BookId) && (!favorites || c.Favorite))
            .Select(c => ContactLine.For(c) with { Selected = InlineEditor is not null && c.Id == lastOpened })];
        EmptyText.Text = search.Trim().Length > 0 ? "No contacts found" : favorites ? "No favorites yet" : "No contacts";
        SelectContact.Visibility = VisibleIf(InlineEditor is null && now.Length > 0);
        Lines.KeepFocus(List, () => Lines.Update(lines, now));
        EmptyText.Visibility = VisibleIf(now.Length == 0);
        if (InlineEditor is not null) Page.RefreshNoteLinks();
    }

    internal override void OnEditorClosed()
    {
        if (!Page.IsLocked && SearchBox.FocusState == FocusState.Unfocused && !Lines.Focus(List, lastOpened))
            base.OnEditorClosed();
        lastOpened = null;
    }

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (change.Content is not WaitingContent.ForContact kept) return null;
        ContactDetails? details = null;
        try
        {
            if (kept.ContactId is { } id) details = await Core.ContactDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // It is gone, so this becomes a new contact.
        }
        if (kept.Draft is { } draft && (details is null || MustMove(details.Draft.BookId, details.CanWrite)))
        {
            // The rows name places in the card it was. A new one has none.
            draft = draft with
            {
                Phones = [.. draft.Phones.Select(row => row with { StoredRow = null })],
                Emails = [.. draft.Emails.Select(row => row with { StoredRow = null })],
                Addresses = [.. draft.Addresses.Select(row => row with { StoredRow = null })],
                More = [.. draft.More.Select(row => row with { StoredRow = null })],
            };
            var stored = kept.Photo is PhotoEdit.Keep && details is not null
                ? await Core.ContactPhoto(details.ContactId) : null;
            var copy = await Photos.Copy(stored);
            return new ContactForm(
                Core, Collections, null, draft, copy is null ? kept.Photo : new PhotoEdit.Replace(copy),
                isPhotoLost: copy is null && (kept.PhotoLost || stored is not null));
        }
        // The rows of the draft fit this version. Without one the next save is a conflict.
        if (kept.Draft is not null) details = details! with { Revision = kept.Revision ?? "" };
        return new ContactForm(
            Core, Collections, details, kept.Draft ?? details!.Draft, kept.Photo, await Core.ContactPhoto(details!.ContactId));
    }

    private void OnOpen(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is ContactLine line) Page.Try(() => Open(line.Id));
    }

    internal async Task OpenLinked(string id, SessionState owner, string? revision = null)
    {
        var request = ++openRequest;
        bool Current() => request == openRequest && !Page.IsEditing && !Page.IsLocked &&
            ReferenceEquals(Page.TaskSession, owner);
        SearchBox.Text = "";
        AllContacts.IsChecked = true;
        await LoadCollections();
        if (!Current()) return;
        // Clearing the search can start another read after this one. Only
        // the latest request populates the rows used by the normal open guard.
        var load = LoadItems();
        while (true)
        {
            await load;
            if (!Current() || !IsLoaded || SearchBox.Text.Length != 0) return;
            if (load == latestLoad) break;
            load = latestLoad;
        }
        if (lines.Any(line => line.Id == id && (revision is null || (VisibilityKnown && line.Revision == revision && !line.Waiting))))
            await ReadContact(id, null, request, expectedRevision: revision);
        else Page.Tell(Page.Translate("This linked contact is unavailable."));
    }

    internal override async Task Open(string id)
    {
        if (InlineEditor is not null && id == lastOpened)
        {
            RefreshPreview();
            return;
        }
        if (!Leave() || Page.IsEditing || Page.IsLocked) return;
        var ticket = (Id: id, Ticket: ++openRequest);
        openingContact = ticket;
        try { await ReadContact(id, null, ticket.Ticket); }
        finally
        {
            if (openingContact == ticket) openingContact = null;
        }
    }

    internal void RefreshPreview()
    {
        if (!Page.IsLocked && lastOpened is { } id && InlineEditor is { CanRefreshContact: true } current)
            Page.Try(() => ReadContact(id, current, ++openRequest));
    }

    private async Task ReadContact(string id, ItemEditor? previous, int request, bool afterFavorite = false, string? expectedRevision = null)
    {
        var owner = Page.TaskSession;
        bool CanOpen() => request == openRequest && IsLoaded && !Page.IsLocked &&
            ReferenceEquals(owner, Page.TaskSession) && (previous is null
                ? !Page.IsEditing && lines.Any(line => line.Id == id)
                : InlineEditor == previous && (afterFavorite ? !previous.HasUnsavedText : previous.CanRefreshContact));
        if (!afterFavorite && favoritesInFlight.TryGetValue(id, out var pending))
        {
            await pending;
            if (!CanOpen()) return;
        }
        ContactDetails details;
        try { details = await Core.ContactDetails(id); }
        catch (CoreException.NotFound) when (previous is not null)
        {
            if (CanOpen()) Page.CloseEditor();
            return;
        }
        if (!CanOpen() || (!afterFavorite && previous?.MatchesContact(details) == true)) return;
        if (expectedRevision is not null && details.Revision != expectedRevision)
        {
            Page.Tell(Page.Translate("This linked contact is unavailable."));
            return;
        }
        var photo = await Core.ContactPhoto(id);
        if (!CanOpen()) return;
        lastOpened = id;
        var form = new ContactForm(Core, Collections, details, details.Draft, new PhotoEdit.Keep(), photo);
        if (previous is null || previous.ContactPreview) form.ShowPreview();
        Page.Edit(form, refreshingContact: previous is not null);
    }

    private void OnNew(object sender, RoutedEventArgs e)
    {
        if (Page.IsLocked || DefaultCollection is not { } book || !Leave() || Page.IsEditing) return;
        Page.Edit(new ContactForm(Core, Collections, null, new ContactDraft(
            BookId: book, ShownName: "", Prefix: "", Given: "", Middle: "", Family: "", Suffix: "",
            Company: "", Departments: [], JobTitle: "",
            Notes: "", Phones: [], Emails: [], Addresses: [], More: [], Born: null, Labels: [], Favorite: false),
            new PhotoEdit.Keep()));
    }

    private void OnSearch(object sender, TextChangedEventArgs e) => Page.Try(() => latestLoad = ReadContacts());

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (ContactHeader.Visibility == Visibility.Visible && (!Page.IsEditing || InlineEditor is not null)) SearchBox.Focus(FocusState.Keyboard);
    }

    private void OnFavorite(object sender, RoutedEventArgs e)
    {
        var button = (Button)sender;
        if (button.Tag is not ContactLine line || Page.IsLocked || (Page.IsEditing && InlineEditor is null)) return;
        if (favoritesInFlight.ContainsKey(line.Id) || IsChanging(line.Id, line.Revision)) return;
        if (InlineEditor is { CanLeaveContact: false } editor)
        {
            if (!editor.IsSaving) Page.Tell(DraftWarning);
            return;
        }
        Page.Try(() => ChangeFavorite(line));
    }

    private async Task ChangeFavorite(ContactLine line)
    {
        // The star writes a new revision. Never let Edit, Save or Delete use the
        // old one, even if the notification arrives before the write returns.
        var owner = Page.TaskSession;
        var current = lastOpened == line.Id ? InlineEditor : null;
        if (current is not null) openRequest++;
        // Restart only a pending read of the changed row. The replacement
        // read will wait for the favorite and take its confirmed revision.
        bool reopen = InlineEditor is null && openingContact == (line.Id, openRequest);
        if (reopen) openRequest++;
        current?.SetContactFavoriteBusy(true);
        try
        {
            var pending = SaveOnce(line.Id, line.Revision, line.Name,
                () => Core.SetContactFavorite(line.Id, line.Revision, !line.IsFavorite));
            favoritesInFlight.Add(line.Id, pending);
            if (reopen) Page.Try(() => Open(line.Id));
            await pending;
            if (current is not null && InlineEditor == current && IsLoaded && !Page.IsLocked &&
                ReferenceEquals(owner, Page.TaskSession))
                await ReadContact(line.Id, current, ++openRequest, afterFavorite: true);
        }
        finally
        {
            favoritesInFlight.Remove(line.Id);
            // A failed or superseded read must not leave the stale editor enabled.
            if (current is not null && InlineEditor == current)
            {
                if (current.HasUnsavedText) current.SetContactFavoriteBusy(false);
                else Page.CloseEditor();
            }
        }
    }

    // Photos are read only for the lines on screen.
    private async void OnContainerChanging(ListViewBase sender, ContainerContentChangingEventArgs e)
    {
        if ((e.ItemContainer.ContentTemplateRoot as FrameworkElement)?.FindName("Picture") is not PersonPicture picture) return;
        picture.ProfilePicture = null;
        if (e.InRecycleQueue || e.Item is not ContactLine { HasPhoto: true } line) return;
        if (!photos.TryGetValue(line.Id, out var photo) || photo.Revision != line.Revision)
        {
            try
            {
                var bytes = await Core.ContactPhoto(line.Id);
                photo = (line.Revision, bytes is null ? null : await Photos.Show(bytes));
                photos[line.Id] = photo;
            }
            catch (CoreException)
            {
                return; // The initials stay.
            }
        }
        if (picture.Tag is ContactLine now && now.Id == line.Id) picture.ProfilePicture = photo.Image;
    }
}

internal sealed partial record ContactLine(
    string Id, string Revision, string Name, string Detail, bool IsFavorite, bool HasPhoto, bool IsGroup, bool CanWrite,
    bool Waiting, string Initials, string Background) : ILine
{
    public bool Selected { get; init; }
    public Microsoft.UI.Xaml.Media.SolidColorBrush Avatar => Collection.BrushFor(Background);
    public bool HasDetail => Detail.Length > 0;
    public string Star => IsFavorite ? "" : "";
    public string FavoriteName => IsFavorite ? $"Remove {Name} from favorites" : $"Add {Name} to favorites";

    public static ContactLine For(ContactEntry contact)
    {
        var avatar = SilentsuiteCoreMethods.ContactAvatarStyle(contact.Name, contact.Given, contact.Family);
        return new(
            contact.Id,
            contact.Revision,
            string.IsNullOrWhiteSpace(contact.Name) ? "Unnamed contact" : contact.Name,
            contact.Email.Length > 0 ? contact.Email : contact.Phone,
            contact.Favorite,
            contact.HasPhoto,
            contact.IsGroup,
            contact.CanWrite,
            contact.Waiting,
            avatar.Initials,
            avatar.Background);
    }

    public override string ToString() => string.Join(", ", new[]
    {
        Name, IsGroup ? "group" : "", Detail, IsFavorite ? "favorite" : "", Waiting ? "not confirmed" : "", Selected ? "selected" : "",
    }.Where(text => text.Length > 0));
}
