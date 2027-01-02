// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { deserializeTask, taskParentUid, taskTimeRecord, type Task } from '@silentsuite/core'
import { useTaskStore } from '../use-task-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useAuthStore } from '../use-auth-store'
import { useExperimentalStore } from '../use-experimental-store'
import { useTaskListStore } from '../use-task-list-store'
import { blocksTaskMove } from '@/app/lib/task-move'
import { TEST_FINGERPRINT } from './offline-queue-store-test-utils'

const toasts = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toasts)
vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: { getState: () => ({ isOnline: true, simulateSyncCycle: vi.fn() }) },
}))
const onLine = vi.hoisted(() => {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  return original
})
afterAll(() => {
  if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
  else delete (globalThis.navigator as any).onLine
})

type Change = Partial<Task> & { parent?: string; lines?: string[] }
function task(id: string, { parent, lines = [], ...change }: Change = {}): Task {
  const at = new Date('2027-01-01T08:00:00Z')
  const unknownProperties = [...(parent ? [`RELATED-TO:${parent}`] : []), ...lines]
  return {
    id, uid: id, title: id, description: '', start_date: null, due_date: null, priority: 'none', completed: false,
    status: 'needs-action', percent_complete: 0, location: '', url: '', categories: [], listId: 'list',
    created_at: at, updated_at: at, ...(unknownProperties.length ? { unknownProperties } : {}), ...change,
  } as Task
}
const done = (at = '2027-01-01T09:00:00.700Z'): Change => ({ completed: true, status: 'completed', percent_complete: 100, completed_at: new Date(at) })
const monday: Change = { due_date: new Date(2027, 0, 4), due_ical: { kind: 'date', value: '20270104' } }
const shown = (id: string) => useTaskStore.getState().tasks.find((t) => t.id === id)!
const finished = () => useTaskStore.getState().tasks.filter((t) => t.completed).map((t) => t.id).sort()

/** Ids whose next write the server refuses, and every write in order. */
let refused: Set<string>
let writes: string[]
let answer: 'remote' | 'queued'

function open(tasks: Task[], { subtasks = true, timeTracking = true } = {}) {
  refused = new Set()
  writes = []
  answer = 'remote'
  toasts.showErrorToast.mockReset()
  const write = (kind: string) => async (_type: string, id: string) => {
    writes.push(`${kind} ${id}`)
    return refused.has(id) ? false : answer
  }
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useEtebaseStore.setState({
    account: {}, accountFingerprint: TEST_FINGERPRINT, itemCache: new Map(tasks.map((t) => [t.id, {}])),
    updateItem: vi.fn(write('update')), deleteItem: vi.fn(write('delete')),
  } as any)
  useAuthStore.setState({ canWrite: () => true } as any)
  useExperimentalStore.setState({
    hydrated: true, subtasksAccounts: subtasks ? [TEST_FINGERPRINT] : [], timeTrackingAccounts: timeTracking ? [TEST_FINGERPRINT] : [],
  })
  useTaskStore.setState({ tasks, syncStatus: 'synced' })
}
const store = () => useTaskStore.getState()

// root > (a > a1), b
const tree = () => [task('root'), task('a', { parent: 'root' }), task('a1', { parent: 'a' }), task('b', { parent: 'root' })]

