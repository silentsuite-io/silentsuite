import * as core from '@silentsuite/core'
import { collectionPaused } from '@/app/lib/hosted-plan'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { readOutstanding, ReplayNotConfirmedError } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { commitNewNotes, nextItemPageStoken, remainingNotePlaces, useEtebaseStore, withFileImportTimeout as bounded } from '@/app/stores/use-etebase-store'
import { getHeldNoteDraft, getNoteObligation, hasUnsavedNoteText, isNoteSaveClosing, useNoteStore } from '@/app/stores/use-note-store'
import { canWriteNotebook } from '@/app/stores/use-notebook-store'
import { readBody, type MarkdownFile, type Exclusion } from './markdown-files'
import type { ImportChoice } from './use-import-choice'

type Match = { uid: string; etag: string }
type Job = { row: MarkdownFile; match?: Match }
type Prepared = { job: Job; item: any; content: string }

export function planNotes(rows: MarkdownFile[], existing: Map<string, Match[]>, choice: ImportChoice) {
  const counts = new Map<string, number>()
  for (const { title } of rows) counts.set(title.normalize(), (counts.get(title.normalize()) ?? 0) + 1)
  const skipped: Exclusion[] = []
  const jobs: Job[] = []
  for (const row of rows) {
    const key = row.title.normalize()
    const matches = existing.get(key)
    if (!matches || choice === 'add') jobs.push({ row })
    else if (choice === 'skip') skipped.push({ path: row.path, reason: 'Already exists' })
    else if (matches.length !== 1 || counts.get(key) !== 1) skipped.push({ path: row.path, reason: 'Ambiguous title' })
    else jobs.push({ row, match: matches[0] })
  }
  return { jobs, skipped }
}

