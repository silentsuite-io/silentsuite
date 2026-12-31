'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useMemo, useRef, useState } from 'react'
import { NotebookPen } from 'lucide-react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { collectionPaused } from '@/app/lib/hosted-plan'
import { canWriteNotebook, useNotebookStore } from '@/app/stores/use-notebook-store'
import { useImportChoice } from './use-import-choice'
import type { notebookImport } from './note-import'
import { scanMarkdown, type Exclusion } from './markdown-files'
import FileDropZone from './FileDropZone'

type Session = ReturnType<typeof notebookImport>
type Preview = Awaited<ReturnType<typeof scanMarkdown>> & Awaited<ReturnType<Session['inspect']>> & { session: Session }
const button = 'rounded-lg border border-[rgb(var(--border))] px-4 py-2 font-medium disabled:opacity-50'

export default function NoteImport() {
  const t = useTranslations('ImportNotes')
  const lists = useNotebookStore(s => s.lists).filter(n => canWriteNotebook(n) && !collectionPaused(n.id))
  const [id, setId] = useState('')
  const target = id || (lists.length === 1 ? lists[0]?.id : '')
  const folder = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<File[]>([])
  const [restore, setRestore] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [saved, setSaved] = useState(0)
  const [done, setDone] = useState(false)
  const [skipped, setSkipped] = useState<Exclusion[]>([])
  const resume = useRef<ReturnType<Session['start']> | null>(null)
  const mounted = useRef(false)
  const epoch = useRef(getAccountEpoch()).current
  const current = () => mounted.current && isCurrentAccountEpoch(epoch)
  const { ask, dialog } = useImportChoice('notes')
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function select(selection: File[], exported = false) {
    if (busy || !target || !current()) return
    setId(target)
    setFiles(selection)
    setRestore(exported)
    setPreview(undefined)
    setMessage(t('checking'))
    setBusy(true)
    try {
      const { notebookImport } = await import('./note-import')
      if (!current()) return
      const session = notebookImport(target, current)
      const scan = await scanMarkdown(selection, exported, current)
      const info = await session.inspect()
      if (!current()) return
      setPreview({ ...scan, ...info, session })
      setMessage('')
    } catch {
      if (current()) setMessage(t('checkFailed'))
    } finally { if (current()) setBusy(false) }
  }

  async function save() {
    if (busy || !preview || !current()) return
    setBusy(true)
    setMessage('')
    try {
      if (!resume.current) {
        const { rows, existing, available, session } = preview
        const matches = rows.filter(r => existing.has(r.title.normalize())).length
        const choice = matches ? await ask(matches, t('uniqueOnly')) : 'skip'
        if (!choice || !current()) return
        const { planNotes } = await import('./note-import')
        if (!current()) return
        const plan = planNotes(rows, existing, choice)
        if (plan.jobs.filter(j => !j.match).length > available) {
          setMessage(t('tooMany'))
          return
        }
        const run = session.start(plan.jobs, plan.skipped)
        resume.current = async progress => {
          try { await run(progress) } finally { if (current()) setSkipped([...plan.skipped]) }
        }
      }
      await resume.current(setSaved)
      if (current()) setDone(true)
    } catch (error) {
      if (!current()) return
      if (error instanceof Error && ('reason' in error && error.reason === 'note-limit' || error.name === 'PermissionDeniedError')) {
        setMessage(t('stopped'))
        setDone(true)
      } else setMessage(t('paused'))
    } finally { if (current()) setBusy(false) }
  }

  const titles = useMemo(() => preview && (
    <ul className="max-h-48 overflow-auto break-words">{preview.rows.map((r, i) =>
      <li key={i}><bdi>{r.path}</bdi> → <bdi>{r.title}</bdi>{preview.existing.has(r.title.normalize()) && t('existingTitle')}</li>)}</ul>
  ), [preview, t])
  const left = [...(preview?.excluded ?? []), ...skipped]
  return <>
    <hr className="border-[rgb(var(--border))]" />
    <section className="space-y-3 text-sm text-[rgb(var(--foreground))]">
      <h3 className="flex items-center gap-2 font-medium"><NotebookPen className="h-5 w-5 text-emerald-400" />{t('title')}</h3>
      <label className="block">{t('notebook')}
        <select className="mt-1 block w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-2"
          disabled={!!files.length} value={target} onChange={e => setId(e.target.value)}>
          <option value="">{lists.length ? t('choose') : t('createFirst')}</option>
          {lists.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
        </select>
      </label>
      {!files.length && <>
        <FileDropZone accept=".md" disabled={!target} onFiles={selection => void select(selection)} />
        <input hidden type="file" multiple ref={folder} {...{ webkitdirectory: '' }}
          onChange={e => { if (e.target.files?.length) void select(Array.from(e.target.files)) }} />
        <button type="button" className={button} disabled={!target} onClick={() => folder.current?.click()}>{t('folder')}</button>
      </>}
      {preview && !done && <>
        <p className="font-medium">{t('files', { count: preview.rows.length, excluded: preview.excluded.length })}</p>
        <p className="text-[rgb(var(--muted))]">{t('hint')}</p>
        {preview.headers > 0 && <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" disabled={busy || !!resume.current} checked={restore}
            onChange={e => void select(files, e.target.checked)} />
          {t('restore', { count: preview.headers })}
        </label>}
        {Number.isFinite(preview.available) && <p>{t('room', { count: preview.available })}</p>}
        <details><summary className="cursor-pointer">{t('review')}</summary>
          {titles}
        </details>
      </>}
      {!!left.length && <details open={left.length <= 5}><summary className="cursor-pointer">{t('leftOut', { count: left.length })}</summary>
        <ul className="max-h-48 overflow-auto break-words text-[rgb(var(--muted))]">{left.map((r, i) =>
          <li key={i}><bdi>{r.path}</bdi> — {t(r.reason)}</li>)}</ul>
      </details>}
      <div role="status">{resume.current && <p>{t('saved', { count: saved })}</p>}{message}</div>
      {!!files.length && !busy && <div className="flex flex-wrap gap-2">
        {!done && (!preview || preview.rows.length > 0) && <button type="button" className={button + ' bg-[rgb(var(--primary-strong))] text-white'}
          onClick={() => preview ? void save() : void select(files, restore)}>
          {!preview ? t('retry') : resume.current ? t('resume') : t('import')}
        </button>}
        <button type="button" className={button} onClick={() => {
          resume.current = null
          setFiles([]); setPreview(undefined); setMessage(''); setSkipped([]); setSaved(0); setDone(false)
        }}>{done ? t('done') : t('cancel')}</button>
      </div>}
      {dialog}
    </section>
  </>
}
