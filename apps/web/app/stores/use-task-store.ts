'use client'

import {
  nextTaskOccurrence, startTaskTimer, stopTaskTimer, taskAncestors, taskDescendants,
  taskParentUid, taskTree, withTaskParent,
} from '@silentsuite/core'
import { isRepeatingTask } from '@/app/lib/task-dates'
import { create } from 'zustand'
import { itemKey, storedItemKey } from '@silentsuite/core/utils/ical-parser'
import type { Task, TaskICalDate, TaskStatus, Priority, SyncStatus } from '@silentsuite/core'
import { useEtebaseStore, type MoveUnconfirmed } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { enqueue, isQueueStorageFailure, readOutstanding } from '@/app/lib/offline-queue'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard, isOfflineQueueBoundaryCancellation } from '@/app/lib/offline-queue-account'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { ImportIncompleteError } from '@/app/lib/import-outcome'
import type { ImportFacts } from '@/app/lib/import-report'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'
import { assertCurrentAccountEpoch, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { findItemCollection } from '@/app/lib/collection-access'
import { blocksTaskMove, listTakesMoves } from '@/app/lib/task-move'
import { subtasksOn } from '@/app/lib/subtasks-on'

interface NewTask {
  title: string
  description?: string
  start_date?: Date | null
  due_date?: Date | null
  /** Source DTSTART/DUE identity, e.g. from an imported file; must describe the matching date. */
  start_ical?: TaskICalDate
  due_ical?: TaskICalDate
  priority?: Priority
  completed?: boolean
  status?: TaskStatus
  percent_complete?: number
  location?: string
  url?: string
  categories?: string[]
  listId?: string
  /** UID of the task this becomes a subtask of; that task must be in the same list. */
  parentUid?: string
  /** Subcomponents such as the reminder (VALARM), as unfolded lines. */
  unknownComponents?: string[][]
}

/** A task read from a file: any other task field it carries is stored with it. */
export type ImportedTask = NewTask & Partial<Omit<Task, 'id'>>

export interface TaskImportMatch {
  id: string
  etag: string
}

export type TaskSyncOutcome = 'remote' | 'queued' | false

/**
 * How a move to another list ended. After 'failed', 'offline' and 'linked' the task is unchanged in
 * its list. 'copy-unknown' and 'kept-both' are MoveUnconfirmed: the task may be in both lists.
 */
export type TaskMoveOutcome = 'moved' | 'failed' | 'offline' | 'linked' | MoveUnconfirmed

interface TaskState {
  tasks: Task[]
  syncStatus: SyncStatus
}

/**
 * A task create the server did not acknowledge. `unconfirmed` is false only when nothing was
 * sent; otherwise the task may still exist remotely (a lost response), so it is never called absent.
 */
export class TaskSaveError extends Error {
  constructor(readonly unconfirmed: boolean) {
    super(unconfirmed ? 'Task save not confirmed' : 'Task not saved')
    this.name = 'TaskSaveError'
  }
}

interface TaskWriteOptions {
  /** This task only: its subtasks and parents are already taken care of. */
  alone?: boolean
  /** When a tree was finished, the same for each of its tasks. */
  finishedAt?: Date
  /** Add a timer stretch that is too long to be added unasked. */
  addLongStretch?: boolean
  /** Say nothing when the save fails; the caller tries again or says it. */
  quiet?: boolean
}

interface RepeatActions {
  addLongStretch?: boolean
  confirmEnd?: () => boolean
  onUndo?: (undo: () => Promise<TaskSyncOutcome>) => void
}

interface TaskActions {
  /**
   * Resolves once the server acknowledged the task, or once the create is held in the offline
   * queue; otherwise removes the temp task and rejects with TaskSaveError.
   */
  createTask: (task: NewTask) => Promise<Task>
  /**
   * Resolve with the sync outcome: 'remote' once the server accepted the change, 'queued' when it
   * is held in the offline queue, false when it was not saved (including a refusal). A change that
   * was not saved is taken back and said. `onChangedElsewhere`: it was refused because another
   * device changed the task; the list then shows that version.
   * With subtasks on, finishing a task finishes its open subtasks first and reopening it reopens
   * those finished with it, so a save that fails leaves the task itself as it was, for another try.
   */
  updateTask: (id: string, patch: Partial<Task>, onChangedElsewhere?: () => void, options?: TaskWriteOptions) => Promise<TaskSyncOutcome>
  /** With subtasks on, the subtasks are deleted first, and the task only once they all are. */
  deleteTask: (id: string, options?: Pick<TaskWriteOptions, 'alone'>) => Promise<TaskSyncOutcome>
  /** Starts or stops the timer. False when the change was not saved. */
  changeTimer: (id: string, step: 'start' | 'stop', addLongStretch?: boolean) => Promise<boolean>
  /**
   * Moves a task to another list, with `patch` applied to the copy. The original is deleted only
   * after the server confirmed the copy, and only if it is still what this list shows.
   */
  moveTask: (id: string, listId: string, patch?: Partial<Task>) => Promise<TaskMoveOutcome>
  toggleComplete: (id: string, actions?: RepeatActions) => Promise<void>
  /** Resolves the requested count only when every task was acknowledged; otherwise rejects with ImportIncompleteError. */
  /** `report` collects retry and failure facts for the screen's problem-report record. */
  importTasks: (newTasks: ImportedTask[], report?: ImportFacts, updates?: ReadonlyMap<number, TaskImportMatch>, current?: () => boolean) => Promise<number>
  syncFromRemote: (tasks: Task[]) => void
}

/** Source identity for a new task's dates, kept only where the matching date is set. */
function temporalSources(task: NewTask): Pick<Task, 'start_ical' | 'due_ical'> {
  return {
    ...(task.start_date && task.start_ical ? { start_ical: task.start_ical } : {}),
    ...(task.due_date && task.due_ical ? { due_ical: task.due_ical } : {}),
  }
}

/** A date patched without its source no longer matches the old source, so that source is dropped. */
function applyTaskPatch(task: Task, patch: Partial<Task>, { finishedAt, addLongStretch }: TaskWriteOptions = {}): Task {
  const updated = { ...task, ...patch, updated_at: new Date() }
  if ('start_date' in patch && !('start_ical' in patch)) delete updated.start_ical
  if ('due_date' in patch && !('due_ical' in patch)) delete updated.due_ical
  // Dated once, when the task is finished: a later edit keeps the date, reopening drops it.
  if (updated.completed !== task.completed) {
    updated.completed_at = updated.completed ? finishedAt ?? updated.updated_at : undefined
    // A timer ends with the task, also one that another app left running when it finished the task.
    const lines = stopTaskTimer({ ...task, unknownProperties: updated.unknownProperties }, updated.updated_at, addLongStretch)
    if (lines) updated.unknownProperties = lines
  }
  return updated
}

// A second tap while the subtasks are being saved must not finish the task on its own, and another
// edit of the task waits until they are saved.
const savingTrees = new Map<string, Promise<void>>()

/** Returns what ends the wait. */
function holdTree(id: string): () => void {
  let release!: () => void
  savingTrees.set(id, new Promise((resolve) => { release = resolve }))
  return () => {
    savingTrees.delete(id)
    release()
  }
}

const inSeconds = (date: Date) => Math.floor(date.getTime() / 1000)

/**
 * The other tasks that change when `task` is finished or reopened. Repeating and cancelled subtasks
 * are left alone. Reopening reaches the parents and only those subtasks that were finished with it,
 * so work finished earlier stays finished. COMPLETED is saved in whole seconds.
 */
function finishedTogether(task: Task, tasks: readonly Task[], finishing: boolean): Task[] {
  const tree = taskTree(tasks)
  const below = taskDescendants(tree, task.id)
  if (finishing) return below.filter((t) => !t.completed && t.status !== 'cancelled' && !isRepeatingTask(t))
  const at = task.completed_at
  return [
    ...below.filter((t) => t.completed && at && t.completed_at && inSeconds(t.completed_at) === inSeconds(at)),
    ...taskAncestors(tree, task.id).filter((t) => t.completed),
  ]
}

const completionPatch = (completed: boolean) => ({
  completed,
  status: completed ? 'completed' as const : 'needs-action' as const,
  percent_complete: completed ? 100 : 0,
})

function defaultTaskListId(): string | undefined {
  const { lists, activeListId } = useTaskListStore.getState()
  if (activeListId !== 'all' && lists.some((list) => list.id === activeListId)) return activeListId
  return lists[0]?.id
}

/**
 * Creates still waiting for the server, keyed by the temporary local id. Each
 * resolves to the acknowledged item UID, or null when the create was not
 * acknowledged (queued offline or failed).
 */
const savingCreates = new Map<string, Promise<string | null>>()
// Only a successor typed on this exact optimistic task waits for its save.
const savingTaskEdits = new WeakMap<Task, Promise<TaskSyncOutcome>>()
// A later optimistic edit can be based on an earlier edit that also failed.
const refusedTaskEdits = new WeakMap<Task, Task>()
/** `task` as it was before the edits that were refused. */
function beforeRefusedEdits(task: Task): Task {
  let restored = task
  for (let earlier = refusedTaskEdits.get(restored); earlier; earlier = refusedTaskEdits.get(restored)) restored = earlier
  return restored
}
export function isPendingTaskCreate(id: string): boolean {
  return savingCreates.has(id)
}


/**
 * The id to sync an edit or delete under. A task edited while its create is
 * still in flight has only a temporary id with no Etebase item behind it yet,
 * so wait for the create and use the item UID it was given (the temporary id
 * if the create was not acknowledged). Without a pending create this returns
 * the id synchronously: the caller must not yield before capturing its
 * account. After a wait, the caller must still check that its account epoch
 * is current before reading any account state.
 */
function syncTargetId(id: string): string | Promise<string> {
  const saving = savingCreates.get(id)
  if (!saving) return id
  return saving.then((itemUid) => itemUid ?? id)
}

/**
 * Whether the saved item still holds the shown task. An edit that is not saved yet, or a synced
 * change the list does not show yet, makes them differ. Timestamps are left out: a task imported
 * without them gets new ones each time it is parsed.
 */
function showsSavedTask(core: typeof import('@silentsuite/core'), shown: Task, source: string): boolean {
  const at = new Date(0)
  const compared = (content: string) => core.serializeTask({ ...core.deserializeTask(content), created_at: at, updated_at: at, completed_at: at })
  return compared(core.serializeTask(shown)) === compared(source)
}

/** Read the task lists again after a refused write, so the list shows what the server holds. */
async function refreshAfterConflict(accountEpoch: number): Promise<void> {
  try {
    const live = useEtebaseStore.getState()
    if (live.syncEngine?.appliesSnapshots) {
      await live.syncEngine.refreshSnapshots(['etebase.vtodo'])
      return
    }
    const items = await live.refreshCollection('tasks')
    const { deserializeTask } = await import('@silentsuite/core')
    if (!isCurrentAccountEpoch(accountEpoch) || useEtebaseStore.getState().domainLoadState?.tasks !== 'loaded') return
    useTaskStore.getState().syncFromRemote(parseRemoteItems('tasks', items, (item) => ({
      ...deserializeTask(item.content), id: item.uid, listId: item.collectionUid,
    })))
  } catch (err) {
    if (isCurrentAccountEpoch(accountEpoch)) console.error('[task-store] Failed to read the tasks again', getSafeErrorDetails(err))
  }
}

async function syncTaskEdit(
  id: string, updated: Task, accountEpoch: number, previous: Task, copyGeneration?: string, onChangedElsewhere?: () => void, quiet = false,
): Promise<TaskSyncOutcome> {
  const sayFailed = (message: string) => { if (!quiet) showErrorToast(message) }
  // One write at a time: an edit made on top of an earlier one would otherwise conflict with it.
  // It holds that edit too, so when that one did not get through, both are sent here.
  const pending = savingTaskEdits.get(previous)
  if (pending && !await pending && copyGeneration) return false
  // Yield only for a pending create, and drop the sync if another account
  // took over while waiting, before reading any account state below.
  const target = syncTargetId(id)
  const targetId = typeof target === 'string' ? target : await target
  if (!isCurrentAccountEpoch(accountEpoch)) return false
  // Sync to Etebase
  const etebase = useEtebaseStore.getState()
  // A completion waiting for an earlier save must never fall through to
  // an unconditional write after the user removes or replaces the copy.
  if (copyGeneration && etebase.offlineCopy?.generation !== copyGeneration) {
    sayFailed('Failed to save task. Sync and try again.')
    return false
  }
  if (etebase.account) {
    const itemInCache = etebase.itemCache.has(targetId)
    if (itemInCache) {
      try {
        const { serializeTask } = await import('@silentsuite/core')
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        const content = serializeTask(updated)
        const current = useEtebaseStore.getState()
        if (current.account !== etebase.account || current.offlineCopy?.generation !== etebase.offlineCopy?.generation ||
          (etebase.offlineCopy && current.itemCache.get(targetId) !== etebase.itemCache.get(targetId))) return false
        let changed = false
        const outcome = await etebase.updateItem('tasks', targetId, content, {
          taskBase: serializeTask(beforeRefusedEdits(previous)),
          ...(copyGeneration || quiet ? { suppressErrorToast: true } : {}),
          onRefused: (reason) => { changed = reason === 'changed' },
        })
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        if (changed) {
          onChangedElsewhere?.()
          return false
        }
        if (copyGeneration && !outcome) sayFailed('Failed to save task. Sync and try again.')
        void useLabelSuggestionsStore.getState().recordUsage('tasks', updated.categories ?? [])
        return outcome
      } catch (err) {
        console.error('[task-store] Failed to sync task update to Etebase', getSafeErrorDetails(err))
        sayFailed('Failed to save task. Please try again.')
        return false
      }
    } else {
      const guard = captureOfflineQueueAccountGuard(etebase)
      if (!guard) return false
      if (copyGeneration) {
        const { serializeTask } = await import('@silentsuite/core')
        assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
        return etebase.updateItem('tasks', targetId, serializeTask(updated), {
          collectionUid: updated.listId, taskBase: serializeTask(previous),
        })
      }
      // Item was created offline — enqueue update with tempId so compaction merges into create
      const { serializeTask } = await import('@silentsuite/core')
      assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
      const content = serializeTask(updated)
      assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
      try {
        await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: updated.listId, content, tempId: id }, guard)
        assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
        return 'queued'
      } catch (error) {
        if (isOfflineQueueBoundaryCancellation(error)) return false
        if (!isQueueStorageFailure(error)) throw error
        // The queue did not take the edit (a full disk): said, as for a send that failed.
        try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return false }
        console.error('[task-store] Failed to queue task update', getSafeErrorDetails(error))
        sayFailed('Failed to save task. Please try again.')
        return false
      }
    }
  }
  sayFailed('Failed to save task. Please try again.')
  return false
}

