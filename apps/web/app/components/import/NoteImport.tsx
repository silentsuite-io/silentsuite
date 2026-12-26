'use client'

import { useEffect, useRef, useState } from 'react'
import { getCollection, isMarkdownNoteItem, listItems, noteFromEtebaseItem, savedRevisionOf } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { androidDomainCanWrite, captureAndroidNotesAccess } from '@/app/lib/android-presentation'
import { collectionPaused, useFreeSelection } from '@/app/lib/hosted-plan'
import { sortNotebooksForDisplay } from '@/app/lib/notebook-order'
import { listAllNotebookItems } from '@/app/lib/notes-export'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { getHeldNoteDraft, useNoteStore } from '@/app/stores/use-note-store'
import { canWriteNotebook, useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import FileDropZone from './FileDropZone'
import { useImportChoice } from './use-import-choice'

type Draft = { title: string; content: string }

// Only consume the exact fields written by noteFrontmatter. Other YAML belongs to the body.
async function readMarkdown(file: File): Promise<Draft> {
  if (!/\.md$/i.test(file.name)) throw new Error()
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  const header = /^---\r?\n(?:title: ("[^\r\n]*")\r?\n)?(?:modified: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\r?\n)?---\r?\n/.exec(text)
  if (header) {
    try {
      const title: string = header[1] ? JSON.parse(header[1]) : 'Untitled'
      return { title: title.trim() ? title : 'Untitled', content: text.slice(header[0].length) }
    } catch { /* Preserve unrecognized frontmatter verbatim. */ }
  }
  return { title: file.name.slice(0, -3).trim() || 'Untitled', content: text }
}

function writable(book: Notebook) {
  return book.visible && canWriteNotebook(book) && !collectionPaused(book.id)
}

// The displayed list can still be catching up with sync. Check the chosen notebook
// directly, and keep each match paired with the revision its text came from.
async function findMatches(notebookId: string, drafts: Draft[], current: () => boolean) {
  const { account } = useEtebaseStore.getState()
  const book = await getCollection(account, notebookId)
  if (!current() || book.uid !== notebookId || book.isDeleted || !canWriteNotebook(book)) throw new Error()
  const items = await listAllNotebookItems(token => listItems(account, book, token), current)
  const matches = new Map<Draft, { id: string; revision: string | null }>()
  const titles = new Set(drafts.map(draft => draft.title))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const item of items) {
    if (item.isDeleted) continue
    const meta = item.getMeta()
    if (!isMarkdownNoteItem(meta)) continue
    const { title } = noteFromEtebaseItem(item.uid, '', meta)
    if (!titles.has(title)) continue
    const raw = await item.getContent()
    if (!current()) throw new Error()
    const content = typeof raw === 'string' ? raw : decoder.decode(raw)
    for (const draft of drafts) {
      if (draft.title === title && draft.content === content) {
        matches.set(draft, { id: item.uid, revision: matches.has(draft) ? null : savedRevisionOf(item) })
      }
    }
  }
  return matches
}