export function notebookImport(id: string, current: () => boolean) {
  const state = useEtebaseStore.getState
  const { account } = state()
  const guard = captureOfflineQueueAccountGuard(state(), 'notes')
  function check() {
    if (!guard || !current() || !account || !useAuthStore.getState().canWrite() || collectionPaused(id)
      || !state().collections.notes.some((n: any) => n.uid === id && !n.isDeleted && canWriteNotebook(n))) throw new Error('Notebook unavailable')
    assertOfflineQueueAccountGuard(guard, state())
  }
  async function notebook() {
    check()
    const fresh = await bounded(core.getCollection(account, id))
    check()
    if (fresh.uid !== id || fresh.isDeleted || !canWriteNotebook(fresh)) throw new Error('Notebook unavailable')
    return fresh
  }
  async function places() {
    check()
    if (useAuthStore.getState().hostedPlan !== 'free') return Infinity
    const available = await remainingNotePlaces(id, guard!)
    if (available < 0) throw new Error('Waiting for Notes')
    return available
  }
  async function inspect() {
    const fresh = await notebook()
    const manager = account.getCollectionManager().getItemManager(fresh)
    const byId = new Map<string, any>()
    const next = nextItemPageStoken()
    let stoken: string | undefined
    for (;;) {
      const page = await bounded<any>(manager.list({ stoken }))
      check()
      for (const item of page.data) byId.set(item.uid, item)
      if (page.done) break
      stoken = next(page)
    }
    const existing = new Map<string, Match[]>()
    for (const item of byId.values()) {
      if (item.isDeleted) continue
      const meta = item.getMeta()
      if (!core.isMarkdownNoteItem(meta)) continue
      const key = core.noteFromEtebaseItem(item.uid, '', meta, id).title.normalize()
      const list = existing.get(key) ?? []
      list.push({ uid: item.uid, etag: item.etag })
      existing.set(key, list)
    }
    return { existing, available: await places() }
  }

  function editable(match: Match) {
    const store = useNoteStore.getState()
    const note = store.notes.find(n => n.id === match.uid && n.notebookId === id)
    return note && note.revision === match.etag && store.canWriteNote(note)
      && !hasUnsavedNoteText(match.uid) && !getHeldNoteDraft(match.uid)
      && !getNoteObligation(match.uid) && !isNoteSaveClosing(match.uid)
  }

  // Pending items keep their original UID and revision across a lost acknowledgement.
  // Never send an import to the editor's offline queue.
  function start(jobs: Job[], skipped: Exclusion[]) {
    let index = 0
    let saved = 0
    let pending: Prepared[] = []
    return async (progress: (count: number) => void) => {
      check()
      const engine = state().syncEngine
      engine?.pause()
      try {
        upload: while (index < jobs.length) {
          const fresh = await notebook()
          const manager = account.getCollectionManager().getItemManager(fresh)
          const match = jobs[index]!.match
          let confirmed = false
          if (pending.length) {
            const found = await bounded(core.fetchItemFresh(account, fresh, pending[0]!.item.uid))
            check()
            // The transaction commits all rows together. Never replay a changed revision.
            confirmed = found?.etag === pending[0]!.item.etag
            if (confirmed) {
              // A timed-out SDK call may never mark its local objects saved. Publish
              // only the revisions the server still has, including after a later edit.
              const replies = await Promise.all(pending.map((p, i) => i
                ? bounded(core.fetchItemFresh(account, fresh, p.item.uid)) : found))
              check()
              pending.forEach((p, i) => { p.item = replies[i]?.etag === p.item.etag ? replies[i] : null })
            } else if (match ? !found || found.isDeleted || found.etag !== match.etag : !!found) {
              for (const p of pending) skipped.push({ path: p.job.row.path, reason: 'Changed since upload' })
              index += pending.length
              pending = []
              continue
            }
          }
          if (!pending.length) {
            const batch: Prepared[] = []
            for (const job of jobs.slice(index, index + 10)) {
              if (batch.length && (match || job.match)) break
              let content: string
              try {
                content = await readBody(job.row)
              } catch {
                // Commit the readable prefix first. On resume the failed file
                // is then at the cursor, so it is counted exactly once.
                if (batch.length) break
                skipped.push({ path: job.row.path, reason: 'File changed or unavailable' })
                index++
                continue upload
              }
              check()
              const meta = core.noteToItemMeta({ title: job.row.title, updated_at: new Date(job.row.modified) })
              if (match) {
                const source = await bounded(core.fetchItemFresh(account, fresh, match.uid))
                if (!source || source.isDeleted || source.etag !== match.etag || !editable(match)) break
                const item = (source as any)._clone()
                item.encryptedItem.lastEtag = match.etag
                await item.setMeta({ ...source.getMeta(), ...meta })
                await item.setContent(content)
                batch.push({ job, item, content })
              } else batch.push({ job, item: await manager.create(meta, content), content })
            }
            pending = batch
          }
          if (!confirmed && match) {
            const waiting = await readOutstanding({ collectionType: 'notes', itemUid: match.uid }, guard!)
            check()
            if (!pending.length || waiting.length || !editable(match)) {
              skipped.push({ path: jobs[index++]!.row.path, reason: 'Changed or unsaved' })
              pending = []
              continue
            }
          }
          if (!confirmed) {
            const items = pending.map(p => p.item)
            check()
            if (match) await bounded(manager.transaction(items, [fresh.item]))
            else {
              if (items.length > await places()) throw new ReplayNotConfirmedError('Free limit', 'note-limit')
              // A timed-out Free count must never submit a transaction later.
              let active = true
              try {
                await bounded(commitNewNotes(core, manager, fresh, items, () => {
                  if (!active) throw new Error('Import paused')
                  check()
                }))
              } finally { active = false }
            }
          }
          check()
          publish(id, pending)
          index += pending.length
          saved += pending.length
          pending = []
          progress(saved)
        }
      } finally {
        if (state().syncEngine === engine) engine?.resume()
      }
    }
  }
  return { inspect, start }
}

function publish(id: string, batch: Prepared[]) {
  const state = useEtebaseStore.getState()
  const itemCache = new Map(state.itemCache)
  const itemTypeMap = new Map(state.itemTypeMap)
  const itemCollectionMap = new Map(state.itemCollectionMap)
  const notes = new Map(useNoteStore.getState().notes.map(note => [note.id, note]))
  for (const { item, content, job } of batch) {
    if (!item) continue
    const shown = notes.get(item.uid)
    if (shown && shown.revision !== job.match?.etag) continue
    itemCache.set(item.uid, item)
    itemTypeMap.set(item.uid, 'notes')
    itemCollectionMap.set(item.uid, id)
    notes.set(item.uid, { ...core.noteFromEtebaseItem(item.uid, content, item.getMeta(), id), revision: core.savedRevisionOf(item) })
  }
  useEtebaseStore.setState({ itemCache, itemTypeMap, itemCollectionMap })
  useNoteStore.setState({ notes: [...notes.values()] })
}
