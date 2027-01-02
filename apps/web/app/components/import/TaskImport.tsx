'use client'

import { useTranslations } from 'next-intl'
import { GuidePicker, useGuidePicker } from './GuidePicker'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useGoogleImportExperiment } from '@/app/lib/google-import/experiment'
import { GOOGLE_IMPORT_CLIENT_ID } from '@/app/lib/config'
import { isIOSStore } from '@/app/lib/ios-store'
import type { GoogleTaskList } from '@/app/lib/google-import/importer'
import GoogleImportButton from './GoogleImportButton'
import { providerImportEnabled } from './ProviderImportButton'
import { ChevronDown } from 'lucide-react'
import { itemKey } from '@silentsuite/core/utils/ical-parser'
import type { VTodo } from '@silentsuite/core/utils/ical-parser'
import FileDropZone from './FileDropZone'
import ImportPreview from './ImportPreview'
import { GuidedList, type Destination } from './GuidedList'
import ImportListSelector from './ImportListSelector'
import { MAX_IMPORT_FILE_MB, readImportText } from './read-import-text'
import { assignImportUids, hasUid, copyTask } from './import-identity'
import { useImportChoice } from './use-import-choice'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { taskToImportTask } from './import-mappers'
import { isKnownTimeZone, parseTodoistDate, taskFromVTodo, tasksFromFile, withTaskParent } from '@silentsuite/core'
import type { Task } from '@silentsuite/core'
import { useTaskStore, type TaskImportMatch } from '@/app/stores/use-task-store'
import { subtasksOn } from '@/app/lib/subtasks-on'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import type { ImportIncompleteError } from '@/app/lib/import-outcome'
import { importOutcome, startImportReport } from '@/app/lib/import-report'

function isImportIncomplete(err: unknown): err is ImportIncompleteError {
  return err instanceof Error && err.name === 'ImportIncompleteError'
}

interface TaskImportProps {
  source?: 'file' | 'account'
  guided?: boolean
  onImportComplete: (count: number) => void
  heading?: string
}

const PLATFORM_INSTRUCTIONS = [
  {
    name: 'Todoist',
    steps: 'todoist',
  },
  {
    name: 'Google Tasks',
    steps: 'googleTasks',
  },
  {
    name: 'other',
    steps: 'otherTasks',
  },
] as const

// A plain date can name one weekday and one month. Scan each word once,
// even for a long field with no separators.
function hasTodoistRepeat(date: string): boolean {
  let weekday = false
  let month = false
  for (const [word] of date.matchAll(/\p{L}{2,}/gu)) {
    if (!weekday && /^(mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?)$/i.test(word)) {
      weekday = true
    } else if (!month && /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)$/i.test(word)) {
      month = true
    } else {
      return true
    }
  }
  return false
}

