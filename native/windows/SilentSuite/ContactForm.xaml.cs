// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ContactForm : EditorForm
{
    private const string OtherKind = "other";
    private const int FirstYear = 1601; // Windows has no pickers for earlier ones.

    private static readonly (string Id, string Name)[] places = [("home", "Home"), ("work", "Work"), (OtherKind, "Other")];

    private static readonly (string Id, string Name)[] phoneKinds =
    [
        ("cell", "Cell"), ("home", "Home"), ("work", "Work"), ("voice", "Voice"), ("fax", "Fax"),
        ("home,fax", "Home fax"), ("work,fax", "Work fax"), ("pager", "Pager"), ("text", "Text messages"),
        ("video", "Video"), ("textphone", "Textphone"), ("callback", "Callback"), ("main", "Main"), ("car", "Car"),
        ("msg", "Answering service"), ("bbs", "BBS"), ("modem", "Modem"), ("isdn", "ISDN"), ("pcs", "PCS"),
        (OtherKind, "Other"),
    ];

    private readonly CoreClient core;
    private readonly Collection[] books;
    private readonly ContactDetails? opened; // Null for a new contact.
    private readonly ContactDraft original; // What is stored. For a new contact, what it started with.
    private readonly ContactDraft shown; // What the fields started with.
    private readonly PhotoEdit photoShown;
    private readonly Dictionary<TextBox, TextField> fields = [];
    internal override LabelEditor LabelInput => LabelChips;
    private readonly List<(UIElement Line, Func<ContactRow> Read)> phones = [];
    private readonly List<(UIElement Line, Func<ContactRow> Read)> emails = [];
    private readonly List<(UIElement Line, Func<AddressRow> Read)> addresses = [];
    private readonly List<(UIElement Line, Func<string?> Read)> departments = [];
    private PhotoEdit photo;
    private Birthday? fixedBorn; // One that the picker cannot show. It stays or goes.
    private (DateTimeOffset?, bool?) bornShown;
    private bool isYearKnown;

    // `draft` and `photo` are not what is stored if they come from a change that was not saved.
    internal ContactForm(
        CoreClient core, Collection[] books, ContactDetails? opened, ContactDraft draft, PhotoEdit photo,
        byte[]? storedPhoto = null, bool isPhotoLost = false)
    {
        this.core = core;
        this.books = books;
        this.opened = opened;
        this.photo = photoShown = photo;
        original = opened?.Draft ?? draft;
        shown = draft;
        InitializeComponent();

        foreach (var (box, text) in new[]
        {
            (GivenBox, draft.Given), (MiddleBox, draft.Middle), (FamilyBox, draft.Family),
            (PrefixBox, draft.Prefix), (SuffixBox, draft.Suffix),
            (CompanyBox, draft.Company), (JobBox, draft.JobTitle), (NotesBox, draft.Notes),
        })
        {
            fields[box] = new TextField(box, text);
            box.IsReadOnly = !CanWrite;
        }
        LabelChips.Fill(draft.Labels, CanWrite);
        FavoriteBox.IsChecked = draft.Favorite;
        FavoriteBox.IsEnabled = CanWrite;
        CollectionField.Fill("Address book", books, draft.BookId, isNew: opened is null);
        // Group cards can have only a display name. Keep it visible when editing those cards.
        ShowName(draft, draft.ShownName);
        Identity.Visibility = VisibleIf(NeedsDisplayName(draft));
        AutomationProperties.SetName(DetailsButton, DetailsLabel.Text);

        foreach (var row in draft.More) AddMore(row);
        MoreCard.Visibility = VisibleIf(CanWrite || more.Count != 0);
        MoreButton.Visibility = VisibleIf(CanWrite);
        foreach (var department in draft.Departments) AddDepartment(department);
        AddDepartmentButton.Click += (_, _) => Focus(AddDepartment(null));
        foreach (var row in draft.Phones) AddRow(PhoneRows, phones, row, "phone", phoneKinds);
        foreach (var row in draft.Emails) AddRow(EmailRows, emails, row, "email", places);
        foreach (var row in draft.Addresses) AddAddress(row);
        AddPhoneButton.Click += (_, _) => Focus(
            AddRow(PhoneRows, phones, new ContactRow(null, "cell", ""), "phone", phoneKinds));
        AddEmailButton.Click += (_, _) => Focus(
            AddRow(EmailRows, emails, new ContactRow(null, "home", ""), "email", places));
        AddAddressButton.Click += (_, _) => Focus(AddAddress(new AddressRow(null, "home", "", "", "", "", "", "", "")));
        AddPhoneButton.Visibility = AddEmailButton.Visibility = AddAddressButton.Visibility =
            AddDepartmentButton.Visibility = PhotoButtons.Visibility = VisibleIf(CanWrite);

        FillBorn(draft.Born);
        ShowPhoto(photo switch
        {
            PhotoEdit.Replace replaced => replaced.Jpeg,
            PhotoEdit.Remove => null,
            _ => storedPhoto,
        });
        PhotoProblem.Visibility = VisibleIf(isPhotoLost);
    }

    internal override string Kind => "contact";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => opened?.CanWrite ?? true;
    internal override string? Revision => opened?.Revision;
    internal bool PickingPhoto => !PhotoButton.IsEnabled;
    internal override Control FirstField => DetailsPanel.Visibility == Visibility.Visible ? DetailsButton : GivenBox;

    private TextBox AddDepartment(string? stored)
    {
        var box = Box("Department", out var field, stored ?? "");
        box.Header = "Department";
        box.PlaceholderText = "";
        var line = new Grid { ColumnSpacing = 8 };
        line.Children.Add(box);
        // Keep even empty components of an existing ORG. Ignore an unused new row.
        Add<string?>(DepartmentRows, departments, line, line,
            () => stored is null && IsBlank(field.Value) ? null : field.Value, "department");
        return box;
    }

    // --- Phone numbers, email addresses and addresses

    // Returns the field to type in.
    private TextBox AddRow(
        StackPanel panel, List<(UIElement, Func<ContactRow>)> rows, ContactRow row, string what, (string, string)[] kinds)
    {
        var (kind, readKind) = KindBox(row.Kind, row.StoredRow is not null, what, kinds);
        var box = Box(what == "phone" ? "Phone number" : "Email address", out var value, row.Value);
        var line = new Grid { ColumnSpacing = 8 };
        line.Children.Add(kind);
        line.Children.Add(box);
        Add(panel, rows, line, line, () => row with { Kind = readKind(), Value = value.Value }, what);
        line.ColumnDefinitions[0].MaxWidth = 96;
        kind.FontSize = 12;
        kind.Padding = new Thickness(8, 4, 0, 4);
        return box;
    }

    private TextBox AddAddress(AddressRow row)
    {
        var (kind, readKind) = KindBox(row.Kind, row.StoredRow is not null, "address", places);
        var street = Box("Street", out var streetValue, row.Street);
        var poBox = Box("PO box", out var poValue, row.PoBox);
        poBox.Header = "PO box";
        poBox.PlaceholderText = "";
        var second = Box("Address line 2", out var secondValue, row.SecondLine);
        second.Header = "Address line 2";
        second.PlaceholderText = "";
        var city = Box("City", out var cityValue, row.City);
        var region = Box("State", out var regionValue, row.Region);
        var code = Box("Postal code", out var codeValue, row.PostalCode);
        var country = Box("Country", out var countryValue, row.Country);
        var top = Line(kind);
        var line = new StackPanel { Spacing = 8 };
        foreach (var part in new UIElement[] { top, street, Line(poBox, second), Line(city, region), Line(code, country) })
            line.Children.Add(part);
        Add(AddressRows, addresses, line, top, () => row with
        {
            Kind = readKind(),
            PoBox = poValue.Value,
            SecondLine = secondValue.Value,
            Street = streetValue.Value,
            City = cityValue.Value,
            Region = regionValue.Value,
            PostalCode = codeValue.Value,
            Country = countryValue.Value,
        }, "address");
        return street;

        static Grid Line(params UIElement[] parts)
        {
            var line = new Grid { ColumnSpacing = 8 };
            foreach (var part in parts) line.Children.Add(part);
            if (parts.Length > 1) FitInputs(line);
            return line;
        }
    }

    private static void FitInputs(Grid line)
    {
        for (var i = 0; i < line.Children.Count; i++)
        {
            Grid.SetColumn((FrameworkElement)line.Children[i], i);
            line.ColumnDefinitions.Add(new ColumnDefinition
            {
                Width = line.Children[i] is Button ? GridLength.Auto : new GridLength(1, GridUnitType.Star),
            });
        }
    }

    // The final grid also holds the button that removes this row.
    private void Add<T>(
        StackPanel panel, List<(UIElement Line, Func<T> Read)> rows, UIElement line, Grid end, Func<T> read, string what)
    {
        rows.Add((line, read));
        panel.Children.Add(line);
        if (!CanWrite) { FitInputs(end); return; }
        var remove = new Button
        {
            Content = new Icon { FontSize = 16, Symbol = "x" },
            Padding = new Thickness(6),
            MinHeight = 32,
            VerticalAlignment = VerticalAlignment.Bottom,
            Style = (Style)Application.Current.Resources["QuietButton"],
        };
        AutomationProperties.SetName(remove, $"Remove {what}");
        remove.Click += (_, _) =>
        {
            rows.RemoveAll(row => row.Line == line);
            panel.Children.Remove(line);
            var add = what switch
            {
                "phone" => AddPhoneButton,
                "email" => AddEmailButton,
                "department" => AddDepartmentButton,
                "address" => AddAddressButton,
                _ => MoreButton,
            };
            add.Focus(FocusState.Programmatic);
        };
        end.Children.Add(remove);
        FitInputs(end);
    }

    private TextBox Box(string name, out TextField field, string text)
    {
        var box = new TextBox { MinWidth = 0, PlaceholderText = name, IsReadOnly = !CanWrite };
        AutomationProperties.SetName(box, name);
        field = new TextField(box, text);
        return box;
    }

    // Any other kind is a label from the card, which only its own row can have.
    private (ComboBox, Func<string>) KindBox(string kind, bool isStored, string what, (string Id, string Name)[] known)
    {
        var isKnown = known.Any(k => k.Id == kind);
        var choices = isKnown || !isStored ? known : [.. known, (kind, kind)];
        var selected = isKnown || isStored ? kind : OtherKind;
        var box = new ComboBox { MinWidth = 0, HorizontalAlignment = HorizontalAlignment.Stretch, IsEnabled = CanWrite, ItemsSource = choices.Select(k => k.Name).ToArray() };
        box.SelectedIndex = Array.FindIndex(choices, k => k.Id == selected);
        AutomationProperties.SetName(box, $"Kind of {what}");
        return (box, () => choices[box.SelectedIndex].Id);
    }

    private static void Focus(TextBox box) => box.Focus(FocusState.Programmatic);

    // --- Birthday

    private void FillBorn(Birthday? born)
    {
        var date = born as Birthday.Date;
        var year = date is null ? Dates.Today.Year : date.Year ?? 2000; // It has a 29th of February.
        BornPicker.MinYear = MomentField.ToPicker(new DateOnly(Math.Clamp(year, FirstYear, 1900), 1, 1));
        BornPicker.MaxYear = MomentField.ToPicker(new DateOnly(Math.Max(year, Dates.Today.Year), 12, 31));
        if (born is Birthday.Text text)
        {
            (fixedBorn, BornBox.Text) = (born, text.Words);
        }
        else if (date is not null && year < FirstYear)
        {
            (fixedBorn, BornBox.Text) = (born, $"{year:0000}-{date.Month:00}-{date.Day:00}");
        }
        else if (date is not null)
        {
            BornPicker.SelectedDate = MomentField.ToPicker(new DateOnly(year, date.Month, date.Day));
        }
        isYearKnown = date?.Year is not null;
        NoYearBox.IsChecked = date is not null && !isYearKnown;
        bornShown = (BornPicker.SelectedDate, NoYearBox.IsChecked);
        BornPicker.IsEnabled = NoYearBox.IsEnabled = CanWrite;

        BornPicker.SelectedDateChanged += (_, e) =>
        {
            if (NoYearBox.IsChecked != true) isYearKnown = e.NewDate is not null;
            ShowBorn();
        };
        NoYearBox.Checked += (_, _) => ShowBorn();
        NoYearBox.Unchecked += (_, _) =>
        {
            // The year behind it is not one the user has seen.
            if (!isYearKnown) BornPicker.SelectedDate = null;
            ShowBorn();
        };
        ShowBorn();
    }

    private void ShowBorn()
    {
        BornBox.Visibility = VisibleIf(fixedBorn is not null);
        BornPicker.Visibility = NoYearBox.Visibility = VisibleIf(fixedBorn is null);
        BornPicker.YearVisible = NoYearBox.IsChecked != true;
        ClearBornButton.Visibility = VisibleIf(CanWrite && (fixedBorn is not null || BornPicker.SelectedDate is not null));
    }

    private Birthday? Born
    {
        get
        {
            if (fixedBorn is not null) return fixedBorn;
            if (shown.Born is Birthday.Date && (BornPicker.SelectedDate, NoYearBox.IsChecked) == bornShown) return shown.Born;
            if (BornPicker.SelectedDate is not { } picked) return null;
            var day = MomentField.FromPicker(picked);
            return new Birthday.Date(NoYearBox.IsChecked == true ? null : day.Year, day.Month, day.Day);
        }
    }

    private void OnClearBorn(object sender, RoutedEventArgs e)
    {
        fixedBorn = null;
        BornPicker.SelectedDate = null;
        ShowBorn();
        BornPicker.Focus(FocusState.Programmatic);
    }

    // --- Photo

    private async void ShowPhoto(byte[]? bytes)
    {
        var action = bytes is null ? "Add photo" : "Change photo";
        AutomationProperties.SetName(PhotoButton, action);
        ToolTipService.SetToolTip(PhotoButton, action);
        RemovePhotoButton.Visibility = VisibleIf(bytes is not null);
        PhotoProblem.Visibility = Visibility.Collapsed;
        Picture.ProfilePicture = bytes is null ? null : await Photos.Show(bytes);
    }

    private async void OnPhoto(object sender, RoutedEventArgs e)
    {
        PhotoButton.IsEnabled = false;
        try
        {
            if (await Photos.Pick(XamlRoot.ContentIslandEnvironment.AppWindowId) is { } jpeg)
            {
                photo = new PhotoEdit.Replace(jpeg);
                ShowPhoto(jpeg);
            }
        }
        catch (Exception)
        {
            // A picture can fail in many ways, also by its size. None may cost what was typed.
            PhotoProblem.Visibility = Visibility.Visible;
        }
        PhotoButton.IsEnabled = true;
        PhotoPickFinished?.Invoke();
    }

    private void OnRemovePhoto(object sender, RoutedEventArgs e)
    {
        photo = new PhotoEdit.Remove();
        ShowPhoto(null);
        PhotoButton.Focus(FocusState.Programmatic);
    }

    internal event Action? PhotoPickFinished;
    internal event Action? PreviewChanged;
    internal LinkSource? LinkedNotes => Previewing && opened is not null
        ? new(LinkRows, false, opened.ContactId, opened.Revision, opened.Draft.BookId) : null;

    // Preview the current draft. Keep the controls alive for unsaved text, row identities and the photo.
    internal bool Previewing => DetailsPanel.Visibility == Visibility.Visible;
    internal void ShowPreview() => SetPreview(true);

    private void OnDetails(object sender, RoutedEventArgs e)
    {
        SetPreview(EditPanel.Visibility == Visibility.Visible);
        if (EditPanel.Visibility == Visibility.Visible) GivenBox.Focus(FocusState.Programmatic);
    }

    internal void RevealFields()
    {
        if (EditPanel.Visibility != Visibility.Visible) SetPreview(false);
    }

    private static bool NeedsDisplayName(ContactDraft draft) => !IsBlank(draft.ShownName) &&
        IsBlank(draft.Given) && IsBlank(draft.Family) && IsBlank(draft.Company);

    private void ShowName(ContactDraft draft, string name)
    {
        var avatar = SilentsuiteCoreMethods.ContactAvatarStyle(name, draft.Given, draft.Family);
        NameText.Text = Picture.DisplayName = name;
        Picture.Initials = IsBlank(name) ? "" : avatar.Initials;
        Picture.Background = Collection.BrushFor(avatar.Background);
    }

    private void SetPreview(bool preview)
    {
        DetailsPanel.Children.Clear();
        var draft = Read();
        var name = draft.ShownName;
        if (IsBlank(name)) name = $"{draft.Given.Trim()} {draft.Family.Trim()}".Trim();
        if (IsBlank(name)) name = draft.Company.Trim();
        ShowName(draft, name);
        Identity.Visibility = VisibleIf(preview || NeedsDisplayName(draft));
        NameText.Visibility = VisibleIf(!IsBlank(name));
        JobText.Text = string.Join(" at ", new[] { draft.JobTitle, draft.Company }.Where(value => !IsBlank(value)));
        JobText.Visibility = VisibleIf(preview && JobText.Text.Length > 0);
        if (preview) ShowDetails(draft);
        EditPanel.Visibility = VisibleIf(!preview);
        DetailsPanel.Visibility = VisibleIf(preview);
        PhotoButtons.Visibility = VisibleIf(!preview && CanWrite);
        DetailsLabel.Text = preview ? (CanWrite ? "Edit" : "Back to fields") : "View details";
        AutomationProperties.SetName(DetailsButton, DetailsLabel.Text);
        PreviewChanged?.Invoke();
    }

    private void ShowDetails(ContactDraft draft)
    {
        void Card(string title, params (string Label, string Value)[] rows)
        {
            var panel = new StackPanel { Style = (Style)Resources["ContactCard"] };
            var symbol = title switch
            {
                "NAME" => "user", "PHONE" => "phone", "EMAIL" => "mail", "WORK" => "building-2",
                "PERSONAL" => "book-user", "MORE FIELDS" or "OTHER FIELDS" => "list-plus",
                _ => "map-pin", // Addresses can include the kind in the heading.
            };
            var heading = new Grid { ColumnSpacing = 8 };
            heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            heading.ColumnDefinitions.Add(new ColumnDefinition());
            var caption = new TextBlock { Text = title, Style = (Style)Resources["CardTitle"] };
            Grid.SetColumn(caption, 1);
            heading.Children.Add(new Icon { Symbol = symbol, Style = (Style)Resources["ContactGlyph"] });
            heading.Children.Add(caption);
            panel.Children.Add(heading);
            foreach (var (label, value) in rows)
            {
                if (IsBlank(value)) continue;
                panel.Children.Add(new TextBlock
                {
                    Text = $"{label}: {value}", TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true,
                });
            }
            if (panel.Children.Count > 1) DetailsPanel.Children.Add(panel);
        }

        static string KindName(string kind, (string Id, string Name)[] kinds) =>
            kinds.FirstOrDefault(k => k.Id == kind).Name ?? kind;

        Card("PHONE", [.. draft.Phones.Select(r => (KindName(r.Kind, phoneKinds), r.Value))]);
        Card("EMAIL", [.. draft.Emails.Select(r => (KindName(r.Kind, places), r.Value))]);
        foreach (var row in draft.Addresses)
        {
            if (IsBlank(row.PoBox) && IsBlank(row.SecondLine))
            {
                var parts = new[] { row.Street, row.City, row.PostalCode, row.Region, row.Country };
                Card("ADDRESS", (KindName(row.Kind, places), string.Join(", ", parts.Where(part => !IsBlank(part)))));
                continue;
            }
            Card($"ADDRESS · {KindName(row.Kind, places)}", ("Street", row.Street), ("PO box", row.PoBox),
                ("Address line 2", row.SecondLine), ("City", row.City), ("State", row.Region),
                ("Postal code", row.PostalCode), ("Country", row.Country));
        }
        Card("WORK", [("Organization", draft.Company), ("Job title", draft.JobTitle),
            .. draft.Departments.Select(value => ("Department", value))]);
        Card("NAME", ("Prefix", draft.Prefix), ("Given name", draft.Given), ("Middle name", draft.Middle),
            ("Family name", draft.Family), ("Suffix", draft.Suffix));
        var birthday = draft.Born switch
        {
            Birthday.Date date => (date.Year is int year ? $"{year:0000}-" : "") + $"{date.Month:00}-{date.Day:00}",
            Birthday.Text text => text.Words,
            _ => "",
        };
        Card("PERSONAL", ("Address book", books.FirstOrDefault(b => b.Id == draft.BookId)?.Name ?? ""),
            ("Birthday", birthday), ("Notes", draft.Notes), ("Labels", string.Join(", ", draft.Labels)),
            ("Favorite", draft.Favorite ? "Yes" : ""));
        Card("MORE FIELDS", [.. draft.More.Select(Describe)]);
        if (opened is not null)
            Card("OTHER FIELDS", [.. opened.OtherFields.Select(row => (row.Name, row.Value))]);
    }

    // --- Saving

    private ContactDraft Read()
    {
        var (given, family, company) = (fields[GivenBox].Value, fields[FamilyBox].Value, fields[CompanyBox].Value);
        // As in the web app. The core makes a new name for the list.
        var hasNewName = given != shown.Given || family != shown.Family
            || (company != shown.Company && IsBlank(given + family) && shown.ShownName.Trim() == shown.Company.Trim());
        return new ContactDraft(
            BookId: CollectionField.Id ?? original.BookId,
            ShownName: hasNewName ? "" : shown.ShownName,
            Prefix: fields[PrefixBox].Value,
            Given: given,
            Middle: fields[MiddleBox].Value,
            Family: family,
            Suffix: fields[SuffixBox].Value,
            Company: company,
            Departments: [.. departments.Select(row => row.Read()).OfType<string>()],
            JobTitle: fields[JobBox].Value,
            Notes: fields[NotesBox].Value,
            // The core leaves out empty rows. New ones are no reason to ask before closing.
            Phones: [.. phones.Select(row => row.Read()).Where(row => row.StoredRow is not null || !IsBlank(row.Value))],
            Emails: [.. emails.Select(row => row.Read()).Where(row => row.StoredRow is not null || !IsBlank(row.Value))],
            Addresses: [.. addresses.Select(row => row.Read()).Where(row => row.StoredRow is not null
                || !IsBlank(row.PoBox + row.SecondLine + row.Street + row.City + row.Region + row.PostalCode + row.Country))],
            More: [.. more.Select(row => row.Read()).Where(row =>
                row.StoredRow is not null || !IsBlank(row.Value) || !IsBlank(row.Kind))],
            Born: Born,
            Labels: LabelChips.Value,
            Favorite: FavoriteBox.IsChecked == true);
    }

    private static bool IsBlank(string text) => string.IsNullOrWhiteSpace(text);

    internal override bool HasChanges(bool isKept)
    {
        var (safe, now) = (isKept ? shown : original, Read());
        if (photo != (isKept ? photoShown : new PhotoEdit.Keep())) return true;
        // Generated records compare their lists by reference.
        return now with
        {
            Phones = safe.Phones, Emails = safe.Emails, Addresses = safe.Addresses,
            Departments = safe.Departments, More = safe.More, Labels = safe.Labels,
        } != safe
            || !now.More.SequenceEqual(safe.More)
            || !now.Departments.SequenceEqual(safe.Departments)
            || !now.Phones.SequenceEqual(safe.Phones) || !now.Emails.SequenceEqual(safe.Emails)
            || !now.Addresses.SequenceEqual(safe.Addresses) || !now.Labels.SequenceEqual(safe.Labels);
    }

    internal override string? Mistake
    {
        get
        {
            var now = Read();
            return IsBlank(now.ShownName + now.Given + now.Family + now.Company)
                ? "Enter a given name, family name, or organization." : CheckMore(now.More);
        }
    }

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit) => submit(
        replaces => opened is null ? core.CreateContact(Read(), photo, replaces)
            : core.UpdateContact(opened.ContactId, opened.Revision, Read(), photo, replaces));

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit) => ConfirmDelete(
        at, () => submit(replaces => core.DeleteContact(opened!.ContactId, opened.Revision, replaces)));

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.ContactDetails(opened!.ContactId);
        var storedPhoto = await core.ContactPhoto(opened.ContactId);
        return new StoredItem(stored.Revision, stored.CanWrite,
            () => new ContactForm(core, books, stored, stored.Draft, new PhotoEdit.Keep(), storedPhoto));
    }
}
