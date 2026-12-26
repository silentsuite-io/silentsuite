// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class NoteForm : EditorForm
{
    private readonly CoreClient core;
    private readonly Collection[] books;
    private readonly NoteDetails? opened;
    private readonly NoteDraft shown;
    private readonly TextField title;
    private readonly TextField body;

    internal NoteForm(CoreClient core, Collection[] books, NoteDetails? opened, NoteDraft draft)
    {
        this.core = core;
        this.books = books;
        this.opened = opened;
        shown = draft;
        InitializeComponent();
        title = new TextField(TitleBox, draft.Title);
        body = new TextField(BodyBox, draft.Text);
        Notebook.Fill("Notebook", books, draft.NotebookId, IsNew);
        TitleBox.IsReadOnly = BodyBox.IsReadOnly = !CanWrite;
    }

    internal override string Kind => "note";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => opened?.CanWrite ?? books.Any(b => b.CanWrite);
    internal override string? Revision => opened?.Revision;
    internal override Control FirstField => TitleBox;
    internal override string? Mistake => Notebook.Id is null ? "Choose a notebook." : null;

    private NoteDraft Read() => new(Notebook.Id ?? shown.NotebookId, title.Value, body.Value);

    internal override bool HasChanges(bool isKept) => Read() != (isKept ? shown : opened?.Draft ?? shown);

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        // ItemEditor disables the fields for this entire request and stays open on failure.
        var draft = Read();
        submit(async replaces =>
        {
            var answer = opened is null ? await core.CreateNote(draft, replaces)
                : await core.UpdateNote(opened.NoteId, opened.Revision, draft, replaces);
            return answer.Result;
        });
    }

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit) =>
        ConfirmDelete(at, () => submit(replaces => core.DeleteNote(opened!.NoteId, opened.Revision, replaces)));

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.NoteDetails(opened!.NoteId);
        return new StoredItem(stored.Revision, stored.CanWrite, () => new NoteForm(core, books, stored, stored.Draft));
    }
}