/** Simple Todoist CSV parser (fallback — the core csv-parser is being built separately) */
function parseTodoistCsv(csv: string): { todo: VTodo; incomplete: boolean; parent?: number }[] {
  const lines = splitCSVRecords(csv)
  if (lines.length < 2) return []

  // Parse header
  const header = parseCSVLine(lines[0]!)
  const contentIdx = header.findIndex((h) => h.toUpperCase() === 'CONTENT')
  const descIdx = header.findIndex((h) => h.toUpperCase() === 'DESCRIPTION')
  const priorityIdx = header.findIndex((h) => h.toUpperCase() === 'PRIORITY')
  const dateIdx = header.findIndex((h) => h.toUpperCase() === 'DATE')
  const timezoneIdx = header.findIndex((h) => h.toUpperCase() === 'TIMEZONE')
  const typeIdx = header.findIndex((h) => h.toUpperCase() === 'TYPE')
  const durationIdx = header.findIndex((h) => h.toUpperCase() === 'DURATION')
  const deadlineIdx = header.findIndex((h) => h.toUpperCase() === 'DEADLINE')
  const indentIdx = header.findIndex((h) => h.toUpperCase() === 'INDENT')

  if (contentIdx === -1) return []

  const todos: { todo: VTodo; incomplete: boolean; parent?: number }[] = []
  let commented: VTodo | undefined
  // The task above and those it is indented under, outermost first.
  let above: { indent: number; position: number }[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue

    const cols = parseCSVLine(line)
    const content = cols[contentIdx] ?? ''
    // Skip section headers and layout settings
    const type = typeIdx !== -1 ? cols[typeIdx]?.toLowerCase() : ''
    if (type === 'section' || type === 'meta') {
      commented = undefined
      above = []
      continue
    }
    if (!content) continue
    // A note row is a comment on the task above it, so it goes into that task's description.
    if (type === 'note') {
      if (commented) commented.description = [commented.description, content].filter(Boolean).join('\n\n')
      continue
    }

    const todo: VTodo = {
      uid: '',
      summary: content,
      description: descIdx !== -1 ? (cols[descIdx] ?? '') : undefined,
      status: type === 'completed' ? 'COMPLETED' : 'NEEDS-ACTION',
    }

    if (priorityIdx !== -1 && cols[priorityIdx]) {
      const p = parseInt(cols[priorityIdx]!, 10)
      // Todoist: 1=urgent, 2=high, 3=medium, 4=none → iCal priority
      if (p === 1) todo.priority = 1
      else if (p === 2) todo.priority = 5
      else if (p === 3) todo.priority = 9
    }

    if (dateIdx !== -1 && cols[dateIdx]) {
      const d = cols[dateIdx]!.trim()
      // A date with a time of day keeps the time, anchored in the export's TIMEZONE when that
      // is a known zone and floating otherwise.
      const due = d ? parseTodoistDate(d) : undefined
      if (due) {
        todo.due = due
        const timezone = timezoneIdx !== -1 ? cols[timezoneIdx]?.trim() : undefined
        if (due.includes('T') && timezone && isKnownTimeZone(timezone)) todo.dueParams = { TZID: timezone }
      } else if (/\b\d{4}\b|\d[./-]\d+[./-]\d/.test(d)) {
        // Convert to iCal date format YYYYMMDD. Only when the value names a year: Date reads the
        // recurring "every january 31" as a day in 2001.
        const parsed = new Date(d)
        if (!isNaN(parsed.getTime())) {
          const y = parsed.getFullYear()
          const m = String(parsed.getMonth() + 1).padStart(2, '0')
          const day = String(parsed.getDate()).padStart(2, '0')
          todo.due = `${y}${m}${day}`
        }
      }
    }

    // Repeats, unreadable dates, durations and deadlines are not imported. An empty duration can read "None".
    const date = cols[dateIdx]?.trim() ?? ''
    const incomplete = (date !== '' && (!todo.due || hasTodoistRepeat(date) || (date.includes(':') && !todo.due.includes('T'))))
      || [durationIdx, deadlineIdx].some((idx) => /\d/.test(cols[idx] ?? ''))
    const indent = parseInt(cols[indentIdx] ?? '', 10) || 1
    above = above.filter((task) => task.indent < indent)
    todos.push({ todo, incomplete, parent: above.at(-1)?.position })
    above.push({ indent, position: todos.length - 1 })
    commented = todo
  }

  return todos
}

/**
 * Split CSV text into logical records. Line breaks inside quoted fields stay
 * in the record verbatim; LF or CRLF outside quotes ends it. Quote state
 * follows the parity of '"' characters, matching parseCSVLine.
 */
function splitCSVRecords(text: string): string[] {
  const records: string[] = []
  let start = 0
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === '\n' && !inQuotes) {
      const end = i > start && text[i - 1] === '\r' ? i - 1 : i
      records.push(text.slice(start, end))
      start = i + 1
    }
  }
  records.push(text.slice(start))
  return records
}

/** Parse a single CSV line with basic quote handling */
function parseCSVLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  fields.push(current)
  return fields
}

export default function TaskImport({ guided, ...props }: TaskImportProps) {
  const lists = useTaskListStore(s => s.lists)
  const google = useGoogleImportExperiment('tasks') && !isIOSStore && providerImportEnabled(GOOGLE_IMPORT_CLIENT_ID) && props.source !== 'file'
  const form = (destination?: Destination) => (
    <ImportForm key={getAccountEpoch() + ':' + google} {...props} google={google} destination={destination} />
  )
  if (!guided) return google ? <GuidePicker>{form()}</GuidePicker> : form()
  return (
    <GuidePicker>
      <GuidedList lists={lists} readLists={() => useTaskListStore.getState().lists}>
        {form}
      </GuidedList>
    </GuidePicker>
  )
}