describe('finishing a task with subtasks', () => {
  it('finishes all of them with one time, the task itself last', async () => {
    open(tree())
    await store().toggleComplete('root')
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
    expect(writes.at(-1)).toBe('update root')
    expect(new Set(store().tasks.map((t) => t.completed_at!.getTime())).size).toBe(1)
  })

  it.each(['a1', 'a', 'b'])('stays open when %s is refused, and a second try finishes the rest', async (id) => {
    open(tree())
    refused.add(id)
    await store().toggleComplete('root')
    expect(shown('root').completed).toBe(false)
    expect(shown(id).completed).toBe(false)
    expect(writes).not.toContain('update root')
    refused.clear()
    writes = []
    await store().toggleComplete('root')
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
    expect(writes).toEqual([`update ${id}`, 'update root'])
  })

  it('never moves a repeating subtask on, also not on a second try, and leaves a cancelled one', async () => {
    open([task('root'), task('weekly', { parent: 'root', ...monday, lines: ['RRULE:FREQ=WEEKLY;COUNT=5'] }),
      task('dropped', { parent: 'root', status: 'cancelled' }), task('b', { parent: 'root' })])
    const weekly = shown('weekly')
    refused.add('root')
    await store().toggleComplete('root')
    refused.clear()
    await store().toggleComplete('root')
    expect(finished()).toEqual(['b', 'root'])
    expect(shown('weekly')).toBe(weekly)
    expect(shown('dropped').status).toBe('cancelled')
  })

  it('follows the same rule from the editor and Plan your day, which use updateTask', async () => {
    open(tree())
    await store().updateTask('root', { completed: true, status: 'completed', percent_complete: 100, title: 'New' })
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
    expect(shown('root').title).toBe('New')
  })

  it('ignores a second tap while the subtasks are being saved', async () => {
    open(tree())
    await Promise.all([store().toggleComplete('root'), store().toggleComplete('root')])
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
    expect(writes).toHaveLength(4)
  })

  it('keeps an edit made while the subtasks are being saved', async () => {
    open(tree())
    const finishing = store().toggleComplete('root')
    await expect(store().updateTask('root', { priority: 'high' })).resolves.toBe('remote')
    await finishing
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
    expect(shown('root').priority).toBe('high')
  })

  it('keeps that edit also when a subtask is refused', async () => {
    open(tree())
    refused.add('b')
    const finishing = store().toggleComplete('root')
    await expect(store().updateTask('root', { priority: 'high' })).resolves.toBe('remote')
    await finishing
    expect(shown('root')).toMatchObject({ completed: false, priority: 'high' })
  })

  it('refuses lines worked out before the timer ended with the task', async () => {
    const lines = ['RELATED-TO:x', `X-SILENTSUITE-TIMER-START:${new Date(Date.now() - 600_000).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`]
    open([task('root', { lines }), task('a', { parent: 'root' })])
    const finishing = store().toggleComplete('root')
    await expect(store().updateTask('root', { unknownProperties: lines.slice(1) })).resolves.toBe(false)
    await finishing
    expect(taskTimeRecord(shown('root'))).toEqual({ spent: 600 })
  })

  it('takes queued offline writes as saved', async () => {
    open(tree())
    answer = 'queued'
    await store().toggleComplete('root')
    expect(finished()).toEqual(['a', 'a1', 'b', 'root'])
  })

  it('changes only the task itself while subtasks are off', async () => {
    open(tree(), { subtasks: false })
    await store().toggleComplete('root')
    expect(finished()).toEqual(['root'])
    expect(writes).toEqual(['update root'])
  })
})

describe('reopening', () => {
  it('reopens what was finished with the task, in whole seconds as saved, and nothing else', async () => {
    open([task('root', done('2027-01-01T09:00:00.000Z')), task('same', { parent: 'root', ...done('2027-01-01T09:00:00.700Z') }),
      task('earlier', { parent: 'root', ...done('2026-12-31T09:00:00Z') }), task('unknown', { parent: 'root', ...done(), completed_at: undefined })])
    await store().toggleComplete('root')
    expect(finished()).toEqual(['earlier', 'unknown'])
    expect(writes.at(-1)).toBe('update root')
  })

  it('does not match two missing times', async () => {
    open([task('root', { ...done(), completed_at: undefined }), task('a', { parent: 'root', ...done(), completed_at: undefined })])
    await store().toggleComplete('root')
    expect(finished()).toEqual(['a'])
  })

  it('reopens the finished parents of a subtask', async () => {
    open([task('root', done()), task('a', { parent: 'root', ...done() }), task('a1', { parent: 'a', ...done() }), task('b', { parent: 'root', ...done() })])
    await store().toggleComplete('a1')
    expect(finished()).toEqual(['b'])
  })
})

describe('a repeating task with subtasks', () => {
  const repeating = (rule: string) => [
    task('root', { ...monday, lines: [rule] }), task('a', { parent: 'root', ...done() }), task('b', { parent: 'root' }),
  ]

  it('reopens its subtasks for the next date, moves on last and offers no Undo', async () => {
    open(repeating('RRULE:FREQ=WEEKLY;COUNT=5'))
    const before = shown('root').due_date!
    const onUndo = vi.fn()
    await store().toggleComplete('root', { onUndo })
    expect(finished()).toEqual([])
    expect(shown('root').due_date!.getTime()).toBeGreaterThan(before.getTime())
    expect(writes).toEqual(['update a', 'update root'])
    expect(onUndo).not.toHaveBeenCalled()
  })

  it('does not move on when a subtask could not be reopened', async () => {
    open(repeating('RRULE:FREQ=WEEKLY;COUNT=5'))
    const before = shown('root')
    refused.add('a')
    await store().toggleComplete('root')
    expect(shown('root')).toBe(before)
  })

  it('writes nothing when the question about the end of the series is answered with no', async () => {
    open([task('root', { ...monday, lines: ['RRULE:FREQ=WEEKLY;COUNT=1', 'RDATE:20270201'] }), task('a', { parent: 'root', ...done() })])
    const confirmEnd = vi.fn(() => false)
    await store().toggleComplete('root', { confirmEnd })
    expect(confirmEnd).toHaveBeenCalledOnce()
    expect(writes).toEqual([])
    expect(finished()).toEqual(['a'])
  })

  it('still offers Undo without subtasks', async () => {
    open([task('root', { ...monday, lines: ['RRULE:FREQ=WEEKLY;COUNT=5'] })])
    const onUndo = vi.fn()
    await store().toggleComplete('root', { onUndo })
    expect(onUndo).toHaveBeenCalledOnce()
  })
})

