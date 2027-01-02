// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

// Edits one thing. It stays open with what the user typed until the core has saved or kept it.
public sealed partial class ItemEditor : UserControl
{
    private readonly CoreClient core;
    private readonly EditorForm form;
    private string? replaces;
    private bool sessionEnded;
    private bool isBusy;
    private bool isReloading;
    private bool isLookingAgain;
    private bool contactLocked;

    // After a save, or when the user leaves.
    internal event Action? Closed;

    // The user gives up the edit for what is stored now.
    internal event Action<EditorForm>? Reopened;

    // The session ended. The editor stays as it is meanwhile.
    internal event Action? SignInRequested;

    // `replaces` is the waiting change that `form` was filled from. The core keeps it until this
    // editor has saved or the user discards it.
    internal ItemEditor(CoreClient core, EditorForm form, string? replaces = null, bool focusFirst = true)
    {
        this.core = core;
        this.form = form;
        this.replaces = replaces;
        InitializeComponent();
        Fields.Content = form;
        var name = char.ToUpperInvariant(form.Kind[0]) + form.Kind[1..];
        Heading.Text = form.IsNew ? $"New {form.Kind}" : form.CanWrite ? name : $"{name} (read-only)";
        if (form is EventForm calendar)
        {
            EditorFrame.Style = (Style)Resources["CalendarDialog"];
            EditorFrame.RowSpacing = 0;
            Actions.Padding = new Thickness(24, 0, 24, 0);
            Actions.MinHeight = 79;
            Actions.BorderThickness = new Thickness(0, 0, 0, 1);
            CloseButton.Content = form.CanWrite ? "Cancel" : "Close";
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(CloseButton, (string)CloseButton.Content);
            SaveButton.Content = "Done";
            SaveButton.CornerRadius = new CornerRadius(18);
            if (!form.IsNew && form.CanWrite) Heading.Text = "Edit event";
            Heading.HorizontalAlignment = HorizontalAlignment.Center;
            Heading.FontSize = 16;
            WhenText.Visibility = Visibility.Visible;
            calendar.ShowSchedule(summary => WhenText.Text = summary);
            ShowEventAction(calendar);
            calendar.SaveStateChanged += () => ShowEventAction(calendar);
            calendar.MoveRequested += draft => Move(calendar, draft);
        }
        SaveButton.Visibility = VisibleIf(form.CanWrite);
        DeleteButton.Visibility = VisibleIf(form.CanWrite && !form.IsNew);
        if (form is ContactForm contactForm)
        {
            EditorFrame.RowSpacing = form.IsNew ? 6 : 3;
            Actions.ColumnSpacing = 6;
            if (!form.IsNew && form.CanWrite)
            {
                // In the preview the contact's name is already the heading.
                void ShowHeading() => Heading.Visibility = VisibleIf(!contactForm.Previewing);
                contactForm.PreviewChanged += ShowHeading;
                ShowHeading();
                Heading.FontSize = 14;
                CloseButton.MinHeight = DeleteButton.MinHeight = SaveButton.MinHeight = 32;
                CloseButton.Padding = new Thickness(8, 0, 8, 0);
                DeleteButton.Style = (Style)Application.Current.Resources["QuietButton"];
                DeleteButton.Content = new Icon { Symbol = "trash-2", FontSize = 16 };
                DeleteButton.Padding = new Thickness(8, 0, 8, 0);
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(DeleteButton, "Delete");
                ToolTipService.SetToolTip(DeleteButton, "Delete");
                SaveButton.Padding = new Thickness(12, 0, 12, 0);
            }
            if (form.IsNew)
            {
                EditorFrame.Style = (Style)Resources["CalendarDialog"];
                EditorFrame.MaxWidth = 512;
                EditorFrame.Padding = new Thickness(16);
            }
        }
        if (form is TaskForm)
        {
            // Keep the commands in view even when enlarged text makes the fields scroll.
            EditorFrame.Style = (Style)Resources["CalendarDialog"];
            EditorFrame.CornerRadius = new CornerRadius(12);
            EditorFrame.Width = 512;
            EditorFrame.HorizontalAlignment = HorizontalAlignment.Center;
            EditorFrame.VerticalAlignment = VerticalAlignment.Center;
            EditorFrame.RowSpacing = 0;
            Actions.Padding = new Thickness(16, 8, 16, 8);
            Actions.MinHeight = 53;
            Actions.BorderThickness = new Thickness(0, 0, 0, 1);
            CloseButton.Content = "Close";
            if (!form.IsNew && form.CanWrite) Heading.Text = "Edit task";
            Heading.HorizontalAlignment = HorizontalAlignment.Center;
            Heading.FontSize = 14;
        }
        if (form is TaskExpansion row)
        {
            EditorFrame.RowSpacing = 0;
            Actions.Visibility = Visibility.Collapsed;
            row.AddCommands(Actions, CloseButton, DeleteButton, SaveButton);
        }
        // Nothing to say about a deletion: its editor shows what is stored.
        if (form is NoteForm note)
        {
            note.SaveDue += () => AutoSave(note);
            // The note body scrolls independently so its commands and title stay in view.
            EditorFrame.RowSpacing = 0;
            EditorScroll.VerticalScrollMode = ScrollMode.Disabled;
            EditorScroll.VerticalScrollBarVisibility = ScrollBarVisibility.Disabled;
            EditorScroll.VerticalContentAlignment = Fields.VerticalContentAlignment = VerticalAlignment.Stretch;
            Actions.Visibility = Visibility.Collapsed;
            CloseButton.Width = DeleteButton.Width = 40;
            CloseButton.Padding = DeleteButton.Padding = new Thickness(0);
            SaveButton.Content = "Done";
            ToolTipService.SetToolTip(SaveButton, "Save and close (Ctrl+S)");
            note.AddCommands(Actions, DeleteButton, SaveButton, CloseButton);
            DeleteButton.Content = new FontIcon { Glyph = "\uE712", FontSize = 16 };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(DeleteButton, "Note actions");
            ToolTipService.SetToolTip(DeleteButton, "Note actions");
            if (note.NeedsCopy) OfferCopy(note);
            else if (note.IsCut)
            {
                DeleteButton.Visibility = Visibility.Visible;
                Tell(InfoBarSeverity.Informational, "Read-only: this note has a character that this app cannot show.");
            }
        }
        else if (!form.IsNew && form.HasChanges(isKept: false))
        {
            Tell(InfoBarSeverity.Warning, "Your changes are not saved.", "Discard and reload", () => Reload(afterConflict: false));
        }
        var first = form.CanWrite ? form.FirstField : CloseButton;
        // Layout and reminder changes can load fields again while editing.
        // Only the first presentation should focus the title.
        if (focusFirst) first.Loaded += FocusFirst;
        void FocusFirst(object sender, RoutedEventArgs args)
        {
            first.Loaded -= FocusFirst;
            first.Focus(FocusState.Programmatic);
        }
    }

