'use client'

import { ToolbarSearch, useToolbarSearch } from '@/app/components/ToolbarSearch'
import { CreateButton } from '@/app/components/CreateButton'
import { PrivateLinks } from '@/app/components/PrivateLinks'

import { useCallback, useMemo, useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Repeat2, Bell, X, ChevronDown, ChevronRight, Calendar, Flag, WifiOff, TriangleAlert, AlignLeft, Pencil, List, Tag, MapPin, Link, BarChart3, CircleDot, Trash2, CornerDownRight, Timer } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { changedSinceOpened } from '@/app/lib/changed-since-opened'
import { useLinkedItemSelection } from '@/app/hooks/use-linked-item-selection'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { LabelEditor, LabelChips } from '@/app/components/LabelEditor'
import { useTaskStore, type TaskMoveOutcome, type TaskSaveError } from '@/app/stores/use-task-store'
import { useTakesWrites } from '@/app/hooks/use-takes-writes'
import { useDomainInitializing, useTaskListsLoading } from '@/app/hooks/use-domain-initializing'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { collectionPaused, currentUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { useTaskListStore, type TaskList } from '@/app/stores/use-task-list-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { formatDate, formatEventTimeInput } from '@/app/lib/date'
import { canWriteCollection, defaultWritableListId, findItemCollection } from '@/app/lib/collection-access'
import { blocksTaskMove, listTakesMoves } from '@/app/lib/task-move'
import { ITEM_MENU_ROW, useItemMenu, type ItemAction } from '@/app/components/item-menu'
import { useTaskFeatures } from '@/app/hooks/use-task-features'

import { PullToRefresh } from '@/app/components/PullToRefresh'
import { MobileAddButton } from '@/app/components/MobileAddButton'
import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { useCollectionMenu } from '@/app/components/collection-menu'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { EmptyState, HiddenItemsState, TasksEmptyState } from '@/app/components/empty-state'
import { ConfirmDialog, DiscardDialog } from '@/app/components/confirm-dialog'
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useReminderTarget } from '@/app/lib/android-reminder-target'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { foldForSearch } from '@/app/lib/note-search-fold'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { TaskDateInput } from './components/TaskDateInput'
import { TaskTimer, TaskTimeSpent, useAskLongStretch } from './components/TaskTimer'
import { groupTaskTrees, readFoldedTasks, saveFoldedTasks, type TaskRow } from './lib/task-rows'
import { TimeInput } from '@/app/components/time-input'
import { NotificationPrompt } from '@/app/components/notification-prompt'
import { haptic } from '@/app/lib/haptics'
import { isRepeatingTask, requiresTimedDue, taskAlarmBlocks, taskDatesPatch, taskReminder, taskTime, withTaskReminder } from '@/app/lib/task-dates'
import { taskDescendants, taskTimeRecord, taskTimeTotal, taskTree, withTaskParent, withTaskTime } from '@silentsuite/core'
import type { Task, TaskStatus, Priority } from '@silentsuite/core'

// ── Priority config ──

const PRIORITY_ORDER: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
}

const PRIORITY_COLORS: Record<Priority, string> = {
  low: 'bg-success-100 text-success-800 dark:bg-success-500/30 dark:text-success-300',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-500/30 dark:text-amber-300',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-500/30 dark:text-orange-300',
  urgent: 'bg-red-100 text-red-800 dark:bg-red-500/30 dark:text-red-300',
}

const PRIORITY_DOT_COLORS: Record<Priority, string> = {
  low: 'bg-success-500 dark:bg-success-400',
  medium: 'bg-amber-500 dark:bg-amber-400',
  high: 'bg-orange-500 dark:bg-orange-400',
  urgent: 'bg-red-500 dark:bg-red-400',
}

// TasksPage message keys.
const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'priorityLow',
  medium: 'priorityMedium',
  high: 'priorityHigh',
  urgent: 'priorityUrgent',
}

const STATUS_LABELS: Record<TaskStatus, string> = {
  'needs-action': 'statusNeedsAction',
  'in-process': 'statusInProgress',
  completed: 'statusCompleted',
  cancelled: 'statusCancelled',
}

type Translate = ReturnType<typeof useTranslations>

const STATUS_OPTIONS: TaskStatus[] = ['needs-action', 'in-process', 'completed', 'cancelled']

// Minutes before the due time; '' is no reminder.
const TASK_REMINDERS = ['0', '15', '60', '1440', '']

// ── Helpers ──

/**
 * Calendar days from today to `date` in the browser's time zone (negative = past). The due
 * labels and the list headings both use this, so they cannot disagree about which day a task
 * is due. A date-only due date is stored as local midnight, so it keeps its own day; a timed
 * deadline counts on the local day it falls on. Rounding absorbs 23- and 25-hour DST days.
 */
function dueDayOffset(date: Date, now: Date = new Date()): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const due = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.round((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))
}

/** Completed and cancelled tasks are closed: never overdue and never in a due-date heading. */
function isClosedTask(task: Task): boolean {
  return task.completed || task.status === 'completed' || task.status === 'cancelled'
}

// A closed task is never overdue: past dates show as a plain date in neutral text.
// "In Nd" stops at 6 so it matches the Next 7 days heading (today plus the next six days).
function formatDueDate(t: Translate, date: Date, closed = false, now: Date = new Date()): string {
  const diffDays = dueDayOffset(date, now)

  if (diffDays === 0) return t('today')
  if (diffDays === 1) return t('tomorrow')
  if (diffDays === -1) return t('yesterday')
  if (diffDays < -1 && !closed) return t('daysOverdue', { count: Math.abs(diffDays) })
  if (diffDays >= 2 && diffDays <= 6) return t('inDays', { count: diffDays })
  return formatDate(date, 'system', { month: 'short', day: 'numeric' })
}

/** The due day with its time, if it has one. A task overdue for days shows only how many. */
function dueLabel(t: Translate, task: Task, timeFormat: string, closed: boolean, now: Date = new Date()): string {
  const day = formatDueDate(t, task.due_date!, closed, now)
  const time = taskTime(task.due_date, task.due_ical)
  return time && (closed || dueDayOffset(task.due_date!, now) >= -1) ? `${day} ${formatEventTimeInput(time, timeFormat)}` : day
}

function dueDateColor(date: Date, closed = false, now: Date = new Date()): string {
  if (closed) return 'text-[rgb(var(--muted))]'
  const diffDays = dueDayOffset(date, now)

  if (diffDays < 0) return 'text-red-400'
  if (diffDays === 0) return 'text-amber-400'
  return 'text-[rgb(var(--muted))]'
}

function dateInputValue(date: Date | null | undefined): string {
  return date
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    : ''
}

// A date-only input can resolve to 01:00 when a clock change skips midnight.
function dateSource(iso: string) {
  return iso ? { kind: 'date' as const, value: iso.replaceAll('-', '') } : undefined
}

function parseDateInput(value: string): Date | null {
  if (!value) return null
  const [y, m, d] = value.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

function normalizeTaskProgress(status: TaskStatus, percent: number): { completed: boolean; percent_complete: number } {
  if (status === 'completed') return { completed: true, percent_complete: 100 }
  return { completed: false, percent_complete: Math.max(0, Math.min(99, Math.round(percent))) }
}

/**
 * The outcome shown beside a kept draft. Only a create that was never sent is reported as
 * unsaved; anything else may already exist remotely, so it is never called absent.
 */
function createFailureMessage(t: Translate, err: unknown): string {
  const neverSent = err instanceof Error && err.name === 'TaskSaveError' && (err as TaskSaveError).unconfirmed === false
  return neverSent ? t('createNotSaved') : t('createUnconfirmed')
}

function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    // Incomplete first
    if (a.completed !== b.completed) return a.completed ? 1 : -1
    // By due date (earliest first, null last)
    if (a.due_date !== b.due_date) {
      if (!a.due_date) return 1
      if (!b.due_date) return -1
      const diff = a.due_date.getTime() - b.due_date.getTime()
      if (diff !== 0) return diff
    }
    // By priority (urgent > high > medium > low); a task without one sorts with medium.
    return PRIORITY_ORDER[a.priority ?? 'medium'] - PRIORITY_ORDER[b.priority ?? 'medium']
  })
}

// ── Due-date headings ──

type TaskGroupKey = 'overdue' | 'today' | 'next7' | 'later' | 'none' | 'completed' | 'cancelled'

// Overdue sits above Today so missed work is seen first. Next 7 days is today plus the next six
// local dates, so its heading holds days 1–6 (day 0 is Today). Completed and Cancelled come last,
// each under its own heading that can be collapsed, so closed tasks stay reachable without
// counting as due.
const TASK_GROUPS: readonly TaskGroupKey[] = ['overdue', 'today', 'next7', 'later', 'none', 'completed', 'cancelled']

// A cancelled task was not done, so it never counts as completed.
function taskGroupKey(task: Task, now: Date): TaskGroupKey {
  if (task.status === 'cancelled') return 'cancelled'
  if (isClosedTask(task)) return 'completed'
  if (!task.due_date) return 'none'
  const offset = dueDayOffset(task.due_date, now)
  if (offset < 0) return 'overdue'
  if (offset === 0) return 'today'
  if (offset <= 6) return 'next7'
  return 'later'
}

/** Splits already-sorted tasks into the non-empty headings, keeping their order inside each. */
function groupTasksByDue(tasks: Task[], now: Date) {
  const byKey = new Map<TaskGroupKey, Task[]>()
  for (const task of tasks) {
    const key = taskGroupKey(task, now)
    const group = byKey.get(key)
    if (group) group.push(task)
    else byKey.set(key, [task])
  }
  return TASK_GROUPS.flatMap(key => {
    const groupTasks = byKey.get(key)
    return groupTasks ? [{ key, tasks: groupTasks }] : []
  })
}