describe('deleting', () => {
  it('deletes the deepest first and the task last', async () => {
    open(tree())
    await expect(store().deleteTask('root')).resolves.toBe('remote')
    expect(store().tasks).toEqual([])
    expect(writes.indexOf('delete a1')).toBeLessThan(writes.indexOf('delete a'))
    expect(writes.at(-1)).toBe('delete root')
  })

  it.each(['a1', 'a', 'b'])('stops at a refused %s and leaves no subtask without its parent', async (id) => {
    open(tree())
    refused.add(id)
    await expect(store().deleteTask('root')).resolves.toBe(false)
    const left = new Set(store().tasks.map((t) => t.uid))
    expect(left).toContain('root')
    for (const t of store().tasks) if (taskParentUid(t)) expect(left).toContain(taskParentUid(t))
    refused.clear()
    await store().deleteTask('root')
    expect(store().tasks).toEqual([])
  })

  it('deletes a subtask that gets its final id while another one is being deleted', async () => {
    open(tree())
    const { deleteItem } = useEtebaseStore.getState()
    useEtebaseStore.setState({
      deleteItem: vi.fn(async (...args: Parameters<typeof deleteItem>) => {
        if (args[1] === 'a1') {
          useEtebaseStore.setState((state) => ({ itemCache: new Map(state.itemCache).set('b-final', {} as never) }))
          useTaskStore.setState((state) => ({ tasks: state.tasks.map((t) => (t.id === 'b' ? { ...t, id: 'b-final' } : t)) }))
        }
        return deleteItem(...args)
      }),
    })
    await expect(store().deleteTask('root')).resolves.toBe('remote')
    expect(store().tasks).toEqual([])
    expect(writes).toContain('delete b-final')
    expect(writes).not.toContain('delete b')
    expect(writes.at(-1)).toBe('delete root')
  })

  it('deletes only the task itself while subtasks are off', async () => {
    open(tree(), { subtasks: false })
    await store().deleteTask('root')
    expect(writes).toEqual(['delete root'])
  })
})

describe('moving', () => {
  const [root, a, a1] = tree()
  it('keeps a task with subtasks or other links in its list, and lets a subtask go', () => {
    expect(blocksTaskMove(root!, tree(), true)).toBe(true)
    expect(blocksTaskMove(a!, tree(), true)).toBe(true)
    expect(blocksTaskMove(a1!, tree(), true)).toBe(false)
    expect(blocksTaskMove(task('x', { lines: ['RELATED-TO;RELTYPE=SIBLING:y'] }), [], true)).toBe(true)
  })

  it('keeps every linked task while subtasks are off, as before', () => {
    for (const t of [root!, a!, a1!]) expect(blocksTaskMove(t, tree(), false)).toBe(true)
    expect(blocksTaskMove(task('x'), tree(), false)).toBe(false)
  })

  it('refuses to move a task with subtasks', async () => {
    open(tree())
    useTaskListStore.setState({ lists: ['list', 'other'].map((id) => ({ id, name: id, color: '#000', visible: true, accessLevel: 2 })) } as any)
    await expect(store().moveTask('root', 'other')).resolves.toBe('linked')
  })
})