    internal LabelEditor? Labels => form.LabelInput;

    internal bool CanLeaveContact => form is ContactForm { PickingPhoto: false, FieldMenu: null } && !isBusy &&
        !Messages.IsAsking && !HasUnsavedText;

    internal void SetContactFavoriteBusy(bool busy) => SetBusy(busy);

    internal void KeepContactPosition(ItemEditor previous)
    {
        var offset = previous.EditorScroll.VerticalOffset;
        var focused = previous.XamlRoot is null ? null : FocusManager.GetFocusedElement(previous.XamlRoot);
        Control? target = ReferenceEquals(focused, previous.CloseButton) ? CloseButton :
            ReferenceEquals(focused, previous.SaveButton) ? SaveButton :
            ReferenceEquals(focused, previous.DeleteButton) ? DeleteButton :
            ReferenceEquals(focused, previous.form.FirstField) ? form.FirstField : null;
        if (target is null && focused is UIElement child)
        {
            // Selectable detail text may have focus but no corresponding row
            // after a refresh. Keep keyboard navigation inside the same card.
            for (DependencyObject? element = child; element is not null; element = VisualTreeHelper.GetParent(element))
            {
                if (element != previous) continue;
                target = form.FirstField;
                break;
            }
        }
        Loaded += Restore;
        void Restore(object sender, RoutedEventArgs args)
        {
            Loaded -= Restore;
            if (target is not null && !target.Focus(FocusState.Programmatic)) CloseButton.Focus(FocusState.Programmatic);
            EditorScroll.ChangeView(null, offset, null, true);
        }
    }