/**
 * The current time, refreshed just after each local midnight so headings and due labels move
 * to the new day while the page stays open. A timer delayed by sleep fires on wake.
 */
function useLocalNow(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    const id = window.setTimeout(() => setNow(new Date()), nextMidnight.getTime() - Date.now() + 1000)
    return () => window.clearTimeout(id)
  }, [now])
  return now
}

// Whether Completed and Cancelled are open is a synced preference. Quick toggles send one save,
// a second after the last one; a save that fails or is overtaken changes nothing here, as the
// choice is already kept in this browser and goes out with the next save.
let sectionSaveTimer: ReturnType<typeof setTimeout> | null = null

function saveTaskSectionsSoon() {
  if (sectionSaveTimer) clearTimeout(sectionSaveTimer)
  sectionSaveTimer = setTimeout(() => {
    sectionSaveTimer = null
    usePreferencesSyncStore.getState().pushNow().catch(() => {})
  }, 1000)
}

// ── TaskQuickAdd ──

/** Local calendar day `offset` days from now, as an ISO day. */
function localIsoDay(offset: number): string {
  const now = new Date()
  return dateInputValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset))
}

/**
 * Optional due date for quick add: a Due menu with Today, Tomorrow and Choose date.
 * Today and Tomorrow resolve to a real local day when picked and the button shows that day,
 * so the saved date is the one on screen. Choose date shows the editor's typed date field.
 * `value` follows TaskDateInput: '' no date, an ISO day, or null while the typed text is invalid.
 */