export default function NoteImport() {
  const { ask, dialog } = useImportChoice('notes')
  const [epoch] = useState(getAccountEpoch)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const lists = useNotebookStore(s => s.lists)
  const active = useNotebookStore(s => s.activeListId)
  useFreeSelection(s => s.usage)
  const books = sortNotebooksForDisplay(lists.filter(writable), active)
  const [notebookId, setNotebookId] = useState('')
  const selected = books.some(book => book.id === notebookId)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [selection, setSelection] = useState(0)
  const loaded = useEtebaseStore(s => !!s.account && s.domainLoadState.notes === 'loaded')
  const canWrite = useAuthStore(s => s.canWrite())
  const paused = useNoteStore(s => s.editingPaused)
  const online = useSyncStore(s => s.isOnline)
  const ready = loaded && canWrite && !paused && online && androidDomainCanWrite('notes')
  const current = () => mounted.current && isCurrentAccountEpoch(epoch)

  function clear() {
    setDrafts([])
    setSelection(n => n + 1)
  }

  async function preview(files: File[]) {
    setBusy(true)
    setMessage('')
    setDrafts([])
    try {
      const parsed = await Promise.all(files.map(readMarkdown))
      if (current()) setDrafts(parsed)
    } catch {
      clear()
      setMessage('Choose readable UTF-8 Markdown (.md) files.')
    } finally {
      setBusy(false)
    }
  }

  async function runImport() {
    const access = captureAndroidNotesAccess('notes')
    const allowed = () => current() && access() && androidDomainCanWrite('notes')
      && useAuthStore.getState().canWrite() && useSyncStore.getState().isOnline
      && !useNoteStore.getState().editingPaused && useEtebaseStore.getState().domainLoadState.notes === 'loaded'
      && useNotebookStore.getState().lists.some(book => book.id === notebookId && writable(book))
    if (busy || !allowed()) return
    setBusy(true)
    setMessage('')
    let saved = 0
    let skipped = 0
    try {
      const matches = await findMatches(notebookId, drafts, allowed)
      if (!allowed()) throw new Error()
      const choice = matches.size ? await ask(matches.size) : 'add'
      if (!choice) return
      const updated = new Set<string>()
      for (const draft of drafts) {
        if (!allowed()) throw new Error()
        const match = matches.get(draft)
        if (match && (choice === 'skip' || updated.has(match.id))) {
          skipped++
          continue
        }
        const store = useNoteStore.getState()
        if (match && choice === 'update') {
          const { id, revision } = match
          const row = store.notes.find(note => note.id === id)
          if (!revision || !row || row.revision !== revision || row.notebookId !== notebookId
            || row.title !== draft.title || row.content !== draft.content || getHeldNoteDraft(id)
            || store.closingNoteIds.includes(id) || !store.canWriteNote(row)) throw new Error()
          let queued = false
          const ok = await store.updateNote(id, draft, {
            base: { ...draft, revision },
            onQueued: () => { queued = true },
          })
          if (!ok || queued) throw new Error()
          updated.add(id)
        } else {
          await store.createNote({ ...draft, notebookId })
        }
        saved++
      }
      if (current()) {
        clear()
        setMessage(`Imported ${saved} of ${drafts.length} ${drafts.length === 1 ? 'note' : 'notes'}. Skipped ${skipped}.`)
      }
    } catch {
      if (current()) {
        if (saved + skipped > 0) setSelection(n => n + 1)
        setDrafts(drafts.slice(saved + skipped))
        setMessage(`Import stopped. Saved ${saved}, skipped ${skipped}. Sync and check your notebook before retrying the remaining notes.`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 text-sm">
      {dialog}
      <p className="text-xs text-[rgb(var(--muted))]">Choose Markdown files or unzip a Notes export first. Matches have the same title and text in this notebook.</p>
      <label className="block">
        Import into notebook
        <select className="mt-1 block w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-2"
          value={selected ? notebookId : ''}
          disabled={busy || !ready} onChange={event => setNotebookId(event.target.value)}>
          <option value="">Choose a notebook</option>
          {books.map(book => <option key={book.id} value={book.id}>{book.name}</option>)}
        </select>
      </label>
      {(!ready || !books.length) && <p role="status">Connect and sync a writable notebook to import notes.</p>}
      <FileDropZone key={selection} accept=".md" onFiles={preview} disabled={busy || !ready || !books.length} />
      {drafts.length > 0 && <>
        <ul className="max-h-60 overflow-y-auto">{drafts.map((draft, i) => <li className="truncate" key={i}>{draft.title}</li>)}</ul>
        <div className="flex items-center gap-3">
          <button type="button" disabled={busy || !ready || !selected} onClick={runImport}
            className="rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 font-medium text-white disabled:opacity-50">
            {busy ? 'Importing…' : `Import ${drafts.length} ${drafts.length === 1 ? 'note' : 'notes'}`}
          </button>
          <button type="button" disabled={busy} onClick={() => { clear(); setMessage('') }}>Cancel</button>
        </div>
      </>}
      {message && <p role="status">{message}</p>}
    </div>
  )
}