    internal bool ContactPreview => form is ContactForm { Previewing: true };
    internal bool CanRefreshContact => CanLeaveContact && (ContactPreview || !form.CanWrite);

    internal bool MatchesContact(ContactDetails details) =>
        form.Revision == details.Revision && form.CanWrite == details.CanWrite;

    internal void SetContactLocked(bool locked)
    {
        if (form is not ContactForm contact) return;
        contactLocked = locked;
        SaveButton.IsEnabled = DeleteButton.IsEnabled = !isBusy && !locked;
        if (Result.ActionButton is { } button) button.IsEnabled = !isBusy && !locked;
        if (!locked) return;
        contact.FieldMenu?.Hide();
        if (HasUnsavedText) contact.RevealFields();
    }

    // Fetching another version loses nothing that the user has not given up.
    internal bool IsSaving => isBusy && !isReloading;

    internal string Kind => form.Kind;

    internal bool HasUnsavedText => form.CanWrite && form.HasChanges(isKept: replaces is not null);

    private async void OnSave(object sender, RoutedEventArgs e)
    {
        if (Messages.IsAsking || SaveButton.Visibility != Visibility.Visible || !SaveButton.IsEnabled) return;
        if (form.Mistake is { } mistake)
        {
            if (form is ContactForm contact) contact.RevealFields();
            Tell(InfoBarSeverity.Error, mistake);
        }
        else if (form is NoteForm note)
        {
            if (!note.NeedsCopy && !note.IsNew && !HasUnsavedText) Closed?.Invoke();
            else if (await SaveNote(note, automatic: false) && !HasUnsavedText) Closed?.Invoke();
        }
        else if (form is TaskForm { Moving: true } task) await MoveTask(task);
        else form.Save(SaveButton, Submit);
    }

    private void OnDelete(object sender, RoutedEventArgs e)
    {
        if (contactLocked || form is TaskForm { Moving: true }) return;
        if (form is NoteForm note) ShowNoteActions(note);
        else form.Delete(DeleteButton, Submit);
    }

    internal void ShowTaskAction(TaskForm task)
    {
        SaveButton.Content = task.Moving ? "Move" : "Save";
        SaveButton.IsEnabled = !isBusy && (!task.Moving || (!sessionEnded && task.CanSubmitMove));
        DeleteButton.IsEnabled = !isBusy && !task.Moving;
    }

    private async Task MoveTask(TaskForm task)
    {
        if (isBusy || replaces is not null || sessionEnded || !task.CanSubmitMove) return;
        SetBusy(true);
        const string review = "Sync and review both task lists. Your edits are still here.";
        try
        {
            switch (await task.Move())
            {
                case MoveResult.Saved or MoveResult.CopyPending or MoveResult.RemovalPending or MoveResult.CheckBoth:
                    Closed?.Invoke();
                    return;
                case MoveResult.Conflict:
                    // A list rename or a new child does not change this task's revision.
                    Tell(InfoBarSeverity.Warning, "The task or destination changed. " + review,
                        "Discard and reload", () => Reload(afterConflict: false));
                    break;
                case MoveResult.Refused:
                    Tell(InfoBarSeverity.Error, "Task not moved. " + review);
                    break;
            }
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to review the move.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException error)
        {
            Tell(InfoBarSeverity.Error, Messages.For(error) + " " + review);
        }
        SetBusy(false);
        if (IsLoaded && SaveButton.IsEnabled) SaveButton.Focus(FocusState.Keyboard);
    }

    private void ShowEventAction(EventForm calendar)
    {
        SaveButton.Content = calendar.Moving ? "Move" : "Done";
        SaveButton.IsEnabled = !isBusy && calendar.HasTitle && (!calendar.Moving || calendar.CanSubmitMove);
        DeleteButton.IsEnabled = !isBusy && !calendar.Moving;
    }