function ImportForm({ onImportComplete, heading, destination, google, source }: TaskImportProps & { destination?: Destination; google: boolean }) {
  const [epoch] = useState(getAccountEpoch)
  const selection = useRef(0)
  const [fileSelection, setFileSelection] = useState(0)
  const [googleLists, setGoogleLists] = useState<GoogleTaskList[]>([])
  const picker = useGuidePicker()
  const text = useTranslations('GuidePicker')
  const f = useTranslations('ImportForms')
  const errors = useTranslations('ImportErrors')
  const t = useTranslations('TaskFile')
  const { ask, dialog } = useImportChoice('tasks')
  const [tasks, setTasks] = useState<Task[]>([])
  const [error, setError] = useState<string | null>(null)
  // The message of a save that failed: only that message, not a file or choice problem, offers a report.
  const [failedSave, setFailedSave] = useState<string | null>(null)
  const failSave = useCallback((message: string) => {
    setError(message)
    setFailedSave(message)
  }, [])
  const [isImporting, setIsImporting] = useState(false)
  const [importedCount, setImportedCount] = useState<number | null>(null)
  const [skippedNotice, setSkippedNotice] = useState<string | null>(null)
  const [notKeptNotice, setNotKeptNotice] = useState<string | null>(null)
  const [openAccordion, setOpenAccordion] = useState<string | null>(null)
  const importTasks = useTaskStore((s) => s.importTasks)
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const initialListId = activeListId !== 'all' ? activeListId : 'default'
  const [listId, setSelectedListId] = useState(initialListId)
  const selectedListId = destination?.id ?? listId
  const createCollection = useEtebaseStore((s) => s.createCollection)

  useEffect(() => {
    if (taskLists.length === 0) return
    const fallbackId = activeListId !== 'all' && taskLists.some((list) => list.id === activeListId)
      ? activeListId
      : taskLists[0]!.id
    if (!taskLists.some((list) => list.id === selectedListId)) {
      setSelectedListId(fallbackId)
    }
  }, [activeListId, selectedListId, taskLists])

  const reset = useCallback(() => {
    selection.current++
    setGoogleLists([])
    setError(null)
    setTasks([])
    setImportedCount(null)
    setSkippedNotice(null)
    setNotKeptNotice(null)
  }, [])

  const handleFiles = useCallback(async (files: File[]) => {
    reset()
    const token = selection.current
    // A replacement file also unmounts the provider button, cancelling any pending read.
    setFileSelection(token)
    const current = () => token === selection.current && isCurrentAccountEpoch(epoch)
    try {
      const found: { item: Task; text: string; parent?: number }[] = []
      const texts = new Set<string>()
      const sources = new Map<string, Set<string>>()
      let separated = 0
      let incomplete = 0
      for (const file of files) {
        if (!current()) return
        if (file.size > MAX_IMPORT_FILE_MB * 1024 * 1024) {
          setError(f('tooLarge', { size: MAX_IMPORT_FILE_MB }))
          return
        }
        const text = await readImportText(file)
        if (!current()) return
        // The same file picked twice, maybe under another name.
        if (texts.has(text)) continue
        texts.add(text)
        const entries = file.name.endsWith('.csv')
          ? parseTodoistCsv(text).map(({ todo, incomplete, parent }) => ({ item: taskFromVTodo(todo), text: JSON.stringify(todo), separated: false, incomplete, parent }))
          : tasksFromFile(text).map(({ task, text, separated, incomplete }) => ({ item: task, text, separated, incomplete, parent: undefined }))
        // Only a task with its own ID can be the same one in another file. Todoist's have none,
        // so equal tasks of two projects are two tasks.
        const fresh = entries.filter(({ item, text }) => !hasUid(item) || !sources.get(itemKey(item))?.has(text))
        if (fresh.some(({ item }) => hasUid(item) && sources.has(itemKey(item)))) {
          setError(t('conflict'))
          return
        }
        // Positions in this file. Only Todoist gives a parent, and none of its tasks are left out above.
        const first = found.length
        for (const { item, text, separated: split, incomplete: lost, parent } of fresh) {
          if (split) separated++
          if (lost) incomplete++
          found.push({ item, text, parent: parent === undefined ? undefined : first + parent })
        }
        for (const { item, text } of fresh) if (hasUid(item)) {
          sources.set(itemKey(item), (sources.get(itemKey(item)) ?? new Set()).add(text))
        }
      }
      const unlinked = await assignImportUids(found)
      // Linked only now: the UIDs come from the text of the tasks, so they stay the same as in
      // an import without subtasks, and importing the file again still finds its tasks.
      const allTasks = unlinked.map((task, index) => {
        const parent = found[index]!.parent
        return parent === undefined || !subtasksOn() ? task : { ...task, unknownProperties: withTaskParent(task, unlinked[parent]!.uid) }
      })
      if (!current()) return
      if (allTasks.length === 0) {
        setError(t('empty'))
        return
      }
      setTasks(allTasks)
      setNotKeptNotice([
        separated > 0 && t('separated', { count: separated }),
        incomplete > 0 && t('incomplete', { count: incomplete }),
      ].filter(Boolean).join(' ') || null)
    } catch {
      if (current()) setError(t('invalid'))
    }
  }, [epoch, reset, t, f])

  const handleImport = useCallback(async () => {
    if (!isCurrentAccountEpoch(epoch) || (destination && !destination.current())) return
    setIsImporting(true)
    setError(null)
    setSkippedNotice(null)
    const report = startImportReport('tasks')
    let pending = tasks
    try {
      const etebase = useEtebaseStore.getState()
      const listId = etebase.resolveCollectionUid('tasks', selectedListId)
      const targets = new Map<string, TaskImportMatch | null>()
      const ambiguous = new Set<string>()
      const stored = listId && await etebase.readCollectionUids('tasks', listId, report.facts, (key, id, etag) => {
        // More than one server item with this key is ambiguous. Never pick one to overwrite.
        if (targets.has(key)) ambiguous.add(key)
        targets.set(key, targets.has(key) || !id || !etag ? null : { id, etag })
      })
      const current = () => isCurrentAccountEpoch(epoch)
        && (!destination || (listId === selectedListId && destination.current()))
        && useEtebaseStore.getState().account === etebase.account
        && useEtebaseStore.getState().resolveCollectionUid('tasks', selectedListId) === listId
      if (!listId || !stored || !current()) {
        report.finish('not_saved')
        failSave(errors('reconcileFailed'))
        return
      }
      const seen = new Set<string>()
      const unique = tasks.filter(task => {
        const key = itemKey(task)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      const matches = unique.filter(task => stored.has(itemKey(task)))
      const choice = matches.length ? await ask(matches.length) : 'skip'
      if (!choice) return
      if (current() && choice === 'update' && matches.some(task => ambiguous.has(itemKey(task)))) {
        report.finish('not_saved')
        setError(t('ambiguous'))
        return
      }
      if (!current() || (choice === 'update' && matches.some(task => !targets.get(itemKey(task))))) {
        report.finish('not_saved')
        failSave(errors('reconcileFailed'))
        return
      }
      const updates = new Map<number, TaskImportMatch>()
      const copies = new Map<string, string>()
      if (choice === 'add') {
        for (const task of matches) copies.set(itemKey(task), crypto.randomUUID())
      }
      pending = []
      for (const task of unique) {
        const key = itemKey(task)
        if (choice === 'add') pending.push(copyTask(task, copies))
        else if (!stored.has(key)) pending.push(task)
        else if (choice === 'update') {
          updates.set(pending.length, targets.get(key)!)
          pending.push(task)
        }
      }
      // After a partial save, keep only the retry set, never the original source selection.
      setGoogleLists([])
      const skipped = tasks.length - pending.length
      if (skipped > 0) setSkippedNotice(t('skipped', { count: skipped }))
      if (pending.length === 0) {
        report.finish('saved')
        setTasks([])
        return
      }
      const count = await importTasks(pending.map(task => taskToImportTask(task, listId)), report.facts, updates, destination?.current)
      report.finish('saved')
      if (destination && !destination.current()) return
      setImportedCount(count)
      onImportComplete(count)
    } catch (err) {
      if (isImportIncomplete(err)) {
        // Keep only the original tasks that were not acknowledged, so a retry never resends saved ones.
        report.finish(importOutcome(err.saved, err.unsaved.length, err.uncertain))
        const unsaved = new Set(err.unsaved)
        setTasks(pending.filter((_, position) => unsaved.has(position)))
        failSave(t(err.uncertain ? 'uncertain' : err.saved ? 'partial' : 'none', {
          saved: err.saved, total: err.saved + err.unsaved.length, unsaved: err.unsaved.length,
        }))
      } else {
        failSave(f('tasksFailed'))
      }
    } finally {
      setIsImporting(false)
    }
  }, [epoch, ask, tasks, importTasks, onImportComplete, selectedListId, failSave, destination, t, f, errors])

  const handleCreateList = useCallback(async (name: string, color: string) => {
    const uid = await createCollection('tasks', name, color)
    if (uid) setSelectedListId(uid)
  }, [createCollection])

  // sv-SE writes a time of day like the plain dates: 2027-01-12 09:30. Made once per render:
  // one for each task of a large file takes seconds.
  const dueTime = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' })

  return (
    <div className="space-y-4">
      {heading && (
        <h2 className="text-lg font-semibold leading-tight text-[rgb(var(--foreground))]">
          {heading}
        </h2>
      )}
      {!destination && <div className="space-y-1 rounded-lg bg-[rgb(var(--surface))]/50 p-1">
        {PLATFORM_INSTRUCTIONS.map((platform) => (
          <div key={platform.name}>
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(openAccordion === platform.name ? null : platform.name)
              }
              className="flex w-full items-center justify-between rounded-md px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))]/50"
            >
              <span>{platform.name === 'other' ? f('other') : platform.name}</span>
              <ChevronDown
                className={`h-4 w-4 text-[rgb(var(--muted))] transition-transform ${
                  openAccordion === platform.name ? 'rotate-180' : ''
                }`}
              />
            </button>
            {openAccordion === platform.name && (
              <p className="px-3 pb-2 text-xs text-[rgb(var(--muted))]">{f(platform.steps)}</p>
            )}
          </div>
        ))}
      </div>}

      {dialog}
      <fieldset disabled={isImporting}>
        {destination?.selector ?? <ImportListSelector
          lists={taskLists}
          selectedId={selectedListId}
          onSelect={setSelectedListId}
          onCreateNew={handleCreateList}
          kind="tasks"
        />}
      </fieldset>

      {google && picker && (
        <div className="space-y-2">
          <p className="text-sm">{picker('tasksRead')}</p>
          <GoogleImportButton key={fileSelection} kind="tasks" disabled={isImporting} onStart={reset}
            onLoaded={lists => {
              if (!isCurrentAccountEpoch(epoch)) return
              if (!lists.length) return setError(picker('tasksEmpty'))
              setGoogleLists(lists)
              if (lists.length === 1) setTasks(lists[0]!.tasks)
            }}
            onError={message => { if (isCurrentAccountEpoch(epoch)) setError(message) }}
          />
          {googleLists.length > 0 && <>
            <label className="block text-sm">
              {picker('tasksSource')}
              <select disabled={isImporting} defaultValue={googleLists.length === 1 ? '0' : ''}
                className="mt-1 block w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-2"
                onChange={event => {
                  const value = event.target.value
                  setError(null)
                  setTasks(value === 'all' ? googleLists.flatMap(list => list.tasks) : googleLists[Number(value)]!.tasks)
                }}>
                {googleLists.length > 1 && <>
                  <option value="" disabled>{picker('tasksChoose')}</option>
                  <option value="all">{picker('tasksAll')}</option>
                </>}
                {googleLists.map((list, i) => <option key={i} value={i}>{list.name || picker('noTitle')} ({list.tasks.length})</option>)}
              </select>
            </label>
            <p className="text-sm">{picker('tasksLimits')}</p>
          </>}
        </div>
      )}
      {(!google || source !== 'account') && <FileDropZone accept=".ics,.csv" onFiles={handleFiles} disabled={isImporting} />}

      {[skippedNotice, notKeptNotice].map((notice) => notice && (
        <p key={notice} className="rounded-md bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--muted))]">{notice}</p>
      ))}

      {error && (
        <div>
          <p className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>
          {error === failedSave && <ReportFailureLink code="import_failed" newTab />}
        </div>
      )}

      {tasks.length > 0 && (
        <ImportPreview
          items={tasks.map(t => {
            const date = t.due_ical?.kind === 'date' || !t.due_date
              ? t.due_ical?.value.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
              : dueTime.format(t.due_date)
            const due = date && (picker ? picker('due', { date }) : f('due', { date }))
            const done = t.completed && text('taskCompleted')
            return {
              title: t.title || (picker ? picker('noTitle') : f('untitledTask')),
              subtitle: [done, due].filter(Boolean).join(' · '),
            }
          })}
          type="tasks"
          onImport={handleImport}
          onCancel={reset}
          isImporting={isImporting}
          importedCount={importedCount}
        />
      )}

      {tasks.length === 0 && importedCount !== null && (
        <ImportPreview
          items={[]}
          type="tasks"
          onImport={handleImport}
          onCancel={reset}
          isImporting={false}
          importedCount={importedCount}
        />
      )}
    </div>
  )
}
