// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ItemEditor
{
    private MainPage? notePage;
    private SessionState? noteOwner;
    private Collection[]? checkedBooks;
    private int bookRequest;

    internal void ConnectNote(MainPage page)
    {
        if (form is not NoteForm note || note.NeedsCopy) return;
        notePage = page;
        noteOwner = page.TaskSession;
        note.EnableMoves();
        note.MoveRequested += id => MoveNote(note, page, id);
        Loaded += (_, _) => RefreshNoteMoves();
    }

    private bool CanMoveNote(NoteForm note, bool allowSyncing = false) =>
        IsLoaded && !sessionEnded && replaces is null && !note.NeedsCopy && !note.MissingRevision
        && note.QueuedId is null && note.Stored is { } stored && noteOwner is not null
        && notePage is not null && notePage.CanMoveNote(noteOwner, stored, allowSyncing) && notePage.Notes.InlineEditor == this;

    private async Task<bool> OwnsNotebook(string id)
    {
        var controls = await core.ListControls(id);
        return controls.CanEdit && controls.DeleteBlock is null;
    }

    internal async void RefreshNoteMoves()
    {
        if (isBusy || !IsLoaded || notePage is null || form is not NoteForm note
            || note.NeedsCopy || note.Stored is not { } stored) return;
        var books = CanMoveNote(note) ? notePage.Notes.Collections : null;
        if (books is not null && ReferenceEquals(checkedBooks, books)) return;
        var request = ++bookRequest;
        checkedBooks = books;
        var source = stored.Draft.NotebookId;
        var sourceBook = notePage.Notes.Collections.FirstOrDefault(b => b.Id == source);
        var choices = new List<Collection>();
        if (sourceBook is not null) choices.Add(sourceBook);
        // Preserve the proposed destination through a routine sync, but recheck
        // ownership on both notebooks before enabling the command again.
        if (books is null && CanMoveNote(note, allowSyncing: true) && note.Destination is { } target
            && sourceBook is { CanWrite: true }
            && notePage.Notes.Collections.Any(b => b.Id == target && b.CanWrite))
        {
            note.PauseMoves();
            return;
        }
        if (books is not null && sourceBook is { CanWrite: true })
        {
            try
            {
                if (await OwnsNotebook(source))
                {
                    foreach (var book in books)
                    {
                        if (request != bookRequest) return;
                        if (!CanMoveNote(note)) break;
                        if (book.Id != source && book.CanWrite && await OwnsNotebook(book.Id)) choices.Add(book);
                    }
                }
            }
            catch (CoreException)
            {
                choices = [sourceBook];
            }
        }
        if (!IsLoaded || request != bookRequest || note.NeedsCopy) return;
        if (isBusy || (books is not null && !CanMoveNote(note)))
        {
            checkedBooks = null;
            if (!isBusy) RefreshNoteMoves();
            return;
        }
        note.ShowDestinations([.. choices]);
    }

    // A move failure says nothing about saving text in the original notebook.
    private bool moveNotice;
    private void TellMove(InfoBarSeverity severity, string text)
    {
        Tell(severity, text);
        moveNotice = true;
    }

    private async void MoveNote(NoteForm note, MainPage page, string target)
    {
        if (isBusy || Messages.IsAsking || note.Stored is not { } original || noteActions is not null) return;
        const string review = "Sync and review both notebooks before trying again.";
        var source = original.Draft.NotebookId;
        var shown = page.Notes.Collections.Select(b => new ItemList(b.Id, b.Name, b.Hex, b.CanWrite)).ToArray();
        var names = ImportReader.DestinationNames(shown);
        bool Ready() => CanMoveNote(note) && note.Destination == target && source != target;
        if (!Ready() || !names.ContainsKey(source) || !names.ContainsKey(target))
        {
            TellMove(InfoBarSeverity.Warning, "The move is unavailable. " + review);
            RefreshNoteMoves();
            note.FocusMove();
            return;
        }

        // Keep navigation and typing locked continuously across confirmation, save and move.
        SetBusy(true);
        var attemptedSave = false;
        try
        {
            var question = $"Move {Messages.Quoted(note.DisplayTitle)} from {Messages.Quoted(names[source])} to {Messages.Quoted(names[target])}?";
            if (!await Messages.Confirm(XamlRoot, "Move note?", question, "Move note"))
                return;
            if (!Ready() || note.Stored != original)
            {
                TellMove(InfoBarSeverity.Warning, "The note or destination changed. " + review);
                return;
            }
            attemptedSave = HasUnsavedText;
            if (attemptedSave && !await SaveNote(note, automatic: false, forMove: true)) return;
            if (note.MissingRevision || note.NeedsCopy) return;
            if (HasUnsavedText || !Ready() || note.Stored is not { } current || current.NoteId != original.NoteId
                || current.Draft.NotebookId != source)
            {
                TellMove(InfoBarSeverity.Warning, "The note was not moved. " + review);
                return;
            }
            var live = await core.Notebooks();
            foreach (var id in new[] { source, target })
            {
                var before = shown.First(b => b.Id == id);
                if (!live.Any(b => b.Id == id && b.CanWrite && b.Name == before.Name && b.Color == before.Color)
                    || !await OwnsNotebook(id))
                {
                    TellMove(InfoBarSeverity.Warning, "A notebook changed. " + review);
                    return;
                }
            }
            if (await core.SyncStatus() is not { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                    CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) }
                || await core.SessionState() != noteOwner || !Ready() || note.Stored != current || HasUnsavedText)
            {
                TellMove(InfoBarSeverity.Warning, "The note was not moved. " + review);
                return;
            }

            var move = await core.MoveNote(current.NoteId, current.Revision, target);
            var result = move.Outcome;
            if (result is MoveResult.Saved saved)
            {
                if (!move.LinksConfirmed)
                    page.ShowMoveWarning(page.Translate("Note moved. Check the contact links after syncing. Do not repeat the move."));
                page.Notes.AfterMove(saved.ItemId, target, noteOwner!);
                Closed?.Invoke();
                return;
            }
            var warning = result switch
            {
                MoveResult.CopyPending => "The original stays. The copy may still arrive.",
                MoveResult.RemovalPending => "The copy was confirmed. Removal of the original is pending.",
                MoveResult.CheckBoth => "The copy was confirmed. Removal of the original could not be confirmed.",
                _ => null,
            };
            if (warning is not null)
            {
                if (!move.LinksConfirmed) warning += " " + page.Translate("Check the contact links after syncing.");
                page.ShowMoveWarning(warning + " Check both notebooks after sync. Do not repeat the move.");
                Closed?.Invoke();
                return;
            }
            TellMove(InfoBarSeverity.Warning, (result is MoveResult.Conflict
                ? "The note or destination changed. " : "The move was refused. ") + review);
        }
        catch (CoreException.SessionEnded)
        {
            sessionEnded = true;
            Tell(InfoBarSeverity.Warning, "Your session ended. Sign in to review the move.", "Sign in",
                () => SignInRequested?.Invoke());
        }
        catch (CoreException error)
        {
            TellMove(InfoBarSeverity.Error, Messages.For(error) + " " + review);
        }
        finally
        {
            SetBusy(false);
            if (IsLoaded && page.Notes.InlineEditor == this)
            {
                if (!attemptedSave && HasUnsavedText) note.ResumeSave();
                note.FocusMove();
            }
        }
    }
}