    private async void Move(EventForm calendar, EventDraft draft)
    {
        if (isBusy || replaces is not null || !calendar.Moving) return;
        SetBusy(true);
        const string review = "Sync and review both calendars before trying again. Your edits are still here.";
        try
        {
            switch (await calendar.Move(draft))
            {
                case MoveResult.Saved or MoveResult.CopyPending or MoveResult.RemovalPending or MoveResult.CheckBoth:
                    Closed?.Invoke();
                    return;
                case MoveResult.Conflict:
                    TellConflict("The event or destination changed. " + review);
                    break;
                case MoveResult.Refused refused:
                    Tell(InfoBarSeverity.Error, refused.Reason == RefusalReason.RepeatDaysFixed
                        ? "The move was refused. Review the repeat days. " + review
                        : "The move was refused. " + review);
                    break;
                default:
                    Tell(InfoBarSeverity.Warning, "The move is unavailable. " + review);
                    break;
            }
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to review the move.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException error)
        {
            Tell(InfoBarSeverity.Error, error switch
            {
                CoreException.InvalidInput { detail: "unknown time zone" } =>
                    "This time zone is not recognized. Keep the schedule and reminders unchanged.",
                CoreException.Unsupported or CoreException.ReadOnly or CoreException.AccessUnconfirmed =>
                    "This event cannot be moved now. Select the original calendar to keep editing. " + review,
                _ => "The move could not be confirmed. Check both calendars after sync before making further changes.",
            });
        }
        SetBusy(false);
    }

    private async void Submit(Func<string?, Task<SaveResult>> call)
    {
        if (isBusy || contactLocked) return;
        SetBusy(true);
        try
        {
            switch (await call(replaces))
            {
                case SaveResult.Saved or SaveResult.Waiting:
                    Closed?.Invoke();
                    return;
                case SaveResult.Conflict when form is NoteForm note:
                    OfferCopy(note);
                    break;
                case SaveResult.Conflict when !form.IsNew:
                    TellConflict("This was changed elsewhere. Your changes are not saved.");
                    break;
                case SaveResult.Refused refused:
                    Tell(InfoBarSeverity.Error, Messages.NotSaved("The change", refused.Reason));
                    break;
                default:
                    Tell(InfoBarSeverity.Error, "The change was not saved.");
                    break;
            }
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to save.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException.InvalidInput error) when (form is EventForm && error.detail == "unknown time zone")
        {
            Tell(InfoBarSeverity.Error, form.IsNew
                ? "This time zone is not recognized. Choose another time zone to save the new event."
                : "This time zone is not recognized. Keep the schedule and reminders unchanged. For recurring events, edit the text for all events.");
        }
        catch (CoreException error) when (form is EventForm { Splitting: true }
            && error is CoreException.Unsupported or CoreException.InvalidInput)
        {
            Tell(InfoBarSeverity.Error, "This series cannot be split safely. Review your changes or choose another scope.");
        }
        catch (CoreException error)
        {
            Tell(InfoBarSeverity.Error, error is CoreException.InvalidInput ? form.InvalidText : Messages.For(error));
        }
        // The core may have found out on the way that the server has the kept draft.
        WaitingChange[]? waiting = null;
        try
        {
            if (replaces is not null) waiting = await core.WaitingChanges();
        }
        catch (CoreException)
        {
            // What was just said is enough.
        }
        SetBusy(false);
        if (waiting is not null) OnWaiting(waiting);
    }

    internal void OnTasksLoaded()
    {
        if (!isBusy && form is TaskForm task) task.RefreshMoves(force: true);
    }

    // Nothing is left to do for an entry that is gone. Text typed since then stays.
    internal void OnWaiting(IEnumerable<WaitingChange> waiting)
    {
        if (form is EventForm calendar) calendar.RefreshMoves();
        if (!isBusy && form is TaskForm task) task.RefreshMoves();
        if (form is NoteForm note)
        {
            RefreshNoteMoves();
            if (!isBusy && !note.NeedsCopy && note.QueuedId is { } id
                && waiting.Any(w => w.ChangeId == id && w.State is (WaitingState.Conflict or WaitingState.Refused)))
            {
                replaces = id;
                OfferCopy(note);
            }
            return;
        }
        if (isBusy || replaces is null || waiting.Any(change => change.ChangeId == replaces)) return;
        if (!HasUnsavedText)
        {
            Closed?.Invoke();
        }
        else if (form.IsNew)
        {
            // The server has it. Saving this once more would make a second one, and nobody can say here
            // which of those in the list it is.
            SaveButton.Visibility = Visibility.Collapsed;
            Tell(InfoBarSeverity.Warning, $"This {form.Kind} was saved already. Copy your changes, then open it again.");
        }
        else
        {
            replaces = null;
        }
    }

