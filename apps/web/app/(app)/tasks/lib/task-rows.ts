import { taskAncestors, taskTree, type Task } from '@silentsuite/core'

export interface TaskRow {
  task: Task
  depth: number
  /** Direct subtasks, and how many of them are finished. */
  total: number
  done: number
}

export interface TaskRowGroup<Key> {
  key: Key
  /** Tasks at the top level: the number in the heading. */
  count: number
  rows: TaskRow[]
}

/**
 * The list with subtasks under their parents. `sorted` is in the order of the flat list, open tasks
 * first, and a whole tree stands where its first open task would stand alone, so an overdue subtask
 * of a task without a date is still under Overdue. Without an open task it stands where its top task would.
 */
export function groupTaskTrees<Key>(
  sorted: readonly Task[], keys: readonly Key[], keyOf: (task: Task) => Key, isClosed: (task: Task) => boolean, folded: ReadonlySet<string>,
): TaskRowGroup<Key>[] {
  const tree = taskTree(sorted)
  const topOf = (task: Task) => taskAncestors(tree, task.id).at(-1) ?? task
  const places = new Map<string, { top: Task; key: Key }>()
  const place = (task: Task, top: Task) => { if (!places.has(top.id)) places.set(top.id, { top, key: keyOf(task) }) }
  for (const task of sorted) if (!isClosed(task)) place(task, topOf(task))
  for (const task of sorted) if (isClosed(task) && !tree.parents.has(task.id)) place(task, task)

  const groups = new Map<Key, TaskRowGroup<Key>>()
  for (const { top, key } of places.values()) {
    const group = groups.get(key) ?? { key, count: 0, rows: [] }
    groups.set(key, group)
    group.count++
    const open = [{ task: top, depth: 0 }]
    for (let next = open.pop(); next; next = open.pop()) {
      const subtasks = tree.children.get(next.task.id) ?? []
      group.rows.push({ ...next, total: subtasks.length, done: subtasks.filter(isClosed).length })
      if (folded.has(next.task.id)) continue
      const shown = [...subtasks.filter((task) => !isClosed(task)), ...subtasks.filter(isClosed)]
      for (const task of shown.reverse()) open.push({ task, depth: next.depth + 1 })
    }
  }
  return keys.flatMap((key) => groups.get(key) ?? [])
}

const FOLDED_KEY_PREFIX = 'silentsuite-folded-tasks-v1:'

/** Folding is a choice for this device. Written into the task, it would fold for everyone in a shared list. */
export function readFoldedTasks(account: string | null | undefined): ReadonlySet<string> {
  if (!account) return new Set()
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY_PREFIX + account) ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveFoldedTasks(account: string | null | undefined, folded: ReadonlySet<string>): void {
  if (!account) return
  try {
    if (folded.size > 0) localStorage.setItem(FOLDED_KEY_PREFIX + account, JSON.stringify([...folded]))
    else localStorage.removeItem(FOLDED_KEY_PREFIX + account)
  } catch {
    // Full or unavailable storage: the choice lasts until the page is left.
  }
}