describe('the timer', () => {
  const START = 'X-SILENTSUITE-TIMER-START'
  const SPENT = 'X-SILENTSUITE-TIME-SPENT'
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'

  beforeEach(() => vi.useRealTimers())

  /** Another device changed the task: the first write is refused, and reading again shows `remote`. */
  function changedElsewhere(local: Task, remote: Task, tellsReason: boolean) {
    open([local])
    const sent: Task[] = []
    let first = true
    const refreshSnapshots = vi.fn(async () => { store().syncFromRemote([remote]) })
    useEtebaseStore.setState({
      ...(tellsReason ? {} : { offlineCopy: { generation: 'copy' } }),
      syncEngine: { appliesSnapshots: true, refreshSnapshots },
      updateItem: vi.fn(async (_type: string, _id: string, content: string, options: any) => {
        if (first) {
          first = false
          if (tellsReason) options.onRefused?.('changed')
          expect(options.suppressErrorToast).toBe(true)
          return false
        }
        sent.push(deserializeTask(content))
        return 'remote'
      }),
    } as any)
    return { sent, refreshSnapshots }
  }

  it('starts, and adds the time when stopped', async () => {
    open([task('t', { lines: [`${SPENT}:PT10M`] })])
    await expect(store().changeTimer('t', 'start')).resolves.toBe(true)
    expect(taskTimeRecord(shown('t')).since).toBeInstanceOf(Date)
    open([task('t', { lines: [`${SPENT}:PT10M`, `${START}:${ago(5)}`] })])
    await expect(store().changeTimer('t', 'stop')).resolves.toBe(true)
    const time = taskTimeRecord(shown('t'))
    expect(time.since).toBeUndefined()
    expect(Math.round(time.spent / 60)).toBe(15)
  })

  it('writes nothing when started while running or stopped while stopped', async () => {
    open([task('on', { lines: [`${START}:${ago(5)}`] }), task('off')])
    await expect(store().changeTimer('on', 'start')).resolves.toBe(true)
    await expect(store().changeTimer('off', 'stop')).resolves.toBe(true)
    expect(writes).toEqual([])
  })

  it.each([true, false])('works the stop out again from the other device\'s version (reason given: %s)', async (tellsReason) => {
    const running = [`${START}:${ago(5)}`]
    const { sent, refreshSnapshots } = changedElsewhere(task('t', { lines: running }), task('t', { title: 'Renamed', lines: [`${SPENT}:PT1H`, ...running] }), tellsReason)
    await expect(store().changeTimer('t', 'stop')).resolves.toBe(true)
    expect(refreshSnapshots).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.title).toBe('Renamed')
    expect(Math.round(taskTimeRecord(sent[0]!).spent / 60)).toBe(65)
    expect(toasts.showErrorToast).not.toHaveBeenCalled()
  })

  it.each([true, false])('counts a stop once when the other device had stopped it (reason given: %s)', async (tellsReason) => {
    const { sent } = changedElsewhere(task('t', { lines: [`${START}:${ago(5)}`] }), task('t', { lines: [`${SPENT}:PT5M`] }), tellsReason)
    await expect(store().changeTimer('t', 'stop')).resolves.toBe(true)
    expect(sent).toEqual([])
    expect(taskTimeRecord(shown('t')).spent).toBe(300)
  })

  it('says so when the second try fails too', async () => {
    open([task('t')])
    refused.add('t')
    useEtebaseStore.setState({ syncEngine: { appliesSnapshots: true, refreshSnapshots: vi.fn(async () => {}) } } as any)
    await expect(store().changeTimer('t', 'start')).resolves.toBe(false)
    expect(writes).toEqual(['update t', 'update t'])
    const calls = vi.mocked(useEtebaseStore.getState().updateItem).mock.calls
    expect(calls.map(([, , , options]) => options?.suppressErrorToast)).toEqual([true, undefined])
    expect(shown('t').unknownProperties).toBeUndefined()
  })

  it.each([true, false])('ends with the task, also while the switch is off (%s)', async (timeTracking) => {
    open([task('t', { lines: [`${START}:${ago(5)}`] })], { timeTracking })
    await store().toggleComplete('t')
    expect(taskTimeRecord(shown('t')).since).toBeUndefined()
    expect(Math.round(taskTimeRecord(shown('t')).spent / 60)).toBe(5)
  })

  it('ended when another app finished the task, not when it is reopened here', async () => {
    open([task('t', { ...done('2027-01-01T09:30:00Z'), lines: [`${START}:20270101T090000Z`] })])
    await store().toggleComplete('t')
    expect(taskTimeRecord(shown('t'))).toEqual({ spent: 1800 })
  })

  it('leaves out a forgotten stretch unless told otherwise', async () => {
    open([task('t', { lines: [`${SPENT}:PT10M`, `${START}:${ago(3 * 24 * 60)}`] })])
    await store().toggleComplete('t')
    expect(taskTimeRecord(shown('t'))).toEqual({ spent: 600 })
    open([task('t', { lines: [`${SPENT}:PT10M`, `${START}:${ago(3 * 24 * 60)}`] })])
    await store().toggleComplete('t', { addLongStretch: true })
    expect(taskTimeRecord(shown('t')).spent).toBeGreaterThan(3 * 24 * 3600)
  })

  it('ends in the same write that moves a repeating task on and lowers its COUNT', async () => {
    open([task('t', { ...monday, lines: ['RRULE:FREQ=WEEKLY;COUNT=5', `${START}:${ago(5)}`] })])
    await store().toggleComplete('t')
    expect(writes).toEqual(['update t'])
    expect(shown('t').unknownProperties).toContain('RRULE:FREQ=WEEKLY;COUNT=4')
    expect(taskTimeRecord(shown('t')).since).toBeUndefined()
    expect(Math.round(taskTimeRecord(shown('t')).spent / 60)).toBe(5)
  })
})
