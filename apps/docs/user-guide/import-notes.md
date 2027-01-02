# Import Markdown notes

In the web app, open **Settings → Import** and turn on **Import Markdown notes**. The switch starts off for each account in this browser.

1. Open **Notes** once if you have no notebook yet; this creates one. Then open **Settings → Import → Notes** and choose a notebook. Anyone who can read that notebook can read the notes you add.
2. Choose one or more UTF-8 `.md` files, or use **Choose folder** for an Obsidian vault. For a [SilentSuite export](./notes.md#export), unzip it first and choose one notebook folder at a time.
3. Check the titles and the list of files left out. For your own export, select **Restore SilentSuite export headers** to recover the original titles and modification dates and remove the export headers from the text. All selected files go into the one notebook you chose.
4. Select **Import notes**. If a title already exists in this notebook, choose how to handle matches for this import.

**Skip** keeps the existing notes, even if the files contain different text. It is selected each time. **Add copies** keeps both versions. **Update** replaces matching text. The importer skips updates if several notes or files have the same title or if a note has unsaved changes. Two new files with the same title become separate notes.

## What comes across

For example, `Travel/Plans.md` becomes a note titled **Travel/Plans**. The folder you picked is left out of the title. No notebooks are created. The file's modification date is used unless you restore a saved date.

Properties, tags, `[[links]]` and image references stay in the Markdown text. They don't become Obsidian features. Images and other attachments stay on your device. The preview lists skipped files, including hidden files and folders such as `.trash`, files over 512 KiB, and files the browser cannot read as UTF-8.

## If the import stops

A file that changes or disappears after preview may be left out. Check the list and choose that file again.

Keep the tab open. When you have a connection again, select **Resume**. If you closed the page, choose the files again with the same settings and review matching titles before continuing. Use **Skip** to avoid adding copies of notes already saved.

Free includes ten notes of your own. If the selection won't fit, choose fewer files. Notes in a notebook shared with you don't count towards your own ten.
