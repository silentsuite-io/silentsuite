// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ItemEditor
{
    private Task<bool>? savingNote;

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
        if (note.NeedsCopy || note.MissingRevision || sessionEnded || Result.IsOpen) return false;
        return await SaveNote(note, automatic: false) && !HasUnsavedText;
    }

    private void OfferCopy(NoteForm note)
    {
        note.Conflict();
        SaveButton.Content = "Save as a copy";
        DeleteButton.Visibility = Visibility.Collapsed;
        Tell(InfoBarSeverity.Warning, "This note could not be saved over the stored version. Your text is still here.");
    }

    private async Task<bool> SaveNote(NoteForm note, bool automatic)
    {
        if (isBusy || note.MissingRevision || !note.CanWrite || (automatic && note.NeedsCopy)) return false;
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
            switch (await note.Write(replaces))
            {
                case SaveResult.Saved or SaveResult.Waiting:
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
            SetBusy(false);
        }
        note.StopSave();
        return false;
    }
}
