// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ItemEditor
{
    internal void ResetNotePreview()
    {
        if (form is NoteForm note) note.ResetPreview();
    }

    private Task<bool>? savingNote;

    private MenuFlyout? noteActions;
    private bool BlockingNoteResult => Result.IsOpen && !moveNotice;

    private void ShowNoteActions(NoteForm note)
    {
        if (noteActions is not null || Messages.IsAsking || isBusy || sessionEnded) return;
        static Style MenuStyle(string key) => (Style)Application.Current.Resources[key];
        var menu = new MenuFlyout { MenuFlyoutPresenterStyle = MenuStyle("ListMenu") };
        var save = new MenuItem { Text = "Save", Symbol = "check", Style = MenuStyle("SmallMenuItem") };
        save.Click += (sender, args) =>
        {
            if (IsLoaded && !sessionEnded && !note.NeedsCopy && !note.MissingRevision) OnSave(sender, args);
        };
        var delete = new MenuItem { Text = "Delete note", Symbol = "trash-2", Style = MenuStyle("DangerMenuItem") };
        delete.Click += async (_, _) =>
        {
            if (!IsLoaded || Messages.IsAsking) return;
            var confirmed = await Messages.Confirm(XamlRoot, "Delete note?",
                $"Delete {Messages.Quoted(note.DisplayTitle)}? This cannot be undone.", "Delete note");
            if (!confirmed)
            {
                if (savingNote is { } pending) await pending;
                if (IsLoaded) DeleteButton.Focus(FocusState.Keyboard);
                return;
            }

            // The debounce may finish while either popup is open. Flush this editor's
            // edits, then delete only the revision it actually saved, never a fresh read.
            if (!IsLoaded) return;
            if (await FlushNote() && IsLoaded && !sessionEnded && !note.NeedsCopy
                && !note.MissingRevision && note.Revision is not null)
                note.Delete(DeleteButton, Submit);
            else if (IsLoaded && !BlockingNoteResult)
                Tell(InfoBarSeverity.Warning, "The note could not be deleted. Review your edits and try again.");
        };
        if (note.CanWrite) menu.Items.Add(save);
        if (note.CanWrite && notePage is { IsDemo: false, TaskSession: SessionState.SignedIn { Hosted: false } } page &&
            note.Stored is not null && replaces is null && !note.NeedsCopy)
        {
            var link = new MenuItem
            {
                Text = page.Translate("Link contacts…"), Style = MenuStyle("SmallMenuItem"),
                IsEnabled = page.CanPickContacts,
            };
            link.Click += (_, _) =>
            {
                if (IsLoaded && page.Notes.InlineEditor == this) page.PickContacts();
            };
            menu.Items.Add(link);
        }
        menu.Items.Add(delete);
        MenuItem.EnableNavigation(menu, DeleteButton);
        menu.Closed += (_, _) => noteActions = null;
        noteActions = menu;
        menu.ShowAt(DeleteButton, new FlyoutShowOptions { Placement = FlyoutPlacementMode.BottomEdgeAlignedRight });
    }

    private async void AutoSave(NoteForm note)
    {
        if (isBusy || note.NeedsCopy || note.MissingRevision || !note.CanWrite || sessionEnded) return;
        savingNote = SaveNote(note, automatic: true);
        await savingNote;
        savingNote = null;
    }

    // Leaving the editor is allowed only after the last edit, including typing during a save.
    internal async Task<bool> FlushNote()
    {
        if (form is not NoteForm note) return true;
        if (savingNote is { } pending && !await pending) return false;
        if (isBusy) return false;
        if (!HasUnsavedText) return true;
        if (note.NeedsCopy || note.MissingRevision || sessionEnded || BlockingNoteResult) return false;
        return await SaveNote(note, automatic: false) && !HasUnsavedText;
    }

    private void OfferCopy(NoteForm note)
    {
        note.Conflict();
        SaveButton.Content = "Save as a copy";
        DeleteButton.Visibility = Visibility.Collapsed;
        Tell(InfoBarSeverity.Warning, "This note could not be saved over the stored version. Your text is still here.");
    }

    private async Task<bool> SaveNote(NoteForm note, bool automatic, bool forMove = false)
    {
        if ((isBusy && !forMove) || note.MissingRevision || !note.CanWrite || (automatic && note.NeedsCopy)) return false;
        if (note.Mistake is { } mistake)
        {
            Tell(InfoBarSeverity.Error, mistake);
            return false;
        }
        // Explicit saves (including copies) lock the fields. Autosaves only lock competing commands.
        isBusy = true;
        SaveButton.IsEnabled = DeleteButton.IsEnabled = false;
        if (!automatic) Fields.IsEnabled = false;
        try
        {
            var creating = note.IsNew || note.NeedsCopy;
            switch (await note.Write(replaces))
            {
                case SaveResult.Saved or SaveResult.Waiting:
                    if (creating && note.Stored is { } saved && note.PreviewPage is { } page
                        && page.Notes.InlineEditor == this && IsLoaded && !page.IsLocked
                        && page.Notes.Collections.FirstOrDefault(b => b.Id == saved.Draft.NotebookId) is { } book)
                        page.Notes.RevealBook(book);
                    replaces = null;
                    Result.IsOpen = false;
                    Heading.Text = "Note";
                    if (note.MissingRevision)
                    {
                        SaveButton.Visibility = DeleteButton.Visibility = Visibility.Collapsed;
                        Tell(InfoBarSeverity.Warning, "Saved. Copy any later text before reopening this note.");
                    }
                    else
                    {
                        DeleteButton.Visibility = Visibility.Visible;
                        if (HasUnsavedText) note.ResumeSave();
                    }
                    return true;
                case SaveResult.Conflict:
                    OfferCopy(note);
                    break;
                case SaveResult.Refused refused:
                    Tell(InfoBarSeverity.Error, Messages.NotSaved("The change", refused.Reason));
                    break;
            }
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to save.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException.NotFound)
        {
            OfferCopy(note);
        }
        catch (CoreException error)
        {
            Tell(InfoBarSeverity.Error, Messages.For(error));
        }
        finally
        {
            if (!forMove)
            {
                SetBusy(false);
                notePage?.RefreshNoteLinks();
            }
        }
        note.StopSave();
        return false;
    }
}
