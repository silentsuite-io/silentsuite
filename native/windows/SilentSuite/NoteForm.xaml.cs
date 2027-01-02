// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class NoteForm : EditorForm
{
    private readonly CoreClient core;
    private readonly Collection[] books;
    private NoteDetails? opened;
    private NoteDraft safe;
    private readonly TextField title;
    private readonly TextField body;
    private readonly bool isCut;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromMilliseconds(1500) };
    internal event Action? SaveDue;
    internal bool NeedsCopy { get; private set; }
    internal bool MissingRevision { get; private set; }
    internal string? QueuedId { get; private set; }

    internal NoteForm(CoreClient core, Collection[] books, NoteDetails? opened, NoteDraft draft, bool conflict = false)
    {
        this.core = core;
        this.books = books;
        this.opened = opened;
        safe = draft;
        NeedsCopy = conflict;
        InitializeComponent();
        title = new TextField(TitleBox, draft.Title);
        body = new TextField(BodyBox, draft.Text);
        Notebook.Fill("Notebook", books, draft.NotebookId, IsNew || conflict, allowFallback: !conflict);
        Notebook.Compact();
        isCut = title.IsCut || body.IsCut;
        TitleBox.IsReadOnly = BodyBox.IsReadOnly = isCut || !CanWrite;
        TitleBox.TextChanged += (_, _) => Changed();
        BodyBox.TextChanged += (_, _) => Changed();
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            if (IsLoaded && HasChanges(false)) SaveDue?.Invoke();
        };
        // Signing in again temporarily detaches the form and unloads its preview.
        Loaded += (_, _) =>
        {
            if (PreviewButton.IsChecked == true) ShowPreview();
        };
        Unloaded += (_, _) => timer.Stop();
    }

    internal void AddCommands(Grid actions, params Button[] buttons)
    {
        foreach (var button in buttons)
        {
            actions.Children.Remove(button);
            button.Height = 40;
            Commands.Children.Add(button);
        }
    }

    // A split editor can be much narrower than the window. Keep the notebook
    // readable even when Move appears beside the other commands.
    private void OnToolbarSizeChanged(object sender, SizeChangedEventArgs args)
    {
        bool wrap = args.NewSize.Width < 620;
        int row = wrap ? 1 : 0;
        if (Grid.GetRow(Commands) == row) return;
        Grid.SetRow(Commands, row);
        Grid.SetColumn(Commands, wrap ? 0 : 3);
        Grid.SetColumnSpan(Commands, wrap ? 4 : 1);
        Commands.Margin = new Thickness(0, wrap ? 4 : 0, 0, 0);
    }

    internal MainPage? PreviewPage { get; set; }

    internal void ResetPreview()
    {
        FormattedText.ClearPreview();
        PreviewButton.IsChecked = false;
    }

    private void OnPreview(object sender, RoutedEventArgs e)
    {
        bool preview = PreviewButton.IsChecked == true;
        BodyBox.Visibility = VisibleIf(!preview);
        Formatted.Visibility = VisibleIf(preview);
        if (!preview)
        {
            FormattedText.ClearPreview();
            if (PreviewButton.FocusState != FocusState.Unfocused) BodyBox.Focus(FocusState.Keyboard);
            return;
        }
        ShowPreview();
    }

    private void ShowPreview()
    {
        if (PreviewPage is not { } page || !page.CanReadNotes(page.TaskSession))
        {
            PreviewButton.IsChecked = false;
            return;
        }
        FormattedText.Show(page, body.Value);
        Formatted.ChangeView(null, 0, null, true);
    }

    private void Changed()
    {
        timer.Stop();
        PreviewPage?.RefreshNoteLinks();
        if (!HasChanges(false))
        {
            StatusText.Text = "";
            return;
        }
        StatusText.Text = "Unsaved changes";
        if (!NeedsCopy && !MissingRevision) timer.Start();
    }

    internal string DisplayTitle => string.IsNullOrWhiteSpace(title.Value) ? "Untitled" : title.Value;
    internal override string Kind => "note";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => NeedsCopy || (!isCut && (opened?.CanWrite ?? books.Any(b => b.CanWrite)));
    // Its text cannot be shown whole, so it can only be read and deleted.
    internal bool IsCut => isCut && !NeedsCopy && opened is { CanWrite: true };
    internal override string? Revision => opened?.Revision;
    internal override Control FirstField => TitleBox;
    internal override string? Mistake => Notebook.Id is null ? "Choose a notebook." : null;

    // A proposed move must never be embedded in an autosave or a conflict copy.
    private NoteDraft Read() => new(IsNew || NeedsCopy ? Notebook.Id ?? safe.NotebookId : safe.NotebookId,
        title.Value, body.Value);

    internal bool NotebookOpen => Notebook.IsOpen;
    internal NoteDetails? Stored => opened;
    internal LinkSource? LinkedContacts => opened is not null && !NeedsCopy && !MissingRevision &&
        Destination is null ? new(LinkRows, true, opened.NoteId, opened.Revision, opened.Draft.NotebookId,
            Paused: HasChanges(false) || QueuedId is not null) : null;
    internal string? Destination => !IsNew && !NeedsCopy && Notebook.Id != safe.NotebookId ? Notebook.Id : null;
    internal event Action<string>? MoveRequested;

    internal void EnableMoves()
    {
        Notebook.OnChoice(() =>
        {
            MoveNoteButton.Visibility = VisibleIf(Destination is not null);
            PreviewPage?.RefreshNoteLinks();
        });
    }

    private bool movesEnabled;

    internal void PauseMoves() => movesEnabled = Notebook.IsEnabled = MoveNoteButton.IsEnabled = false;

    internal void ShowDestinations(Collection[] choices)
    {
        var selected = Destination;
        var id = choices.Any(c => c.Id == selected) ? selected! : safe.NotebookId;
        Notebook.SetDestinations(choices, id, choices.Length > 1);
        movesEnabled = Notebook.IsEnabled = MoveNoteButton.IsEnabled = choices.Length > 1;
        MoveNoteButton.Visibility = VisibleIf(Destination is not null);
    }

    internal void FocusMove()
    {
        if (!MoveNoteButton.Focus(FocusState.Keyboard)) TitleBox.Focus(FocusState.Keyboard);
    }

    private void OnMove(object sender, RoutedEventArgs args)
    {
        if (Destination is { } id) MoveRequested?.Invoke(id);
    }

    internal override bool HasChanges(bool isKept) => Read() != safe;

    internal void Conflict()
    {
        timer.Stop();
        if (!NeedsCopy)
        {
            Notebook.Fill("Notebook for the copy", books, Read().NotebookId, isNew: true, allowFallback: false);
            Notebook.Compact();
        }
        Notebook.IsEnabled = true;
        NeedsCopy = true;
        MoveNoteButton.Visibility = Visibility.Collapsed;
        StatusText.Text = "Not saved";
    }

    internal void ResumeSave() => Changed();

    internal void StopSave()
    {
        timer.Stop();
        StatusText.Text = "Not saved";
    }

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit) => submit(Write);

    internal async Task<SaveResult> Write(string? replaces)
    {
        timer.Stop();
        var draft = Read();
        var copy = NeedsCopy;
        const string suffix = " (conflicted copy)";
        if (copy && !draft.Title.EndsWith(suffix, StringComparison.Ordinal))
            draft = draft with { Title = draft.Title + suffix };
        StatusText.Text = copy ? "Saving a copy…" : "Saving…";
        // Keep typing during an autosave. The notebook cannot change under a pending creation.
        Notebook.IsEnabled = MoveNoteButton.IsEnabled = false;
        NoteSave answer;
        try
        {
            answer = copy || opened is null
                ? await core.CreateNote(draft, copy ? replaces : null)
                : await core.UpdateNote(opened.NoteId, opened.Revision, draft, null);
        }
        finally
        {
            // A successful creation leaves the original new-note choices in the box
            // until eligibility is known. A later autosave cannot re-enable them.
            Notebook.IsEnabled = IsNew || NeedsCopy || movesEnabled;
            MoveNoteButton.IsEnabled = movesEnabled;
        }
        if (answer.Result is not (SaveResult.Saved or SaveResult.Waiting)) return answer.Result;
        // Only the submitted snapshot is safe. A later keystroke still belongs to the next save.
        safe = draft;
        QueuedId = (answer.Result as SaveResult.Waiting)?.ChangeId;
        NeedsCopy = false;
        if (copy) TitleBox.Text = draft.Title;
        if (answer.Current is { } current)
        {
            if (opened is null || copy) PauseMoves();
            opened = current;
        }
        else
        {
            // Without the exact revision, even a fresh read could overwrite another client's edit.
            MissingRevision = true;
            timer.Stop();
        }
        StatusText.Text = HasChanges(false) ? "Unsaved changes"
            : answer.Result is SaveResult.Waiting ? "Saved on this device. Waiting for sync." : "Saved";
        return answer.Result;
    }

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit) =>
        submit(_ => core.DeleteNote(opened!.NoteId, opened.Revision, null));

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.NoteDetails(opened!.NoteId);
        return new StoredItem(stored.Revision, stored.CanWrite && !isCut, () => new NoteForm(core, books, stored, stored.Draft));
    }
}