// Import replaces a specific server revision. An ordinary edit can be queued or
// rebased, so use the conditional transaction directly and never queue a replacement.
async function replaceImportedTask(
  core: typeof import('@silentsuite/core'),
  task: Task,
  { id, etag }: TaskImportMatch,
  onDispatch: () => void,
  importCurrent?: () => boolean,
): Promise<boolean> {
  const etebase = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard(etebase)
  const collection = etebase.collections.tasks.find(list => list.uid === task.listId)
  const item = etebase.itemCache.get(id)
  const shown = useTaskStore.getState().tasks.find(t => t.id === id)
  if (!guard || !collection || !item || !shown || !etag || shown.listId !== task.listId) return false
  const current = () => {
    const live = useEtebaseStore.getState()
    assertOfflineQueueAccountGuard(guard, live)
    const auth = useAuthStore.getState()
    return live.account === etebase.account && live.collections.tasks.includes(collection)
      && auth.canWrite() && listTakesMoves({ id: collection.uid, accessLevel: collection.accessLevel }, auth.hostedPlan)
      && live.itemCollectionMap.get(id) === collection.uid && live.itemCache.get(id) === item
      && !item.isDeleted && core.savedRevisionOf(item) === etag
      && useTaskStore.getState().tasks.includes(shown) && !savingTaskEdits.has(shown)
  }
  if (!current()) return false
  const raw = await item.getContent()
  const source = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
  if (storedItemKey(source, 'VTODO') !== itemKey(task) || !showsSavedTask(core, shown, source)) return false
  const result = await core.updateItemIfUnchanged(etebase.account, collection, item, core.serializeTask(task), undefined, {
    etagOverride: etag,
    beforeDispatch: async () => {
      const queued = await readOutstanding({ collectionType: 'tasks', itemUid: id }, guard)
      if (queued.length || !current() || (importCurrent && !importCurrent())) throw new Error('Task changed before import')
      onDispatch()
    },
  })
  if (result.kind !== 'saved') {
    if (isCurrentAccountEpoch(guard.accountEpoch) && useEtebaseStore.getState().account === etebase.account) {
      await refreshAfterConflict(guard.accountEpoch)
    }
    return false
  }
  if (current()) {
    useEtebaseStore.setState(state => ({ itemCache: new Map(state.itemCache).set(id, result.item) }))
    useTaskStore.setState(state => ({ tasks: state.tasks.map(t => t === shown ? { ...task, id } : t) }))
  }
  return true
}

