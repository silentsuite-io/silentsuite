import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@silentsuite/core'
import { groupTaskTrees, readFoldedTasks, saveFoldedTasks } from '../task-rows'

type Key = 'overdue' | 'today' | 'none' | 'completed'
const keys: Key[] = ['overdue', 'today', 'none', 'completed']
/** `key` stands for the heading the flat list would use; a finished task is under Completed. */
const task = (id: string, key: Key, parent?: string, listId = 'list') => ({
  id, uid: id, listId, title: key, completed: key === 'completed', ...(parent ? { unknownProperties: [`RELATED-TO:${parent}`] } : {}),
}) as Task
const view = (tasks: Task[], folded: string[] = []) => groupTaskTrees(
  tasks, keys, (t) => t.title as Key, (t) => t.completed, new Set(folded),
).map(({ key, count, rows }) => [key, count, ...rows.map((row) => `${'.'.repeat(row.depth)}${row.task.id}${row.total ? ` ${row.done}/${row.total}` : ''}`)])

describe('groupTaskTrees', () => {
  it('puts a tree where its most urgent open task belongs and finished subtasks last', () => {
    expect(view([task('late', 'overdue', 'root'), task('other', 'today'), task('root', 'none'), task('plain', 'none', 'root'), task('done', 'completed', 'root')]))
      .toEqual([['overdue', 1, 'root 1/3', '.late', '.plain', '.done'], ['today', 1, 'other']])
  })

  it('keeps a finished parent visible while a subtask is open, and under Completed after that', () => {
    expect(view([task('sub', 'today', 'root'), task('root', 'completed')])).toEqual([['today', 1, 'root 0/1', '.sub']])
    expect(view([task('sub', 'completed', 'root'), task('root', 'completed')])).toEqual([['completed', 1, 'root 1/1', '.sub']])
  })

  it('hides what is below a folded task and still counts it', () => {
    expect(view([task('root', 'today'), task('a', 'today', 'root'), task('a1', 'today', 'a')], ['a'])).toEqual([['today', 1, 'root 0/1', '.a 0/1']])
    expect(view([task('root', 'today'), task('a', 'today', 'root')], ['root'])).toEqual([['today', 1, 'root 0/1']])
  })

  it('loses no task without its parent, in another list or in a circle', () => {
    const rows = view([task('a', 'today', 'gone'), task('b', 'today', 'c', 'other'), task('c', 'today'), task('x', 'today', 'y'), task('y', 'today', 'x')])
    expect(rows).toEqual([['today', 5, 'a', 'b', 'c', 'x', 'y']])
  })

  it('is the flat list when nothing is linked', () => {
    expect(view([task('a', 'overdue'), task('b', 'none'), task('c', 'completed')])).toEqual([['overdue', 1, 'a'], ['none', 1, 'b'], ['completed', 1, 'c']])
  })
})

describe('folded tasks', () => {
  beforeEach(() => localStorage.clear())

  it('are kept per account on this device', () => {
    saveFoldedTasks('a', new Set(['t']))
    expect([...readFoldedTasks('a')]).toEqual(['t'])
    expect([...readFoldedTasks('b')]).toEqual([])
    saveFoldedTasks('a', new Set())
    expect(localStorage.length).toBe(0)
  })

  it('survive unreadable or full storage', () => {
    localStorage.setItem('silentsuite-folded-tasks-v1:a', '{')
    expect([...readFoldedTasks('a')]).toEqual([])
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
    expect(() => saveFoldedTasks('a', new Set(['t']))).not.toThrow()
    full.mockRestore()
  })
})