function QuickDueControl({
  focusTitle,
  value,
  onChange,
  typing,
  onTypingChange,
  disabled,
  readOnly,
}: {
  focusTitle: () => void
  value: string | null
  onChange: (isoDate: string | null) => void
  typing: boolean
  onTypingChange: (typing: boolean) => void
  disabled: boolean
  readOnly: boolean
}) {
  const t = useTranslations('TasksPage')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const itemsRef = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    requestAnimationFrame(() => itemsRef.current[0]?.focus())
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  // A save in flight or a read-only list closes the menu, so a pick cannot land mid-save.
  useEffect(() => {
    if (disabled || readOnly) setOpen(false)
  }, [disabled, readOnly])

  const close = () => {
    setOpen(false)
    buttonRef.current?.focus()
  }

  const pick = (offset: number) => {
    onChange(localIsoDay(offset))
    onTypingChange(false)
    close()
  }

  const chooseDate = () => {
    setOpen(false)
    onTypingChange(true)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLInputElement>('input')?.focus())
  }

  const clear = () => {
    // Keep :focus-within while the clear button unmounts so Due stays focusable.
    focusTitle()
    onChange('')
    onTypingChange(false)
    requestAnimationFrame(() => buttonRef.current?.focus())
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = itemsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  const controlClass = 'rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed'
  // The date menu button rings for keyboard focus only; a click on it must not leave a ring behind.
  const buttonControlClass = 'rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-sm text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed'
  const clearButton = (
    <button
      type="button"
      onClick={clear}
      disabled={disabled || readOnly}
      aria-label={t('removeDueDate')}
      className="flex shrink-0 items-center justify-center rounded-md p-1 max-md:min-h-[44px] max-md:min-w-[44px] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40"
    >
      <X className="h-4 w-4" />
    </button>
  )

  if (typing) {
    // Below md a set or typed date takes its own line so the title keeps the row's width.
    return (
      <div ref={ref} className="flex shrink-0 items-start gap-1 max-md:order-last max-md:basis-full">
        <TaskDateInput
          value={value}
          onChange={onChange}
          aria-label={t('dueDate')}
          readOnly={readOnly}
          containerClassName="max-md:flex-1"
          className={`${controlClass} w-32 max-md:w-full px-3 py-2 max-md:min-h-[44px] placeholder:text-[rgb(var(--muted))]`}
        />
        <span className="flex max-md:min-h-[44px] md:h-[38px] items-center">{clearButton}</span>
      </div>
    )
  }

  const day = value ? parseDateInput(value)! : null
  const label = day ? t('dueOn', { date: formatDate(day, 'system', { weekday: 'short', month: 'short', day: 'numeric' }) }) : t('due')

  return (
    <div
      ref={ref}
      className={`relative flex shrink-0 items-center gap-1 ${day ? 'max-md:order-last max-md:basis-full' : ''}`}
      // Focus moving to another element outside the control (Tab or Shift+Tab, from a menu item
      // or the trigger) closes the menu; moves between the trigger and its items keep it open.
      // A blur with no new target (Safari does not focus a clicked button) is left to the
      // outside-mousedown handler, so a click on the trigger or an item still lands.
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null
        if (next && !e.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        // Safari blurs the empty title before the click without focusing the button.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled || readOnly}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`${buttonControlClass} flex items-center gap-1.5 whitespace-nowrap px-3 py-2 max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center ${disabled || readOnly ? '' : 'hover:bg-[rgb(var(--background))]'}`}
      >
        <Calendar className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
        {/* Below md an unset Due is the icon alone, so the title keeps the row's width. */}
        <span className={day ? undefined : 'max-md:hidden'}>{label}</span>
      </button>
      {value && clearButton}
      {open && (
        <div
          role="menu"
          aria-label={t('dueDate')}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-[100] mt-1 w-40 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
        >
          {[
            { label: t('today'), onSelect: () => pick(0) },
            { label: t('tomorrow'), onSelect: () => pick(1) },
            { label: t('chooseDate'), onSelect: chooseDate },
          ].map((item, i) => (
            <button
              key={item.label}
              ref={(el) => { itemsRef.current[i] = el }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={item.onSelect}
              className="flex w-full items-center px-3 py-2 max-md:min-h-[44px] text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// Cached permissions allow creation only. Edits and moves still need live access.
function useTakesNewTasks() {
  const hasOfflineCopy = useEtebaseStore((s) => s.offlineCopy != null)
  const free = useAuthStore((s) => s.hostedPlan === 'free')
  const usage = useFreeSelection(() => currentUsage())
  return useCallback((list: Pick<TaskList, 'id' | 'accessLevel' | 'offlineCreate'>) =>
    (canWriteCollection(list) || (hasOfflineCopy && list.offlineCreate === true))
      && !(free && collectionPaused(list.id, usage)), [hasOfflineCopy, free, usage])
}

function TaskQuickAdd() {
  const t = useTranslations('TasksWorkspace')
  const tp = useTranslations('TasksPage')
  const [title, setTitle] = useState('')
  // Optional due date ('' none, ISO day, or null while a typed date is invalid); kept with the title on failure.
  const [dueDate, setDueDate] = useState<string | null>('')
  const [typingDue, setTypingDue] = useState(false)
  // The submitted title stays, read-only, until its create settles.
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const createTask = useTaskStore((s) => s.createTask)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const inputRef = useRef<HTMLInputElement>(null)
  // Until the real lists arrive, writability is unknown: say "Loading…", not "Read-only mode".
  const listsLoading = useTaskListsLoading(taskLists)

  // A new task never goes to a list shared read-only or paused on Free.
  const takesNewTasks = useTakesNewTasks()
  const defaultListId = useMemo(() => defaultWritableListId(taskLists, activeListId, takesNewTasks), [activeListId, taskLists, takesNewTasks])
  const canWrite = canWriteAccount && defaultListId !== undefined
  const readOnlyTitle = listsLoading ? undefined : !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      // An invalid typed date blocks the save; the field already says which format it needs.
      if (pending || !canWrite || dueDate === null) return
      const trimmed = title.trim()
      if (!trimmed) return
      setPending(true)
      setError(null)
      try {
        const due = parseDateInput(dueDate)
        // The explicit DATE identity keeps it date-only even where DST skips local midnight
        // and the parsed Date lands at 01:00.
        const dueFields = due ? { due_date: due, due_ical: dateSource(dueDate) } : {}
        await createTask({ title: trimmed, listId: defaultListId, ...dueFields })
        setTitle('')
        setDueDate('')
        setTypingDue(false)
      } catch (err) {
        setError(createFailureMessage(tp, err))
      } finally {
        setPending(false)
      }
    },
    [pending, canWrite, title, dueDate, createTask, defaultListId, tp],
  )

  return (
    <div className="min-w-0 flex-1">
      <form
        onSubmit={handleSubmit}
        className={`flex items-start gap-2 max-md:flex-wrap ${!title && dueDate === '' && !typingDue ? 'md:[&:not(:focus-within)>:not(input)]:hidden' : ''}`}
      >
        <input
          ref={inputRef}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={canWrite ? t('addTaskPlaceholder') : listsLoading ? t('loading') : t('readOnly')}
          aria-label={t('addTask')}
          disabled={!canWrite}
          readOnly={pending}
          className={`min-w-0 flex-1 max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500 focus:border-transparent ${!canWrite ? 'opacity-50 cursor-not-allowed' : ''}`}
          title={!canWrite ? readOnlyTitle : undefined}
        />
        <QuickDueControl
          focusTitle={() => inputRef.current?.focus()}
          value={dueDate}
          onChange={setDueDate}
          typing={typingDue}
          onTypingChange={setTypingDue}
          disabled={!canWrite}
          readOnly={pending}
        />
        <button
          type="submit"
          disabled={!title.trim() || !canWrite || pending || dueDate === null}
          className={`${!title.trim() ? 'max-md:hidden' : ''} rounded-lg bg-emerald-700 px-4 py-2 max-md:min-h-[44px] text-sm font-medium text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 ${canWrite ? 'hover:bg-emerald-800' : ''}`}
          title={!canWrite ? readOnlyTitle : undefined}
        >
          {tp('add')}
        </button>
      </form>
      {error && (
        <div className="visible">
          <p role="alert" className="mt-2 rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>
          <ReportFailureLink code="task_save_failed" newTab />
        </div>
      )}
    </div>
  )
}

// ── TaskDialog (full task creation/edit form) ──

const PRIORITY_BUTTON_ACTIVE: Record<Priority, string> = {
  low: 'bg-success-100 text-success-800 dark:bg-success-500/30 dark:text-success-300',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-500/30 dark:text-amber-300',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-500/30 dark:text-orange-300',
  urgent: 'bg-red-100 text-red-800 dark:bg-red-500/30 dark:text-red-300',
}

// TasksPage message keys.
const MOVE_ERRORS: Record<Exclude<TaskMoveOutcome, 'moved' | 'kept-both'>, string> = {
  failed: 'moveFailed',
  offline: 'moveOffline',
  linked: 'moveLinked',
  'copy-unknown': 'moveUnconfirmed',
}

/** "hr" or "min" in the app's language, as in the time shown in the list. */
function timeUnitLabel(locale: string, unit: 'hour' | 'minute'): string {
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' })
    .formatToParts(2).find((part) => part.type === 'unit')?.value ?? unit
}

// Adding DTSTART changes the recurrence anchor. Even copying the due time can move the
// series to another weekday and leave its exclusions and moved occurrences behind.
function replacesDueAnchor(task: Task | undefined, start: string | null, original: string) {
  return !!start && start !== original && !task?.start_date && isRepeatingTask(task)
    && !!task?.due_date && (!!taskTime(task.due_date, task.due_ical) || start !== dateInputValue(task.due_date))
}

function TaskDialog({
  mode,
  task,
  onClose,
}: {
  mode: 'create' | 'edit'
  task?: Task
  onClose: () => void
}) {
  const createTask = useTaskStore((s) => s.createTask)
  const updateTask = useTaskStore((s) => s.updateTask)
  const moveTask = useTaskStore((s) => s.moveTask)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const titleRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const t = useTranslations('Labels')
  const tp = useTranslations('TasksPage')
  const tr = useTranslations('CalendarEditorReminders')
  const locale = useLocale()

  // Focus trap: keep Tab cycling within the dialog
  useFocusTrap(dialogRef)

  // Only lists the account may write to are offered for a new task, and the default is one of them.
  const takesNewTasks = useTakesNewTasks()
  const writableLists = useMemo(() => taskLists.filter(takesNewTasks), [taskLists, takesNewTasks])
  const defaultListId = useMemo(() => defaultWritableListId(taskLists, activeListId, takesNewTasks), [activeListId, taskLists, takesNewTasks])

  const [title, setTitle] = useState(task?.title ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  // An ISO day, '' for none, or null while the typed date is not valid (Save waits for a valid one).
  const [startDate, setStartDate] = useState<string | null>(dateInputValue(task?.start_date))
  const [dueDate, setDueDate] = useState<string | null>(dateInputValue(task?.due_date))
  // Null while the typed time cannot be read, like the dates.
  const [dueTime, setDueTime] = useState<string | null>(taskTime(task?.due_date, task?.due_ical))
  const timeFormat = useTimeFormat()
  // A repeating task keeps its form: with a time it stays timed, without one it stays a plain date.
  const repeating = isRepeatingTask(task)
  // Minutes before the due time, '' for none, null for reminders set in another app.
  const [reminder, setReminder] = useState(() => taskReminder(task))
  const [reminderChosen, setReminderChosen] = useState(dueTime !== '')
  const [priority, setPriority] = useState<Priority | undefined>(task ? task.priority : 'medium')
  const [status, setStatus] = useState<TaskStatus>(task?.status ?? (task?.completed ? 'completed' : 'needs-action'))
  const [percentComplete, setPercentComplete] = useState(task?.percent_complete ?? (task?.completed ? 100 : 0))
  const [location, setLocation] = useState(task?.location ?? '')
  const [url, setUrl] = useState(task?.url ?? '')
  const [categories, setCategories] = useState<string[]>(task?.categories ?? [])
  const currentListId = mode === 'edit' ? findItemCollection(taskLists, task?.listId)?.id : undefined
  const [selectedListId, setSelectedListId] = useState(currentListId ?? defaultListId)
  // An edit is checked against the task's own list; a create against the chosen one.
  const listWritable = mode === 'edit'
    ? canWriteCollection(findItemCollection(taskLists, task?.listId))
    : writableLists.some((list) => list.id === selectedListId)
  const canWrite = canWriteAccount && listWritable
  const readOnlyTitle = !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')
  // An edit offers the task's own list and every list it can move to.
  const takesWrites = useTakesWrites()
  const moveLists = taskLists.filter(takesWrites)
  const listOptions = mode === 'create' ? writableLists : moveLists
  const showLists = mode === 'create'
    || (canWrite && moveLists.length > 1 && moveLists.some((list) => list.id === currentListId))
  const { subtasks: subtasksEnabled, timeTracking } = useTaskFeatures()
  const addLongStretch = useAskLongStretch()
  const linked = useTaskStore((s) => task !== undefined && blocksTaskMove(task, s.tasks, subtasksEnabled))
  const allTasks = useTaskStore((s) => s.tasks)
  // Open tasks of the same list, without those below this one: a task cannot be its own parent.
  const [openedParent] = useState(() => (task && taskTree(allTasks).parents.get(task.id)?.id) ?? '')
  const [parentId, setParentId] = useState(openedParent)
  const parentOptions = useMemo(() => {
    if (!task || !subtasksEnabled) return []
    const below = new Set(taskDescendants(taskTree(allTasks), task.id).map((t) => t.id))
    return allTasks
      .filter((t) => t.listId === task.listId && t.id !== task.id && !below.has(t.id) && (t.id === openedParent || !isClosedTask(t)))
      .sort((a, b) => a.title.localeCompare(b.title))
  }, [allTasks, task, subtasksEnabled, openedParent])
  // Whole minutes, including a running timer, as shown when the dialog opened.
  const [openedMinutes] = useState(() => (task ? Math.floor(taskTimeTotal(task, new Date()) / 60) : 0))
  const [hours, setHours] = useState(String(Math.floor(openedMinutes / 60)))
  const [minutes, setMinutes] = useState(String(openedMinutes % 60))
  const spentMinutes = Number(hours) * 60 + Number(minutes)
  // An untouched time never holds back the save: with time tracking off there is no field to correct it.
  const spentValid = spentMinutes === openedMinutes || (/^\d{0,4}$/.test(hours) && /^\d{0,3}$/.test(minutes))
  // `task` is what the dialog opened with; this one follows changes synced meanwhile.
  const current = useTaskStore((s) => s.tasks.find((t) => t.id === task?.id)) ?? task
  const currentAlarms = taskAlarmBlocks(current)
  const alarmsChanged = JSON.stringify(currentAlarms) !== JSON.stringify(taskAlarmBlocks(task))
  const startPresent = startDate === dateInputValue(task?.start_date) ? !!current?.start_date : !!startDate
  const timedStart = startPresent && requiresTimedDue(current)
  // Keep the input mounted while correcting a date, even for an incomplete time (null).
  const showTime = dueDate !== '' && (dueTime !== '' || (dueDate !== null && (!repeating || timedStart)))
  // Untouched dates are omitted on save. Never require a guessed time just to rename a task.
  const dueEdited = dueDate !== dateInputValue(task?.due_date) || dueTime !== taskTime(task?.due_date, task?.due_ical)
  const datesValid = startDate !== null && dueDate !== null && (!dueDate || (dueTime !== null && (!timedStart || !dueEdited || !!dueTime)))
  // Only for dates changed here: a task that arrived this way from elsewhere can still be renamed.
  const startAfterDue = !!startDate && !!dueDate && startDate > dueDate && (dueEdited || startDate !== dateInputValue(task?.start_date))
  // After a copy whose upload was not answered, another try could add a second one.
  const [copyUnknown, setCopyUnknown] = useState(false)
  const keepsList = mode === 'edit' && (linked || copyUnknown)

  useEffect(() => {
    if (mode !== 'create' || !defaultListId) return
    if (writableLists.some((list) => list.id === selectedListId)) return
    setSelectedListId(defaultListId)
  }, [mode, writableLists, defaultListId, selectedListId])
  // What each field held when the dialog opened. An edit sends only the fields the user changed, so
  // values synced from another device while the dialog is open are not overwritten by stale ones.
  const opened = useRef({
    title: task?.title ?? '',
    description: task?.description ?? '',
    start: dateInputValue(task?.start_date),
    due: dateInputValue(task?.due_date),
    dueTime: taskTime(task?.due_date, task?.due_ical),
    reminder: taskReminder(task),
    priority: task?.priority,
    status: task?.status ?? (task?.completed ? 'completed' : 'needs-action'),
    percentComplete: task?.percent_complete ?? (task?.completed ? 100 : 0),
    location: task?.location ?? '',
    url: task?.url ?? '',
    categories: [...(task?.categories ?? [])],
  })
  /** The version of the task the person has seen: as opened, or as a message here pointed out. */
  const seen = useRef(task)
  // Keep the submitted draft open until it is saved.
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => titleRef.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])

  // Keep the submitted draft during a save.
  const close = useCallback(() => {
    if (!saving) onClose()
  }, [saving, onClose])
  // The list is left out for a new task: it can change by itself as the lists load.
  const draft = JSON.stringify([title, description, startDate, dueDate, dueTime, reminder, priority, status,
    percentComplete, location, url, categories, mode === 'edit' && selectedListId, parentId, hours, minutes])
  const [openedDraft] = useState(draft)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  // Escape, a click beside the form and Android Back are easily meant for something else.
  const leave = useCallback(() => {
    if (draft !== openedDraft && !saving) {
      setConfirmDiscard(true)
      return false
    }
    close()
  }, [draft, openedDraft, saving, close])
  useAndroidOverlayBack(true, leave, !saving)
  useAndroidOverlayBack(confirmDiscard, () => setConfirmDiscard(false))

  useEffect(() => {
    // The question handles its own Escape.
    if (confirmDiscard) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') leave()
      // While saving, every control is disabled and focus rests on the dialog itself; the shared
      // trap neither wraps nor cancels from there, so Tab must not move focus into the background.
      else if (e.key === 'Tab' && saving) e.preventDefault()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [leave, saving, confirmDiscard])

  // A failed save returns focus to the editable draft.
  useEffect(() => {
    if (saveError) titleRef.current?.focus()
  }, [saveError])

  const handleSave = useCallback(async () => {
    const trimmed = title.trim()
    if (!trimmed || saving || !canWrite || startDate === null || dueDate === null || !datesValid || !spentValid || startAfterDue) return

    const was = opened.current
    if (replacesDueAnchor(current, startDate, was.start)) return
    const time = dueDate ? dueTime ?? '' : ''
    const dates = taskDatesPatch({ start: startDate, due: dueDate, dueTime: time }, was, mode === 'edit' ? current : undefined)
    // A reminder follows the due time, so it goes when the time is removed. A task that had no time
    // keeps what it was opened with: one chosen for a time that was cleared again is not saved.
    const nextReminder = time ? reminder : was.dueTime && reminder !== null ? '' : was.reminder
    const progress = normalizeTaskProgress(status, percentComplete)

    if (mode === 'create') {
      // Create and every field are about to be disabled; keep focus inside the modal on the dialog itself.
      dialogRef.current?.focus()
      setSaving(true)
      setSaveError(null)
      try {
        await createTask({
          title: trimmed,
          description,
          ...dates,
          ...(time && nextReminder ? { unknownComponents: withTaskReminder(undefined, nextReminder) } : {}),
          priority,
          status,
          ...progress,
          location,
          url,
          categories,
          listId: selectedListId,
        })
      } catch (err) {
        // Every field stays as submitted so the draft can be saved again.
        setSaving(false)
        setSaveError(createFailureMessage(tp, err))
        return
      }
      onClose()
      return
    } else if (task) {
      const categoriesChanged = categories.length !== was.categories.length
        || categories.some((category, index) => category !== was.categories[index])
      const patch: Partial<Task> = {
        ...(trimmed !== was.title.trim() ? { title: trimmed } : {}),
        ...(description !== was.description ? { description } : {}),
        ...dates,
        ...(!alarmsChanged && nextReminder !== null && nextReminder !== was.reminder ? { unknownComponents: withTaskReminder(current, nextReminder) } : {}),
        ...(priority !== was.priority ? { priority } : {}),
        // Status, completion and progress are sent together, and only when one of them changed.
        ...(status !== was.status || percentComplete !== was.percentComplete ? { status, ...progress } : {}),
        ...(location !== was.location ? { location } : {}),
        ...(url !== was.url ? { url } : {}),
        ...(categoriesChanged ? { categories } : {}),
      }
      const moves = Boolean(selectedListId && currentListId && selectedListId !== currentListId)
      const shown = useTaskStore.getState().tasks.find((entry) => entry.id === task.id) ?? task
      if (subtasksEnabled && !moves && parentId !== openedParent) {
        const parent = allTasks.find((t) => t.id === parentId)
        patch.unknownProperties = withTaskParent(shown, parent?.uid ?? null)
      }
      if (timeTracking && spentMinutes !== openedMinutes) {
        const lines = { unknownProperties: patch.unknownProperties ?? shown.unknownProperties }
        // The typed time holds from now on, so a running timer starts again at it.
        patch.unknownProperties = withTaskTime(lines, { spent: spentMinutes * 60, since: taskTimeRecord(shown).since && new Date() })
      }
      if (selectedListId && currentListId && selectedListId !== currentListId) {
        dialogRef.current?.focus()
        setSaving(true)
        setSaveError(null)
        let outcome: TaskMoveOutcome = 'failed'
        try {
          outcome = await moveTask(task.id, selectedListId, patch)
        } catch {
          // Access or the session can change before the move starts.
        }
        if (outcome === 'moved' || outcome === 'kept-both') {
          onClose()
          return
        }
        setSaving(false)
        if (outcome === 'copy-unknown' || outcome === 'linked') setSelectedListId(currentListId)
        if (outcome === 'copy-unknown') setCopyUnknown(true)
        setSaveError(tp(MOVE_ERRORS[outcome]))
        return
      }
      if (Object.keys(patch).length > 0) {
        const live = () => useTaskStore.getState().tasks.find((entry) => entry.id === task.id)
        const current = live()
        // Adding or clearing a due time also converts the synced start between a
        // date and midnight. Ignore that format change only if the start stays put.
        const edited = { ...patch }
        if (startDate === was.start && current?.start_date && patch.start_date?.getTime() === current.start_date.getTime()) {
          delete edited.start_ical
        }
        if (current && changedSinceOpened(seen.current ?? task, current, edited)) {
          seen.current = current
          setSaveError(tp('changedElsewhere'))
          return
        }
        dialogRef.current?.focus()
        setSaving(true)
        setSaveError(null)
        let saved = false
        let changed = false
        try {
          const addLong = timeTracking && patch.completed === true && !task.completed && spentMinutes === openedMinutes && addLongStretch(task)
          saved = Boolean(await updateTask(task.id, patch, () => { changed = true }, ...(addLong ? [{ addLongStretch: true }] : [])))
        } catch {
          // Access or the session can change before the save starts.
        }
        if (!saved) {
          setSaving(false)
          if (changed) seen.current = live() ?? seen.current
          setSaveError(tp(!live() ? 'deletedElsewhere' : changed ? 'changedElsewhere' : 'saveFailed'))
          return
        }
      }
    }
    onClose()
  }, [title, saving, canWrite, datesValid, startAfterDue, alarmsChanged, description, startDate, dueDate, dueTime, reminder, priority, status, percentComplete, location, url, categories, selectedListId, currentListId, mode, task, current, createTask, updateTask, moveTask, onClose, tp,
    subtasksEnabled, timeTracking, parentId, openedParent, allTasks, spentMinutes, openedMinutes, spentValid, addLongStretch])

  const invalidSeriesStart = replacesDueAnchor(current, startDate, opened.current.start)
  if (typeof document === 'undefined') return null

  // Rendered into the body: the page's `main` is its own stacking context, so
  // inside it the dialog painted under the bottom nav and the nav stayed tappable.
  return createPortal(
    <>
      <div className="fixed inset-0 z-[60] bg-black/40" aria-hidden="true" onClick={leave} />
      <div className="fixed inset-0 z-[61] flex items-end justify-center sm:items-center sm:p-4">
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={mode === 'create' ? tp('newTaskTitle') : tp('editTaskTitle')} tabIndex={-1} className="flex w-full max-h-[90vh] flex-col pb-[var(--android-bottom,env(safe-area-inset-bottom))] bg-[rgb(var(--background))] sm:max-w-lg sm:rounded-xl sm:border sm:border-[rgb(var(--border))] sm:shadow-xl rounded-t-2xl focus:outline-none">
          {/* Mobile drag handle */}
          <div className="mx-auto mt-2 mb-1 h-1 w-10 rounded-full bg-[rgb(var(--border))] sm:hidden" />

          {/* Header */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[rgb(var(--border))] px-2 py-2 sm:px-4 sm:py-3">
            <button
              onClick={close}
              disabled={saving}
              className="shrink-0 rounded-md px-2 py-1 max-md:min-h-[44px] text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
            >
              {tp('cancel')}
            </button>
            <span className="max-sm:order-first max-sm:basis-full max-sm:text-center text-sm font-semibold text-[rgb(var(--foreground))]">
              {mode === 'create' ? tp('newTaskTitle') : tp('editTaskTitle')}
            </span>
            <button
              onClick={handleSave}
              disabled={!title.trim() || saving || !canWrite || !datesValid || !spentValid || invalidSeriesStart || startAfterDue}
              className="shrink-0 rounded-md bg-emerald-700 px-3 py-1 max-md:min-h-[44px] text-sm font-medium text-white hover:bg-emerald-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title={!canWrite ? readOnlyTitle : undefined}
            >
              {mode === 'create' ? tp('create') : tp('save')}
            </button>
          </div>

          {/* Body */}
          {/* Keep fields fixed while the submitted draft is saving. */}
          {/* An ordinary div owns the scrolling: the fieldset as scroller left the lower fields out of reach in the browser. */}
          <div className="min-h-0 flex-1 overflow-y-auto">
          <fieldset disabled={saving} className="min-w-0 px-4 py-4 flex flex-col gap-4">
            {saveError && (
              <div>
                <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{saveError}</p>
                {saveError !== tp('moveOffline') && <ReportFailureLink code="task_save_failed" newTab />}
              </div>
            )}

            {/* Title */}
            <input
              ref={titleRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && title.trim()) handleSave()
              }}
              placeholder={tp('taskTitle')}
              className="w-full text-base font-medium bg-transparent text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none border-b border-[rgb(var(--border))] pb-2"
            />

            {task && <PrivateLinks kind="tasks" id={task.id} collection={task.listId} disabled={saving} beforeOpen={leave} />}

            {/* Dates */}
            <div className="grid gap-3">
              <label className="flex items-center gap-3">
                <span className="sr-only">{tp('startDate')}</span>
                <div className="flex flex-1 items-center gap-2">
                  <span className="min-w-12 text-sm text-[rgb(var(--muted))]">{tp('start')}</span>
                  <TaskDateInput
                    value={startDate}
                    onChange={setStartDate}
                    aria-label={tp('startDate')}
                    containerClassName="flex-1 basis-48"
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </label>
              <div className="flex items-center gap-3">
                <div className="flex flex-1 flex-wrap items-center gap-2">
                  <span className="min-w-12 text-sm text-[rgb(var(--muted))]">{tp('due')}</span>
                  <TaskDateInput
                    value={dueDate}
                    onChange={(day) => {
                      setDueDate(day)
                      // The time field goes with the date, and unreadable text in it must not block Save.
                      if (day === '') setDueTime((time) => time ?? '')
                    }}
                    aria-label={tp('dueDate')}
                    containerClassName="flex-1 basis-48"
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  {showTime && (
                    <TimeInput
                      value={dueTime}
                      onChange={(time) => {
                        setDueTime(time)
                        // The first time given to a task comes with a reminder.
                        if (time && !reminderChosen) {
                          setReminderChosen(true)
                          if (reminder === '') setReminder('0')
                        }
                      }}
                      required={repeating || timedStart}
                      placeholder={tp('time')}
                      aria-label={tp('dueTime')}
                      className={`${timeFormat === '24h' ? 'w-16' : 'w-24'} shrink-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500 aria-[invalid]:border-red-500`}
                    />
                  )}
                </div>
              </div>
            </div>
            {invalidSeriesStart && (
              <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{tp('seriesStartConflict')}</p>
            )}
            {startAfterDue && (
              <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{tp('startAfterDue')}</p>
            )}

            {showTime && (dueTime || (dueTime === null && reminderChosen)) && (reminder === null || alarmsChanged ? (
              <div className="flex items-center gap-3 text-sm text-[rgb(var(--muted))]">
                <Bell className="h-4 w-4 shrink-0" />
                {currentAlarms.length ? tp('reminderKept') : tp('noReminder')}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  <Bell className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                  <select
                    value={reminder}
                    onChange={(e) => { setReminderChosen(true); setReminder(e.target.value) }}
                    aria-label={tp('reminder')}
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  >
                    {TASK_REMINDERS.concat(TASK_REMINDERS.includes(reminder) ? [] : reminder).map((option) => (
                      <option key={option} value={option}>
                        {option === '' ? tp('noReminder')
                          : option === '0' ? tp('atDueTime')
                            : option === '60' ? tr('hourBefore')
                              : option === '1440' ? tr('dayBefore')
                                : Number(option) % 1440 === 0 ? tr('daysBefore', { count: Number(option) / 1440 })
                                  : tr('minutesBefore', { count: Number(option) })}
                      </option>
                    ))}
                  </select>
                </div>
                {reminder !== '' && <NotificationPrompt />}
              </>
            ))}

            {/* Status and progress */}
            <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
              <label className="flex items-center gap-3">
                <CircleDot className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('taskStatus')}</span>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as TaskStatus)}
                  aria-label={tp('taskStatus')}
                  className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  {STATUS_OPTIONS.map((option) => (
                    <option key={option} value={option}>{tp(STATUS_LABELS[option])}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="text-sm text-[rgb(var(--muted))]">{tp('progress')}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={percentComplete}
                  onChange={(e) => setPercentComplete(Number(e.target.value))}
                  aria-label={tp('percentComplete')}
                  className="w-20 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
            </div>

            {/* Location and URL */}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-3">
                <MapPin className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('location')}</span>
                <input
                  type="text"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder={tp('location')}
                  aria-label={tp('location')}
                  className="min-w-0 flex-1 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
              <label className="flex items-center gap-3">
                <Link className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">URL</span>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="URL"
                  aria-label="URL"
                  className="min-w-0 flex-1 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
            </div>

            {/* Priority */}
            <div className="flex items-center gap-3">
              <Flag className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <div className="inline-flex rounded-lg border border-[rgb(var(--border))] overflow-hidden">
                {(['low', 'medium', 'high', 'urgent'] as Priority[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPriority(p)}
                    className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                      priority === p
                        ? PRIORITY_BUTTON_ACTIVE[p]
                        : 'bg-[rgb(var(--surface))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
                    }`}
                  >
                    {tp(PRIORITY_LABELS[p])}
                  </button>
                ))}
              </div>
            </div>

            {/* List selector. In an edit, another list moves the task on Save. */}
            {showLists && (
            <div className="flex items-center gap-3">
              <List className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <div className="min-w-0">
                <div role="group" aria-label={tp('taskList')} className="flex flex-wrap gap-1.5 max-md:min-w-0">
                  {listOptions.map((list) => (
                    <button
                      key={list.id}
                      type="button"
                      onClick={() => setSelectedListId(list.id)}
                      disabled={keepsList && list.id !== selectedListId}
                      aria-pressed={list.id === selectedListId}
                      className={`disabled:cursor-not-allowed disabled:opacity-50 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors border max-md:max-w-full max-md:min-h-11 ${
                        selectedListId === list.id
                          ? 'border-transparent text-white'
                          : 'border-[rgb(var(--border))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] bg-[rgb(var(--surface))]'
                      }`}
                      style={selectedListId === list.id ? { backgroundColor: list.color } : undefined}
                    >
                      <div
                        className="h-2 w-2 rounded-full max-md:shrink-0"
                        style={{ backgroundColor: list.color }}
                      />
                      <span className="max-md:truncate">{list.name}</span>
                    </button>
                  ))}
                </div>
                {mode === 'edit' && linked && <p className="mt-1.5 text-xs text-[rgb(var(--muted))]">{tp(subtasksEnabled ? 'moveWithSubtasks' : 'moveLinked')}</p>}
              </div>
            </div>
            )}

            {mode === 'edit' && subtasksEnabled && selectedListId === currentListId && (parentOptions.length > 0 || openedParent !== '') && (
              <label className="flex items-center gap-3">
                <CornerDownRight className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
                <span className="shrink-0 text-sm text-[rgb(var(--muted))]">{tp('parentTask')}</span>
                <select
                  value={parentId}
                  onChange={(e) => setParentId(e.target.value)}
                  className="w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="">{tp('noParent')}</option>
                  {parentOptions.map((option) => <option key={option.id} value={option.id}>{option.title || tp('untitled')}</option>)}
                </select>
              </label>
            )}

            {mode === 'edit' && timeTracking && (
              <div role="group" aria-label={tp('timeSpent')} className="flex items-center gap-3 text-sm text-[rgb(var(--muted))]">
                <Timer className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{tp('timeSpent')}</span>
                {([['hour', hours, setHours, 9999], ['minute', minutes, setMinutes, 999]] as const).map(([unit, value, change, max]) => (
                  <label key={unit} className="flex items-center gap-1.5">
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={max}
                      value={value}
                      onChange={(e) => change(e.target.value)}
                      className="w-16 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    {timeUnitLabel(locale, unit)}
                  </label>
                ))}
              </div>
            )}

            {/* Labels / categories */}
            <div className="flex items-start gap-3">
              <Tag className="mt-2.5 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <LabelEditor
                labels={categories}
                onChange={setCategories}
                source="tasks"
                aria-label={t('taskLabels')}
              />
            </div>

            {/* Description / Notes */}
            <div className="flex items-start gap-3">
              <AlignLeft className="mt-2 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tp('addNotes')}
                rows={4}
                className="flex-1 resize-none rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>
          </fieldset>
          </div>
        </div>
      </div>
      {confirmDiscard && <DiscardDialog onConfirm={close} onCancel={() => setConfirmDiscard(false)} />}
    </>,
    document.body,
  )
}

// ── PrioritySelector ──

function PrioritySelector({
  value,
  onChange,
  disabled = false,
  disabledTitle,
}: {
  /** Undefined for a task without a priority. */
  value: Priority | undefined
  onChange: (p: Priority) => void
  disabled?: boolean
  disabledTitle?: string
}) {
  const tp = useTranslations('TasksPage')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const optionsRef = useRef<(HTMLButtonElement | null)[]>([])
  const priorities: Priority[] = ['urgent', 'high', 'medium', 'low']

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    if (open) document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [open])

  // Auto-focus selected option on open
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => {
        const idx = priorities.findIndex((p) => p === value)
        optionsRef.current[idx >= 0 ? idx : 0]?.focus()
      })
    }
  }, [open, value])

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    const items = optionsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => !disabled && setOpen(!open)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${value ? PRIORITY_COLORS[value] : 'text-[rgb(var(--muted))]'} transition-opacity ${disabled ? 'opacity-50 cursor-not-allowed' : 'hover:opacity-80'}`}
        title={disabled ? (disabledTitle ?? tp('subscriptionRequired')) : undefined}
      >
        <Flag className="h-3 w-3" />
        {tp(value ? PRIORITY_LABELS[value] : 'priority')}
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          className="absolute right-0 top-full z-30 mt-1 w-32 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
          role="listbox"
          aria-label={tp('priority')}
          aria-activedescendant={value && `priority-${value}`}
          onKeyDown={handleListKeyDown}
        >
          {priorities.map((p, i) => (
            <button
              key={p}
              ref={(el) => { optionsRef.current[i] = el }}
              id={`priority-${p}`}
              type="button"
              role="option"
              aria-selected={p === value}
              tabIndex={-1}
              onClick={() => {
                onChange(p)
                setOpen(false)
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors ${
                p === value ? 'font-medium' : ''
              }`}
            >
              <span className={`inline-block h-2 w-2 rounded-full ${PRIORITY_DOT_COLORS[p]}`} />
              <span className="text-[rgb(var(--foreground))]">{tp(PRIORITY_LABELS[p])}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ── DateInput ──

// The expanded row saves the due date as soon as a valid one is entered and the field is left.
function DateInput({
  value,
  onChange,
  disabled = false,
  disabledTitle,
}: {
  value: Date | null
  onChange: (iso: string) => void
  disabled?: boolean
  disabledTitle?: string
}) {
  const tp = useTranslations('TasksPage')
  return (
    <div className="flex items-center gap-1">
      <TaskDateInput
        value={dateInputValue(value)}
        onChange={(iso) => onChange(iso ?? '')}
        commitOnBlur
        readOnly={disabled}
        aria-label={tp('taskDueDate')}
        className={`w-28 bg-transparent text-xs text-[rgb(var(--foreground))] focus:outline-none focus:ring-1 focus:ring-emerald-500 rounded px-2 py-1.5 border border-transparent hover:border-[rgb(var(--border))] ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
        title={disabled ? (disabledTitle ?? tp('subscriptionRequired')) : undefined}
      />
    </div>
  )
}

// ── SubtaskInput ──

/** Adds a subtask with Enter. Text that was not saved stays for another try, unless it may exist already. */
function SubtaskInput({ parent, onAdded }: { parent: Task; onAdded: () => void }) {
  const tp = useTranslations('TasksPage')
  const createTask = useTaskStore((s) => s.createTask)
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = async () => {
    const trimmed = title.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setError(null)
    try {
      await createTask({ title: trimmed, listId: parent.listId, parentUid: parent.uid })
      setTitle('')
      onAdded()
    } catch (err) {
      setError(createFailureMessage(tp, err))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div>
      <div className="flex items-center gap-2">
        <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
        <input
          type="text"
          value={title}
          readOnly={saving}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter') void add()
          }}
          enterKeyHint="done"
          placeholder={tp('addSubtask')}
          aria-label={tp('addSubtask')}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500"
        />
      </div>
      {error && <p role="alert" className="mt-1 text-sm text-[rgb(var(--danger-text))]">{error}</p>}
    </div>
  )
}

// ── TaskItem ──

type UnsavedText = { sent: string; replaced: string; refused?: boolean }

type UndoTick = () => Promise<unknown>

function TaskItem({ task, onEdit, now, onUndo, row, folded = false, onFold }: {
  onUndo: (undo: UndoTick) => void
  task: Task
  onEdit: (task: Task) => void
  now?: Date
  /** Its place in the tree; absent while subtasks are off. */
  row?: TaskRow
  folded?: boolean
  onFold?: (id: string) => void
}) {
  const { subtasks: subtasksEnabled, timeTracking } = useTaskFeatures()
  const addLongStretch = useAskLongStretch()
  const timeRecord = taskTimeRecord(task)
  const timed = timeTracking && (timeRecord.spent >= 60 || timeRecord.since !== undefined)
  // Below the fourth level the indent stays, so a narrow screen keeps room for the title.
  const indent = Math.min(row?.depth ?? 0, 4)
  const closed = isClosedTask(task)
  const timeFormat = useTimeFormat()
  const updateTask = useTaskStore((s) => s.updateTask)
  const deleteTask = useTaskStore((s) => s.deleteTask)
  const toggleComplete = useTaskStore((s) => s.toggleComplete)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A task in a list shared read-only is read-only, as when the subscription has ended.
  const listWritable = useTaskListStore((s) => canWriteCollection(findItemCollection(s.lists, task.listId)))
  const canWrite = canWriteAccount && listWritable
  const t = useTranslations('Labels')
  const tp = useTranslations('TasksPage')
  const readOnlyTitle = !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')

  const [expanded, setExpanded] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleValue, setTitleValue] = useState(task.title)
  const [descValue, setDescValue] = useState(task.description)
  const [confirmDelete, setConfirmDelete] = useState(false)
  // All of them, also those a search leaves out of the list: deleting reaches every one.
  const subtaskCount = confirmDelete && row ? taskDescendants(taskTree(useTaskStore.getState().tasks), task.id).length : 0
  const titleInputRef = useRef<HTMLInputElement>(null)
  useAndroidOverlayBack(confirmDelete, () => setConfirmDelete(false))

  // Text sent but not confirmed as saved, with the text it replaces. When a save is refused the
  // store puts the old text back in the task; the typed text stays in its field for another try.
  const unsaved = useRef<{ title?: UnsavedText; description?: UnsavedText }>({})
  const [refused, setRefused] = useState({ title: false, description: false })
  const titleRefused = refused.title && titleValue !== task.title
  const descRefused = refused.description && descValue !== task.description

  const forgetText = useCallback((field: 'title' | 'description') => {
    delete unsaved.current[field]
    setRefused((current) => (current[field] ? { ...current, [field]: false } : current))
  }, [])

  useEffect(() => {
    const keep = (field: 'title' | 'description') => {
      const text = unsaved.current[field]
      if (text && (task[field] === text.replaced || (task[field] === text.sent && !text.refused))) return true
      // The refused text was saved after all, or something newer replaced it, such as an edit
      // from another device.
      forgetText(field)
      return false
    }
    if (!keep('title')) setTitleValue(task.title)
    if (!keep('description')) setDescValue(task.description)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a changed text may reset a field
  }, [task.title, task.description])

  useEffect(() => {
    // A title shown again after a refused save must not take the focus from what is typed now.
    if (editingTitle && !refused.title && titleInputRef.current) {
      titleInputRef.current.focus()
      titleInputRef.current.select()
    }
  }, [editingTitle, refused.title])

  const saveText = useCallback(async (field: 'title' | 'description', sent: string) => {
    const text: UnsavedText = { sent, replaced: unsaved.current[field]?.replaced ?? task[field] }
    unsaved.current[field] = text
    setRefused((current) => ({ ...current, [field]: false }))
    let saved = false
    try {
      saved = Boolean(await updateTask(task.id, { [field]: sent }))
    } finally {
      const latest = unsaved.current[field]
      if (latest === text) {
        if (saved) {
          delete unsaved.current[field]
        } else {
          text.refused = true
          setRefused((current) => ({ ...current, [field]: true }))
        }
      } else if (latest && saved) {
        // A newer edit reports its own outcome; if it is refused, the task goes back to this text.
        latest.replaced = sent
      }
    }
  }, [task, updateTask])

  const handleTitleBlur = useCallback(() => {
    setEditingTitle(false)
    const trimmed = titleValue.trim()
    if (canWrite && trimmed && trimmed !== task.title) {
      setTitleValue(trimmed)
      void saveText('title', trimmed)
    } else {
      setTitleValue(task.title)
      if (unsaved.current.title?.refused) forgetText('title')
    }
  }, [canWrite, titleValue, task.title, saveText, forgetText])

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      if (e.key === 'Enter') {
        ;(e.target as HTMLInputElement).blur()
      }
      if (e.key === 'Escape') {
        setTitleValue(task.title)
        setEditingTitle(false)
        // An earlier edit that is still being saved keeps its record.
        if (unsaved.current.title?.refused) forgetText('title')
      }
    },
    [task.title, forgetText],
  )

  const handleDescBlur = useCallback(() => {
    if (canWrite && descValue !== task.description) {
      void saveText('description', descValue)
    } else if (descValue === task.description && unsaved.current.description?.refused) {
      forgetText('description')
    }
  }, [canWrite, descValue, task.description, saveText, forgetText])

  const dueText = !expanded && task.due_date ? dueLabel(tp, task, timeFormat, closed, now) : null

  const toggle = () => {
    if (!canWrite) return
    haptic(task.completed ? 'selection' : 'tap')
    const addLong = timeTracking && !task.completed && addLongStretch(task) ? { addLongStretch: true } : undefined
    if (!task.completed && isRepeatingTask(task)) {
      void toggleComplete(task.id, { ...addLong, confirmEnd: () => window.confirm(tp('endSeries')), onUndo })
    } else {
      void toggleComplete(task.id, ...(addLong ? [addLong] : []))
    }
  }

  const moveTo = async (listId: string) => {
    let outcome: TaskMoveOutcome = 'failed'
    try {
      outcome = await useTaskStore.getState().moveTask(task.id, listId)
    } catch {
      // Access or the session can change before the move starts.
    }
    // The store itself says when the task may be in both lists.
    if (outcome !== 'moved' && outcome !== 'kept-both') showErrorToast(tp(MOVE_ERRORS[outcome]))
  }

  // Each entry is the row's own control, with its questions; a move has the editor's rules.
  const { rowProps, menu } = useItemMenu(task.title || tp('untitled'), (): ItemAction[] => {
    if (!canWrite) return []
    const { lists } = useTaskListStore.getState()
    const { hostedPlan } = useAuthStore.getState()
    const source = findItemCollection(lists, task.listId)
    const movable = useSyncStore.getState().isOnline && listTakesMoves(source, hostedPlan)
      && !blocksTaskMove(task, useTaskStore.getState().tasks, subtasksEnabled)
    return [
      { id: task.completed ? 'reopen' : 'done', onSelect: toggle },
      { id: 'edit', onSelect: () => onEdit(task) },
      {
        id: 'move',
        choices: movable ? lists.filter((list) => list.id !== source?.id && listTakesMoves(list, hostedPlan)) : [],
        onChoose: (listId) => void moveTo(listId),
      },
      { id: 'delete', onSelect: () => setConfirmDelete(true) },
    ]
  })

  return (
    <div
      // As in Notes, older Safari cannot find text in skipped rows. Keep expanded editors fully laid out.
      style={indent ? { marginInlineStart: `${indent * 1.25}rem` } : undefined}
      className={`group rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] transition-colors hover:border-[rgb(var(--muted))]/30 ${
        expanded ? '' : 'supports-[anchor-name:--a]:[content-visibility:auto] [contain-intrinsic-height:auto_64px] md:[contain-intrinsic-height:auto_44px]'
      }`}
    >
      {/* Main row. The opened panel below is outside the menu: its fields keep the browser's own. */}
      <div {...rowProps} className={`flex items-center gap-3 max-md:gap-1.5 rounded-lg px-3 py-2.5 ${ITEM_MENU_ROW}`}>
        {/* Checkbox */}
        <button
          type="button"
          onClick={toggle}
          disabled={!canWrite}
          className={`max-md:min-h-[44px] max-md:min-w-[44px] flex shrink-0 items-center justify-center ${!canWrite ? 'opacity-50 cursor-not-allowed' : ''}`}
          aria-label={task.completed ? tp('markIncomplete') : tp('markComplete')}
          title={!canWrite ? readOnlyTitle : undefined}
        >
          <span
            className={`flex h-5 w-5 items-center justify-center rounded-full border-2 ${
              task.completed
                ? 'border-emerald-500 bg-[rgb(var(--accent-solid))]'
                : 'border-[rgb(var(--muted))]/50 hover:border-emerald-500'
            }`}
          >
            {task.completed && (
              <svg className="h-3 w-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </span>
        </button>

        {/* Title */}
        <div
          className="flex-1 min-w-0 cursor-pointer"
          onClick={() => {
            if (!editingTitle) setExpanded(!expanded)
          }}
        >
          {editingTitle || titleRefused ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleValue}
              aria-invalid={titleRefused || undefined}
              onFocus={() => setEditingTitle(true)}
              onChange={(e) => setTitleValue(e.target.value)}
              onBlur={handleTitleBlur}
              onKeyDown={handleTitleKeyDown}
              className={`w-full bg-transparent text-sm text-[rgb(var(--foreground))] focus:outline-none ${titleRefused ? 'rounded ring-1 ring-red-500' : ''}`}
            />
          ) : (
            <span
              className={`text-sm block truncate ${
                task.completed
                  ? 'line-through text-[rgb(var(--muted))]'
                  : 'text-[rgb(var(--foreground))]'
              }`}
              onDoubleClick={(e) => {
                if (!canWrite) return
                e.stopPropagation()
                setRefused((current) => ({ ...current, title: false }))
                setEditingTitle(true)
              }}
            >
              {task.title || tp('untitled')}
              {isRepeatingTask(task) && <Repeat2 role="img" aria-label={tp('repeats')} className="ml-1 inline h-4 w-4 text-[rgb(var(--muted))]" />}
            </span>
          )}
          {/* Below md the due date, priority and time sit under the title, leaving the row width to the title. */}
          {!expanded && (task.due_date || task.priority || timed) && (
            <div className={`mt-0.5 flex items-center gap-2 md:hidden ${timed ? 'flex-wrap gap-y-0.5 whitespace-nowrap' : ''}`}>
              {task.due_date && (
                <span className={`text-xs ${dueDateColor(task.due_date, closed, now)}`}>
                  {dueText}
                </span>
              )}
              {task.priority && (
                <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${PRIORITY_COLORS[task.priority]}`}>
                  {tp(PRIORITY_LABELS[task.priority])}
                </span>
              )}
              {timed && <TaskTimeSpent task={task} />}
            </div>
          )}
          {!expanded && <LabelChips labels={task.categories} className="mt-1" />}
        </div>

        {/* Badges */}
        <div className="flex items-center gap-2 shrink-0 max-md:gap-1.5 max-md:min-w-0">
          {row && row.total > 0 && onFold && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onFold(task.id) }}
              aria-expanded={!folded}
              aria-label={`${tp(folded ? 'showSubtasks' : 'hideSubtasks')}, ${tp('subtasksDone', { done: row.done, total: row.total })}`}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
            >
              {folded ? <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
              {row.done}/{row.total}
            </button>
          )}
          {timeTracking && !expanded && <TaskTimer task={task} opened={false} disabled={!canWrite} />}
          {task.due_date && !expanded && (
            <span className={`text-xs max-md:hidden ${dueDateColor(task.due_date, closed, now)}`}>
              {dueText}
            </span>
          )}
          {!expanded && task.priority && (
            <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium max-md:hidden ${PRIORITY_COLORS[task.priority]}`}>
              {tp(PRIORITY_LABELS[task.priority])}
            </span>
          )}
          {/* The full editor at every width; a row click still opens the inline panel. */}
          {canWrite ? (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onEdit(task) }}
              className="flex rounded-xl max-md:min-h-[44px] max-md:min-w-[44px] items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:bg-[rgb(var(--background))]/50 hover:text-[rgb(var(--primary-text))] transition-all motion-reduce:transition-none focus:outline-none focus:opacity-100 md:p-1"
              aria-label={tp('editTask')}
            >
              <Pencil className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setExpanded(!expanded) }}
              className="hidden md:flex rounded-xl p-1 max-md:min-h-[44px] max-md:min-w-[44px] md:min-h-0 md:min-w-0 items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:bg-[rgb(var(--background))]/50 hover:text-[rgb(var(--primary-text))] transition-all motion-reduce:transition-none focus:outline-none focus:opacity-100 md:p-1"
              aria-label={tp('editTask')}
            >
              <Pencil className="h-4 w-4" />
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setConfirmDelete(true) }}
              className="ml-1 rounded-xl p-1 max-md:min-h-[44px] max-md:min-w-[44px] md:min-h-0 md:min-w-0 flex items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:bg-red-500/10 hover:text-red-400 transition-all motion-reduce:transition-none focus:outline-none focus:opacity-100 md:p-1"
              aria-label={tp('deleteTask')}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Expanded detail */}
      {expanded && (
        <div className="border-t border-[rgb(var(--border))] px-3 py-3 space-y-3">
          <div className="flex items-center gap-4 flex-wrap">
            {requiresTimedDue(task) && !taskTime(task.due_date, task.due_ical) ? (
              <button type="button" className="text-xs underline" disabled={!canWrite}
                title={canWrite ? undefined : readOnlyTitle} onClick={() => onEdit(task)}>
                {task.due_date && <span className="sr-only">{tp('taskDueDate')} </span>}
                {task.due_date ? formatDate(task.due_date, 'system', { dateStyle: 'medium' }) : tp('taskDueDate')}
              </button>
            ) : (
              <DateInput
                value={task.due_date}
                onChange={(iso) => {
                  if (!canWrite) return
                  const was = { start: dateInputValue(task.start_date), due: dateInputValue(task.due_date), dueTime: taskTime(task.due_date, task.due_ical) }
                  updateTask(task.id, taskDatesPatch({ ...was, due: iso }, was, task))
                }}
                disabled={!canWrite}
                disabledTitle={readOnlyTitle}
              />
            )}
            <PrioritySelector
              value={task.priority}
              onChange={(p) => canWrite && updateTask(task.id, { priority: p })}
              disabled={!canWrite}
              disabledTitle={readOnlyTitle}
            />
            {timeTracking && <TaskTimer task={task} opened disabled={!canWrite} />}
          </div>
          <textarea
            value={descValue}
            onChange={(e) => setDescValue(e.target.value)}
            onBlur={handleDescBlur}
            placeholder={tp('addDescription')}
            rows={3}
            readOnly={!canWrite}
            aria-invalid={descRefused || undefined}
            className={`w-full resize-none rounded-md border ${descRefused ? 'border-red-500' : 'border-[rgb(var(--border))]'} bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500 ${!canWrite ? 'opacity-60' : ''}`}
          />
          <div className="flex items-start gap-2">
            <Tag className="mt-2.5 h-3.5 w-3.5 shrink-0 text-[rgb(var(--muted))]" />
            <LabelEditor
              labels={task.categories ?? []}
              onChange={(next) => canWrite && updateTask(task.id, { categories: next })}
              disabled={!canWrite}
              source="tasks"
              aria-label={t('taskLabels')}
            />
          </div>
          {row && canWrite && !closed && <SubtaskInput parent={task} onAdded={() => { if (folded) onFold?.(task.id) }} />}
        </div>
      )}

      {menu}

      {/* Delete confirmation, in the body so it paints above the bottom nav */}
      {confirmDelete && typeof document !== 'undefined' && createPortal(
        <ConfirmDialog
          title={tp('deleteConfirmTitle')}
          message={subtaskCount > 0
            ? tp('deleteSubtasksMessage', { title: task.title, count: subtaskCount })
            : tp('deleteConfirmMessage', { title: task.title })}
          confirmLabel={tp('deleteTask')}
          onConfirm={() => { if (canWrite) deleteTask(task.id); setConfirmDelete(false) }}
          onCancel={() => setConfirmDelete(false)}
        />,
        document.body,
      )}
    </div>
  )
}

// ── TaskList Skeleton ──

function TaskSkeleton() {
  return (
    <div className="space-y-2">
      {[1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg border border-[rgb(var(--border))]/50 px-3 py-3">
          <div className="h-5 w-5 rounded-full skeleton-shimmer" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3.5 rounded skeleton-shimmer" style={{ width: `${60 + i * 5}%` }} />
          </div>
          <div className="h-5 w-14 rounded-md skeleton-shimmer" />
        </div>
      ))}
    </div>
  )
}

// ── Page ──

export default function TasksPage() {
  const [undoTick, setUndoTick] = useState<UndoTick | null>(null)
  useEffect(() => {
    if (!undoTick) return
    const timer = setTimeout(() => setUndoTick(null), 8000)
    return () => clearTimeout(timer)
  }, [undoTick])
  const t = useTranslations('Collections')
  const navigation = useTranslations('Navigation')
  const taskText = useTranslations('TasksWorkspace')
  const tp = useTranslations('TasksPage')
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A new task needs a list the account may write to.
  const takesNewTasks = useTakesNewTasks()
  const hasWritableList = useTaskListStore((s) => s.lists.some(takesNewTasks))
  const canWrite = canWriteAccount && hasWritableList
  const tasks = useTaskStore((s) => s.tasks)
  const isLoading = useDomainInitializing('tasks') && tasks.length === 0
  // Zero tasks means "no tasks yet" only once the tasks domain has loaded; after a failed or
  // unfinished load (for example offline with nothing cached) the account may still have tasks.
  const tasksLoaded = useEtebaseStore((s) => s.domainLoadState.tasks === 'loaded')
  const isOnline = useSyncStore((s) => s.isOnline)
  const hasOfflineCopy = useEtebaseStore((s) => s.offlineCopy != null)
  const taskLists = useTaskListStore((s) => s.lists)
  const listsLoading = useTaskListsLoading(taskLists)
  const [showDialog, setShowDialog] = useState(false)
  const [editTask, setEditTask] = useState<Task | null>(null)
  useReminderTarget('tasks', ({ id }) => setEditTask(useTaskStore.getState().tasks.find(task => task.id === id) ?? null))
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  useCollectionMenu('tasks', () => setCollectionSheetOpen(true))
  const phone = usePhoneLayout()
  const createTitle = listsLoading ? undefined : !canWriteAccount ? tp('subscriptionRequired') : !hasWritableList ? tp('listReadOnly') : undefined
  const [taskQuery, setTaskQuery] = useState('')
  const search = useToolbarSearch(taskQuery, setTaskQuery)
  useEffect(() => { if (phone) setTaskQuery('') }, [phone])

  // Visible lists first, then local search, then the existing sort.
  const visibleListIds = useMemo(() => new Set(taskLists.filter(l => l.visible).map(l => l.id)), [taskLists])
  const visibleTasks = useMemo(
    () => tasks.filter((t) => visibleListIds.has(t.listId ?? 'default')),
    [tasks, visibleListIds],
  )
  const searchFingerprint = useEtebaseStore(s => s.accountFingerprint)
  const [linkedTask, clearLinkedTask] = useLinkedItemSelection('tasks', searchFingerprint, visibleTasks, isLoading,
    () => showErrorToast(navigation('searchMissing')))
  useEffect(() => {
    if (!linkedTask) return
    setEditTask(visibleTasks.find(task => task.id === linkedTask) ?? null)
    clearLinkedTask(null)
  }, [linkedTask, visibleTasks, clearLinkedTask])
  const searchedTasks = useMemo(() => {
    const query = foldForSearch(taskQuery.trim())
    if (!query) return visibleTasks
    return visibleTasks.filter((task) => {
      const title = foldForSearch(task.title ?? '')
      const description = foldForSearch(task.description ?? '')
      const location = foldForSearch(task.location ?? '')
      const categories = foldForSearch((task.categories ?? []).join(' '))
      return title.includes(query) || description.includes(query) || location.includes(query) || categories.includes(query)
    })
  }, [visibleTasks, taskQuery])
  const sortedTasks = useMemo(() => sortTasks(searchedTasks), [searchedTasks])
  const now = useLocalNow()
  const { subtasks: subtasksEnabled } = useTaskFeatures()
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => setFolded(readFoldedTasks(searchFingerprint)), [searchFingerprint])
  const toggleFold = (id: string) => {
    const next = new Set([...folded].filter((other) => tasks.some((task) => task.id === other)))
    if (!next.delete(id)) next.add(id)
    setFolded(next)
    saveFoldedTasks(searchFingerprint, next)
  }
  const searching = taskQuery.trim() !== ''
  const taskGroups = useMemo(() => subtasksEnabled
    ? groupTaskTrees(sortedTasks, TASK_GROUPS, (task) => taskGroupKey(task, now), isClosedTask, searching ? new Set() : folded)
    : groupTasksByDue(sortedTasks, now).map(({ key, tasks }) => ({ key, count: tasks.length, rows: tasks.map((task) => ({ task, depth: 0, total: 0, done: 0 })) })),
  [sortedTasks, now, subtasksEnabled, folded, searching])
  const completedExpanded = usePreferencesStore((s) => s.tasksCompletedExpanded)
  const cancelledExpanded = usePreferencesStore((s) => s.tasksCancelledExpanded)
  const setSectionExpanded = usePreferencesStore((s) => s.setTaskSectionExpanded)
  const isEmpty = tasks.length === 0 && !isLoading
  const canSearch = !phone && !isAndroidBundle && !isLoading && !isEmpty
  const loadFailed = isEmpty && !tasksLoaded

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Offline banner */}
      {!isOnline && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-400">
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {!hasOfflineCopy ? tp('offline') : canWrite ? tp('offlineWithCopy') : navigation('offline')}
        </div>
      )}

      <div className={`relative flex items-center justify-end gap-2 ${canSearch && search.open ? 'invisible' : ''}`}>
        <TaskQuickAdd />
        {canSearch && <ToolbarSearch search={search} label={taskText('search')} />}
        {phone ? (
          <MobileAddButton
            label={taskText('newTask')}
            onClick={() => setShowDialog(true)}
            disabled={!canWrite}
            title={createTitle}
          />
        ) : (
          <CreateButton
            label={taskText('newTask')}
            onClick={() => setShowDialog(true)}
            disabled={!canWrite}
            title={createTitle}
          />
        )}
      </div>

      {undoTick && (
        <div role="status" className="fixed bottom-24 left-1/2 z-50 flex -translate-x-1/2 items-center gap-4 rounded-lg bg-[rgb(var(--surface))] px-4 py-2 text-sm shadow-lg md:bottom-6">
          {tp('occurrenceDone')}
          <button type="button" className="min-h-11 font-medium underline" onClick={async () => {
            setUndoTick(null)
            if (!await undoTick()) showErrorToast(tp('undoFailed'))
          }}>{tp('undoTick')}</button>
        </div>
      )}

      {/* Content */}
      {isLoading ? (
        <TaskSkeleton />
      ) : loadFailed ? (
        <EmptyState
          icon={isOnline ? TriangleAlert : WifiOff}
          title={t('tasksLoadFailedTitle')}
          description={isOnline ? t('tasksLoadFailedDescription') : t('tasksLoadFailedOffline')}
          action={isOnline ? { label: t('tasksLoadFailedRetry'), onClick: () => window.location.reload() } : undefined}
        />
      ) : isEmpty ? (
        <TasksEmptyState />
      ) : visibleTasks.length === 0 && taskLists.some((list) => !list.visible) ? (
        <HiddenItemsState type="tasks" onShowAll={() => {
          const { lists, toggleVisibility } = useTaskListStore.getState()
          for (const list of lists) if (!list.visible) toggleVisibility(list.id)
        }} />
      ) : taskQuery.trim() && sortedTasks.length === 0 ? (
        <p>{taskText('noMatches')}</p>
      ) : (
        <PullToRefresh>
          {/* Headings and rows are keyed siblings of one parent, not nested per heading, so a row
              that moves heading (at midnight or after a due-date edit) keeps its open editor and
              unsaved draft instead of remounting. */}
          <div className="grid grid-cols-1 gap-1.5 max-md:pb-20">
            {taskGroups.flatMap((group, index) => {
              const headingClass = `px-1 pb-0.5 text-xs font-medium text-[rgb(var(--muted))] ${index > 0 ? 'pt-3' : ''}`
              const rows = group.rows.map((row) => (
                <TaskItem onUndo={undo => setUndoTick(() => undo)} key={row.task.id} task={row.task} onEdit={setEditTask} now={now}
                  {...(subtasksEnabled ? { row, folded: !searching && folded.has(row.task.id), onFold: searching ? undefined : toggleFold } : {})} />
              ))
              if (group.key !== 'completed' && group.key !== 'cancelled') {
                return [
                  <h3 key={`heading-${group.key}`} className={headingClass}>
                    {taskText(`groups.${group.key}`)} · {group.count}
                  </h3>,
                  ...rows,
                ]
              }
              const section = group.key
              const expanded = section === 'completed' ? completedExpanded : cancelledExpanded
              const Chevron = expanded ? ChevronDown : ChevronRight
              return [
                <h3 key={`heading-${section}`} className={headingClass}>
                  <button
                    type="button"
                    onClick={() => {
                      setSectionExpanded(section, !expanded)
                      saveTaskSectionsSoon()
                    }}
                    aria-expanded={expanded}
                    className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 max-md:min-h-[44px] hover:text-[rgb(var(--foreground))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                  >
                    <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
                    {taskText(`groups.${group.key}`)} · {group.count}
                  </button>
                </h3>,
                ...(expanded ? rows : []),
              ]
            })}
          </div>
        </PullToRefresh>
      )}

      {/* Task creation dialog */}
      {showDialog && (
        <TaskDialog
          mode="create"
          onClose={() => setShowDialog(false)}
        />
      )}

      {/* Task edit dialog */}
      {editTask && (
        <TaskDialog
          mode="edit"
          task={editTask}
          onClose={() => setEditTask(null)}
        />
      )}

      {/* Mobile collection management sheet */}
      <MobileCollectionSheet
        type="tasks"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}