export const useTaskStore = create<TaskState & TaskActions>()(
    (set, get) => ({
      tasks: [],
      syncStatus: 'synced' as SyncStatus,

      createTask: async (newTask: NewTask) => {
        // Refused before anything is listed or sent: a known, definite non-save.
        if (!useAuthStore.getState().canWrite()) throw new TaskSaveError(false)
        const tempId = crypto.randomUUID()
        const now = new Date()
        const task: Task = {
          id: tempId,
          uid: tempId,
          title: newTask.title,
          description: newTask.description ?? '',
          start_date: newTask.start_date ?? null,
          due_date: newTask.due_date ?? null,
          ...temporalSources(newTask),
          priority: newTask.priority ?? 'medium',
          completed: newTask.completed ?? false,
          status: newTask.status ?? (newTask.completed ? 'completed' : 'needs-action'),
          ...(newTask.completed ? { completed_at: now } : {}),
          percent_complete: newTask.percent_complete ?? (newTask.completed ? 100 : 0),
          location: newTask.location ?? '',
          url: newTask.url ?? '',
          categories: newTask.categories ?? [],
          listId: newTask.listId ?? defaultTaskListId(),
          ...(newTask.unknownComponents?.length ? { unknownComponents: newTask.unknownComponents } : {}),
          ...(newTask.parentUid ? { unknownProperties: withTaskParent({}, newTask.parentUid) } : {}),
          created_at: now,
          updated_at: now,
        }

        // Optimistic local update
        set((state) => ({ tasks: [...state.tasks, task] }))
        // An unacknowledged temp task would vanish on the next refresh; the caller keeps the draft.
        const withdraw = (unconfirmed: boolean): never => {
          set((state) => {
            const remaining = state.tasks.filter((t) => t.id !== tempId)
            return remaining.length === state.tasks.length ? state : { tasks: remaining }
          })
          throw new TaskSaveError(unconfirmed)
        }

        let settleCreate!: (itemUid: string | null) => void
        savingCreates.set(tempId, new Promise((resolve) => { settleCreate = resolve }))
        let acknowledgedUid: string | null = null
        try {
          // Sync to Etebase
          const etebase = useEtebaseStore.getState()
          if (!etebase.account) return withdraw(false)
          let dispatched = false
          try {
            const { serializeTask } = await import('@silentsuite/core')
            const content = serializeTask(task)
            dispatched = true
            const itemUid = await etebase.createItem('tasks', content, tempId, task.listId)
            if (itemUid) {
              void useLabelSuggestionsStore.getState().recordUsage('tasks', task.categories ?? [])
              // Replace temp id with real Etebase item UID
              set((state) => ({
                tasks: state.tasks.map((t) =>
                  t.id === tempId ? { ...t, id: itemUid } : t,
                ),
              }))
              acknowledgedUid = itemUid
              return { ...task, id: itemUid }
            }
          } catch (err) {
            console.error('[task-store] Failed to sync new task to Etebase', getSafeErrorDetails(err))
            showErrorToast('Failed to save task. Please try again.')
          }

          // Not acknowledged. A create admitted to the offline queue is durable local custody
          // awaiting replay, so the temp task stays; anything else may or may not exist remotely.
          if (dispatched) {
            const guard = captureOfflineQueueAccountGuard(etebase)
            if (guard) {
              try {
                const outstanding = await readOutstanding({ collectionType: 'tasks', itemUid: tempId }, guard)
                if (outstanding.some((entry) => entry.type === 'create')) return task
              } catch {
                // An unreadable queue proves nothing: the create stays unconfirmed.
              }
            }
          }
          return withdraw(dispatched)
        } finally {
          savingCreates.delete(tempId)
          settleCreate(acknowledgedUid)
        }
      },

      updateTask: async (id, patch, onChangedElsewhere, options = {}) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const accountEpoch = getAccountEpoch()
        const pendingCreate = isAndroidBundle ? savingCreates.get(id) : undefined
        if (pendingCreate) {
          // Edit the acknowledged task so an ID change cannot strand the rollback.
          const itemUid = await pendingCreate
          return itemUid && isCurrentAccountEpoch(accountEpoch) ? get().updateTask(itemUid, patch, onChangedElsewhere, options) : false
        }
        const { tasks } = get()
        const index = tasks.findIndex((t) => t.id === id)
        if (index === -1) return false

        const previous = tasks[index]!
        const savingTree = options.alone ? undefined : savingTrees.get(id)
        if (savingTree) {
          await savingTree
          if (!isCurrentAccountEpoch(accountEpoch)) return false
          // Lines worked out before the task was finished would start its ended timer again: refused,
          // so the caller says so or works them out again.
          const linesChanged = get().tasks.find((t) => t.id === id)?.unknownProperties !== previous.unknownProperties
          return patch.unknownProperties && linesChanged ? false : get().updateTask(id, patch, onChangedElsewhere, options)
        }
        if (!options.alone && patch.completed !== undefined && patch.completed !== previous.completed && subtasksOn()) {
          const finishing = patch.completed
          const others = finishedTogether(previous, tasks, finishing)
          if (others.length > 0) {
            const finishedAt = new Date()
            const release = holdTree(id)
            try {
              const saved = await Promise.all(others.map((other) =>
                get().updateTask(other.id, completionPatch(finishing), undefined, { alone: true, finishedAt })))
              if (!saved.every(Boolean) || !isCurrentAccountEpoch(accountEpoch)) return false
            } finally {
              release()
            }
            return get().updateTask(id, patch, onChangedElsewhere, { ...options, alone: true, finishedAt })
          }
        }
        const { offlineCopy } = useEtebaseStore.getState()
        const updated = applyTaskPatch(previous, patch, options)
        const next = [...tasks]
        next[index] = updated
        set({ tasks: next })

        let outcome: TaskSyncOutcome = false
        let changed = false
        try {
          const saving = syncTaskEdit(id, updated, accountEpoch, previous, offlineCopy?.generation, () => { changed = true }, options.quiet)
          savingTaskEdits.set(updated, saving)
          outcome = await saving
        } catch (error) {
          if (!isAndroidBundle) throw error
          if (isCurrentAccountEpoch(accountEpoch) && !options.quiet) showErrorToast('Failed to save task. Please try again.')
        } finally {
          savingTaskEdits.delete(updated)
          if (!outcome && isCurrentAccountEpoch(accountEpoch)) {
            refusedTaskEdits.set(updated, previous)
            // A newer edit or refresh owns its own object and survives this refusal. The create of a
            // new task may have replaced its id meanwhile; the edit is still known by its time.
            set((state) => {
              const shown = state.tasks.find((entry) => entry.updated_at === updated.updated_at)
              if (!shown) return state
              const restored = { ...beforeRefusedEdits(previous), id: shown.id }
              return { tasks: state.tasks.map((entry) => entry === shown ? restored : entry) }
            })
          }
        }
        if (changed) {
          await refreshAfterConflict(accountEpoch)
          onChangedElsewhere?.()
        }
        return outcome
      },

      changeTimer: async (id, step, addLongStretch) => {
        const accountEpoch = getAccountEpoch()
        const now = new Date()
        // Worked out again for each try: a timer another device started or stopped meanwhile is
        // neither started twice nor counted twice.
        const save = async (quiet: boolean): Promise<boolean> => {
          const task = get().tasks.find((t) => t.id === id)
          if (!task) return false
          const lines = step === 'start' ? startTaskTimer(task, now) : stopTaskTimer(task, now, addLongStretch)
          return !lines || Boolean(await get().updateTask(id, { unknownProperties: lines }, () => { refreshed = true }, { quiet }))
        }
        let refreshed = false
        if (await save(true)) return true
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        // With an offline copy a task changed elsewhere is refused without being read again.
        if (!refreshed) await refreshAfterConflict(accountEpoch)
        return isCurrentAccountEpoch(accountEpoch) && save(false)
      },

      deleteTask: async (id, options) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        if (!options?.alone && subtasksOn()) {
          const startedFor = getAccountEpoch()
          // One after the other, deepest first: whatever fails, no subtask is left without its parent.
          // A task still being created gets its final id meanwhile, so each is looked up again.
          const idNow = (task: Task) => {
            const { tasks } = get()
            return (tasks.find((t) => t.id === task.id) ?? tasks.find((t) => t.uid === task.uid && t.listId === task.listId))?.id
          }
          const task = get().tasks.find((t) => t.id === id)
          for (const subtask of taskDescendants(taskTree(get().tasks), id)) {
            const subtaskId = idNow(subtask)
            if (!subtaskId) continue
            if (!await get().deleteTask(subtaskId, { alone: true }) || !isCurrentAccountEpoch(startedFor)) return false
          }
          id = (task && idNow(task)) ?? id
        }
        const shown = get().tasks.find((t) => t.id === id)
        set((state) => ({ tasks: state.tasks.filter((t) => t.id !== id) }))

        // Yield only for a pending create, and drop the sync if another account
        // took over while waiting, before reading any account state below.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        // An edit made here just before is no other device's: the delete follows it.
        const saving = shown && savingTaskEdits.get(shown)
        if (saving) {
          await saving.catch(() => false)
          if (!isCurrentAccountEpoch(accountEpoch)) return false
        }
        const taskToDelete = shown && beforeRefusedEdits(shown)
        // Sync to Etebase
        const etebase = useEtebaseStore.getState()
        if (etebase.account) {
          // Check if item exists in etebase cache — if not, it may be an offline-created item
          const itemInCache = etebase.itemCache.has(targetId)
          if (itemInCache) {
            try {
              let changed = false
              const deleted = await etebase.deleteItem('tasks', targetId, {
                shownTask: taskToDelete,
                onRefused: (reason) => { changed = reason === 'changed' },
              })
              // Neither sent nor queued (a full disk, a server error; deleteItem has said why): the
              // task is shown again, unless another account took over meanwhile.
              if (deleted === false && isCurrentAccountEpoch(accountEpoch) && useEtebaseStore.getState().account === etebase.account && taskToDelete) {
                set((state) => (state.tasks.some((t) => t.id === targetId) ? state : { tasks: [...state.tasks, { ...taskToDelete, id: targetId }] }))
                if (changed) await refreshAfterConflict(accountEpoch)
              }
              return deleted
            } catch (err) {
              console.error('[task-store] Failed to sync task deletion to Etebase', getSafeErrorDetails(err))
              showErrorToast('Failed to delete task. Please try again.')
              return false
            }
          } else {
            const guard = captureOfflineQueueAccountGuard(etebase)
            if (!guard) return false
            // Item was created offline and not yet synced — enqueue delete with tempId for compaction
            try {
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
              await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: taskToDelete?.listId, tempId: id }, guard)
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
              return 'queued'
            } catch (error) {
              if (isOfflineQueueBoundaryCancellation(error)) return false
              try { assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState()) } catch { return false }
              // The queue did not take the delete (a full disk): the task stays and the failure is said.
              console.error('[task-store] Failed to queue task deletion', getSafeErrorDetails(error))
              if (taskToDelete) set((state) => (state.tasks.some((t) => t.id === id) ? state : { tasks: [...state.tasks, taskToDelete] }))
              showErrorToast('Failed to delete task. Please try again.')
              return false
            }
          }
        }
        return false
      },

      moveTask: async (id, listId, patch = {}) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const accountEpoch = getAccountEpoch()
        const shown = get().tasks.find((t) => t.id === id)
        const { lists } = useTaskListStore.getState()
        const { hostedPlan } = useAuthStore.getState()
        const source = findItemCollection(lists, shown?.listId)
        const target = lists.find((list) => list.id === listId)
        if (!shown || !source || source.id === listId) return 'failed'
        if (!listTakesMoves(source, hostedPlan) || !listTakesMoves(target, hostedPlan)) return 'failed'
        if (blocksTaskMove(shown, get().tasks, subtasksOn())) return 'linked'
        // Not queued: a queued move would delete the original without checking that it is unchanged.
        if (!navigator.onLine) return 'offline'

        const etebase = useEtebaseStore.getState()
        const item = etebase.itemCache.get(id)
        const guard = captureOfflineQueueAccountGuard(etebase)
        if (!guard || !item || item.isDeleted || etebase.itemCollectionMap.get(id) !== source.id) return 'failed'
        let unconfirmed: MoveUnconfirmed | undefined
        try {
          const core = await import('@silentsuite/core')
          // The copy's content and the revision the original is deleted at come from the same item.
          const revision = core.savedRevisionOf(item)
          const raw = await item.getContent()
          const saved = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
          const waiting = await readOutstanding({ collectionType: 'tasks', itemUid: id }, guard)
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          const current = get().tasks.find((t) => t.id === id)
          if (!revision || waiting.length > 0 || !current || !showsSavedTask(core, current, saved)
            || useEtebaseStore.getState().itemCache.get(id) !== item) return 'failed'

          // A move alone is not an edit: the content travels as it is.
          const edited = Object.keys(patch).length > 0 || taskParentUid(current) !== undefined
          const patched = edited ? applyTaskPatch(current, patch) : current
          // Its parent stays behind, and parents are only looked up in the same list.
          const moving = taskParentUid(patched) === undefined ? patched : { ...patched, unknownProperties: withTaskParent(patched, null) }
          const movedId = await etebase.moveItem('tasks', id, edited ? core.serializeTask(moving) : saved, listId, source.id, undefined, {
            sourceRevision: revision,
            keepBothOnNetworkError: true,
            suppressErrorToast: true,
            onUnconfirmed: (state) => { unconfirmed = state },
          })
          if (!isCurrentAccountEpoch(accountEpoch)) return 'failed'
          if (unconfirmed === 'kept-both') {
            showErrorToast('Move not confirmed: the task may be in both task lists. Check after the next sync.', { stay: true })
          }
          if (!movedId) return unconfirmed ?? 'failed'
          const moved: Task = { ...moving, id: movedId, listId }
          // A sync during the move may have removed the original or listed the copy already.
          set((state) => {
            const others = state.tasks.filter((t) => t.id !== movedId)
            return { tasks: others.some((t) => t.id === id) ? others.map((t) => (t.id === id ? moved : t)) : [...others, moved] }
          })
          if (patch.categories) void useLabelSuggestionsStore.getState().recordUsage('tasks', patch.categories)
          return 'moved'
        } catch (err) {
          if (isCurrentAccountEpoch(accountEpoch)) console.error('[task-store] Failed to move task', getSafeErrorDetails(err))
          return unconfirmed ?? 'failed'
        }
      },

      toggleComplete: async (id, actions) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const pendingCreate = isAndroidBundle ? savingCreates.get(id) : undefined
        if (pendingCreate) {
          const accountEpoch = getAccountEpoch()
          const itemUid = await pendingCreate
          if (itemUid && isCurrentAccountEpoch(accountEpoch)) await get().toggleComplete(itemUid, actions)
          return
        }
        const { tasks } = get()
        const index = tasks.findIndex((t) => t.id === id)
        if (index === -1) return

        const task = tasks[index]!
        if (savingTrees.has(id)) return
        const nextCompleted = !task.completed
        const completion = completionPatch(nextCompleted)
        const addLongStretch = actions?.addLongStretch
        if (!nextCompleted || !isRepeatingTask(task)) {
          await get().updateTask(id, completion, undefined, { addLongStretch })
          return
        }

        const next = nextTaskOccurrence(task)
        if (next === 'confirm' && !actions?.confirmEnd?.()) return
        const epoch = getAccountEpoch()
        const subtasks = subtasksOn() ? taskDescendants(taskTree(tasks), id) : []
        if (typeof next === 'string') {
          if (subtasks.length > 0) {
            await get().updateTask(id, completion, undefined, { addLongStretch })
            return
          }
        } else {
          // The next date starts with every subtask open again. The task itself moves on last.
          const finished = subtasks.filter((t) => t.completed)
          if (finished.length > 0) {
            const release = holdTree(id)
            try {
              const reopened = await Promise.all(finished.map((t) => get().updateTask(t.id, completionPatch(false), undefined, { alone: true })))
              // Changed meanwhile, the task has another next date: ticking it again works that out.
              if (!reopened.every(Boolean) || !isCurrentAccountEpoch(epoch) || !get().tasks.includes(task)) return
            } finally {
              release()
            }
          }
          const lines = stopTaskTimer({ ...task, ...next }, new Date(), addLongStretch)
          if (lines) next.unknownProperties = lines
        }
        const saving = get().updateTask(id, typeof next === 'string' ? completion : next, undefined, { addLongStretch })
        // Capture the optimistic object before awaiting sync. Undo must never replace a newer edit.
        const saved = get().tasks.find(entry => entry.id === id)
        // No Undo with subtasks: it could not bring back which of them were finished, and when.
        if (await saving && saved && subtasks.length === 0 && isCurrentAccountEpoch(epoch)) {
          actions?.onUndo?.(async () => {
            if (!isCurrentAccountEpoch(epoch) || !get().tasks.includes(saved)) return false
            return get().updateTask(id, task)
          })
        }
      },

      importTasks: async (newTasks, facts, updates, current) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        if (newTasks.length === 0) return 0
        const importEpoch = getAccountEpoch()

        const now = new Date()
        const tasks: Task[] = newTasks.map((nt) => {
          const tempId = crypto.randomUUID()
          return {
            ...nt,
            id: tempId,
            uid: nt.uid ?? tempId,
            title: nt.title,
            description: nt.description ?? '',
            start_date: nt.start_date ?? null,
            due_date: nt.due_date ?? null,
            ...temporalSources(nt),
            priority: nt.priority,
            completed: nt.completed ?? false,
            status: nt.status ?? (nt.completed ? 'completed' : 'needs-action'),
            percent_complete: nt.percent_complete ?? (nt.completed ? 100 : 0),
            location: nt.location ?? '',
            url: nt.url ?? '',
            categories: nt.categories ?? [],
            listId: nt.listId ?? defaultTaskListId(),
            created_at: nt.created_at ?? now,
            updated_at: nt.updated_at ?? now,
          }
        })

        // Replacements leave the original visible until the server confirms the transaction.
        const creates = tasks.filter((_, position) => !updates?.has(position))
        if (creates.length) set((state) => ({ tasks: [...state.tasks, ...creates] }))

        // Batch sync to Etebase. Input positions the server acknowledged; the rest are rolled back.
        const acknowledged = new Set<number>()
        let uncertain = false
        const etebase = useEtebaseStore.getState()
        if (etebase.account) {
          try {
            const core = await import('@silentsuite/core')
            for (const [position, match] of updates ?? []) {
              assertCurrentAccountEpoch(importEpoch)
              let dispatched = false
              try {
                if (await replaceImportedTask(core, tasks[position]!, match, () => { dispatched = true }, current)) {
                  acknowledged.add(position)
                }
              } catch (error) {
                if (facts) facts.error = error
                uncertain = dispatched
                break
              }
            }
            const groups = new Map<string | undefined, number[]>()
            tasks.forEach((task, position) => {
              if (updates?.has(position)) return
              const group = groups.get(task.listId)
              if (group) group.push(position)
              else groups.set(task.listId, [position])
            })

            for (const [targetCollectionUid, positions] of groups) {
              if (!isCurrentAccountEpoch(importEpoch)) break
              const contents = positions.map((position) => ({
                content: core.serializeTask(tasks[position]!),
                tempId: tasks[position]!.id,
              }))
              const alreadyUncertain: boolean = uncertain
              uncertain = true
              // Guided uploads must stop between batches and cannot be queued for a later plan.
              let unconfirmed = false
              const uids = await etebase.createItemsBatch('tasks', contents, targetCollectionUid, undefined, {
                report: facts,
                fileImport: current ? {
                  current,
                  onSettled: results => { unconfirmed = results.some(result => result.outcome === 'uncertain') },
                } : undefined,
              })
              if (!isCurrentAccountEpoch(importEpoch)) break
              // Each acknowledged task takes its item id and keeps its own VTODO UID.
              const itemIds = new Map<string, string>()
              positions.forEach((position, index) => {
                const itemUid = uids[index]
                if (!itemUid) return
                itemIds.set(tasks[position]!.id, itemUid)
                acknowledged.add(position)
              })
              uncertain = alreadyUncertain || (current ? unconfirmed : itemIds.size !== positions.length)
              if (itemIds.size === 0) continue
              set((state) => ({
                tasks: state.tasks.map((t) => {
                  const itemUid = itemIds.get(t.id)
                  return itemUid ? { ...t, id: itemUid } : t
                }),
              }))
            }
          } catch (err) {
            console.error('[task-store] Failed to batch import tasks', getSafeErrorDetails(err))
          }
        }

        assertCurrentAccountEpoch(importEpoch)
        if (acknowledged.size === tasks.length) return tasks.length
        const unsaved = tasks.map((_, position) => position).filter((position) => !acknowledged.has(position))
        // Unacknowledged temp tasks would vanish on the next refresh; the importer keeps their input.
        const tempIds = new Set(unsaved.map((position) => tasks[position]!.id))
        set((state) => {
          const remaining = state.tasks.filter((t) => !tempIds.has(t.id))
          return remaining.length === state.tasks.length ? state : { tasks: remaining }
        })
        throw new ImportIncompleteError(acknowledged.size, unsaved, uncertain)
      },

      syncFromRemote: (remoteTasks: Task[]) => {
        set({ tasks: remoteTasks, syncStatus: 'synced' })
      },
    }),
)

export type { NewTask }