    // Something opened before the hosted service has answered, or after the session ended, is
    // read-only, so nothing was typed yet.
    internal async void OnAccessChanged()
    {
        if (contactLocked || form.CanWrite || replaces is not null || isLookingAgain) return;
        isLookingAgain = true;
        try
        {
            var stored = await form.ReadStored();
            if (!contactLocked && stored.CanWrite) Reopened?.Invoke(stored.Open());
        }
        catch (CoreException)
        {
            // It stays as it is.
        }
        isLookingAgain = false;
    }

    internal void OnSignedIn()
    {
        if (!sessionEnded) return;
        sessionEnded = false;
        Result.IsOpen = false;
    }

    private async void Reload(bool afterConflict)
    {
        if (isBusy || contactLocked) return;
        SetBusy(isReloading = true);
        try
        {
            var stored = await form.ReadStored();
            // The core fetches the other version only after it has reported the conflict. With the old
            // one the next save would conflict again.
            if (afterConflict && stored.Revision == form.Revision) await core.SyncNow();
            for (var wait = 0; afterConflict && stored.Revision == form.Revision && wait < 100; wait++)
            {
                await Task.Delay(100);
                stored = await form.ReadStored();
            }
            if (!afterConflict || stored.Revision != form.Revision)
            {
                await DiscardReplaced();
                Reopened?.Invoke(stored.Open());
                return;
            }
            TellConflict("The other version is not here yet. Try again.");
        }
        catch (CoreException.NotFound error)
        {
            Tell(InfoBarSeverity.Error, Messages.For(error));
        }
        catch (CoreException error)
        {
            if (afterConflict || form is not TaskForm) TellConflict(Messages.For(error));
            else Tell(InfoBarSeverity.Error, Messages.For(error), "Discard and reload", () => Reload(afterConflict: false));
        }
        SetBusy(isReloading = false);
    }

    private void TellConflict(string text) =>
        Tell(InfoBarSeverity.Warning, text, "Discard and reload", () => Reload(afterConflict: true));

    private async Task DiscardReplaced()
    {
        if (replaces is null) return;
        try
        {
            await core.DiscardChange(replaces);
        }
        catch (CoreException.NotFound)
        {
            // It is settled already.
        }
    }

    private void Tell(InfoBarSeverity severity, string text, string? action = null, Action? run = null)
    {
        moveNotice = false;
        Result.Severity = severity;
        Result.Message = text;
        Result.ActionButton = null;
        if (action is not null)
        {
            var button = new Button { Content = action };
            button.Click += (_, _) => run?.Invoke();
            Result.ActionButton = button;
        }
        Result.IsOpen = true;
    }

    private void SetBusy(bool busy)
    {
        isBusy = busy;
        Fields.IsEnabled = SaveButton.IsEnabled = DeleteButton.IsEnabled = CloseButton.IsEnabled = !busy;
        if (form is EventForm calendar) ShowEventAction(calendar);
        if (!busy && form is TaskForm task)
        {
            ShowTaskAction(task);
            task.RefreshMoves(force: true);
        }
        if (!busy && form is NoteForm) RefreshNoteMoves();
        if (Result.ActionButton is { } button) button.IsEnabled = !busy;
        if (contactLocked) SetContactLocked(true);
    }

    internal bool ChoosingNotebook { get; set; }

    private void OnEscape(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        if (ChoosingNotebook || Messages.IsAsking || form is EventForm { ZoneOpen: true } or NoteForm { NotebookOpen: true }
            or TaskForm { ListOpen: true }) return;
        args.Handled = true;
        if ((noteActions ?? (form as ContactForm)?.FieldMenu) is { } menu)
        {
            menu.Hide();
            return;
        }
        if (Labels?.DismissSuggestions() != true) Close();
    }

    private void OnClose(object sender, RoutedEventArgs e) => Close();

    private async void Close()
    {
        if (form is NoteForm note && !note.NeedsCopy && !note.MissingRevision && !BlockingNoteResult)
        {
            if (await FlushNote()) Closed?.Invoke();
            return;
        }
        if (isBusy) return;
        if (!HasUnsavedText || await Messages.Confirm(XamlRoot, "Discard changes?", null, "Discard", "Keep editing"))
        {
            Closed?.Invoke();
        }
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}
