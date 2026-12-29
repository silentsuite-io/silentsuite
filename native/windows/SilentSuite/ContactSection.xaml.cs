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

    internal ContactSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        List.ItemsSource = lines;
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Contacts;
    private protected override CoreChange ItemsChange => CoreChange.Contacts;

    private protected override Task<ItemList[]> ReadCollections() => Core.AddressBooks();

    private protected override async Task LoadItems()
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
        if (typed != "") return;
        counts = contacts.CountBy(contact => contact.BookId).ToDictionary();
        Page.ShowCollections(this);
    }

    internal override int? CountOf(string collection) => counts?.GetValueOrDefault(collection);

    internal override void ShowItems()
    {
        if (contacts is null) return;
        var shown = Collections.Where(c => c.IsShown).Select(c => c.Id).ToHashSet();
        ContactLine[] now = [.. contacts.Where(c => shown.Contains(c.BookId)).Select(ContactLine.For)];
        Lines.KeepFocus(List, () => Lines.Update(lines, now));
        EmptyText.Visibility = VisibleIf(now.Length == 0);
    }

    internal override void OnEditorClosed()
    {
        if (!Lines.Focus(List, lastOpened)) base.OnEditorClosed();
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

    internal override async Task Open(string id)
    {
        var owner = Page.TaskSession;
        bool CanOpen() => IsLoaded && !Page.IsLocked && !Page.IsEditing && owner == Page.TaskSession;
        var details = await Core.ContactDetails(id);
        if (!CanOpen()) return;
        var photo = await Core.ContactPhoto(id);
        if (!CanOpen()) return;
        lastOpened = id;
        Page.Edit(new ContactForm(Core, Collections, details, details.Draft, new PhotoEdit.Keep(), photo));
    }

    private void OnNew(object sender, RoutedEventArgs e)
    {
        if (DefaultCollection is not { } book || Page.IsEditing) return;
        Page.Edit(new ContactForm(Core, Collections, null, new ContactDraft(
            BookId: book, ShownName: "", Prefix: "", Given: "", Middle: "", Family: "", Suffix: "",
            Company: "", Departments: [], JobTitle: "",
            Notes: "", Phones: [], Emails: [], Addresses: [], More: [], Born: null, Labels: [], Favorite: false),
            new PhotoEdit.Keep()));
    }

    private void OnSearch(object sender, TextChangedEventArgs e) => Page.Try(LoadItems);

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (!Page.IsEditing) SearchBox.Focus(FocusState.Keyboard);
    }

    private async void OnFavorite(object sender, RoutedEventArgs e)
    {
        var button = (Button)sender;
        if (button.Tag is not ContactLine line) return;
        await SaveOnce(line.Id, line.Revision, line.Name,
            () => Core.SetContactFavorite(line.Id, line.Revision, !line.IsFavorite));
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
    bool Waiting) : ILine
{
    public bool HasDetail => Detail.Length > 0;
    public string Star => IsFavorite ? "" : "";
    public string FavoriteName => IsFavorite ? $"Remove {Name} from favorites" : $"Add {Name} to favorites";

    public static ContactLine For(ContactEntry contact) => new(
        contact.Id,
        contact.Revision,
        string.IsNullOrWhiteSpace(contact.Name) ? "Unnamed contact" : contact.Name,
        contact.Email.Length > 0 ? contact.Email : contact.Phone,
        contact.Favorite,
        contact.HasPhoto,
        contact.IsGroup,
        contact.CanWrite,
        contact.Waiting);

    public override string ToString() => string.Join(", ", new[]
    {
        Name, IsGroup ? "group" : "", Detail, IsFavorite ? "favorite" : "", Waiting ? "not confirmed" : "",
    }.Where(text => text.Length > 0));
}
