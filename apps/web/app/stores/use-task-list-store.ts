import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { registerScopedStore, tabScopedStateStorage } from '@/app/lib/session-scope'

export interface TaskList {
  id: string
  name: string
  color: string
  visible: boolean
  /** Etebase access: 0 read-only, 1 admin, 2 read/write. Missing fails closed. */
  accessLevel?: number
  /** Verified offline snapshot. Only new local drafts may use this permission. */
  offlineCreate?: boolean
}

export const DEFAULT_TASK_LIST_COLORS = [
  '#3b82f6', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#ef4444', // red
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#f97316', // orange
]

interface TaskListState {
  lists: TaskList[]
  activeListId: string
  setActiveList: (id: string) => void
  toggleVisibility: (id: string) => void
  replaceListsFromRemote: (lists: TaskList[]) => void
  getNextColor: () => string
}

export const useTaskListStore = create<TaskListState>()(
  persist(
    (set, get) => ({
      lists: [
        { id: 'default', name: 'My Tasks', color: '#3b82f6', visible: true },
      ],
      activeListId: 'all',

      setActiveList: (id) => set({ activeListId: id }),

      toggleVisibility: (id) => {
        set((state) => ({
          lists: state.lists.map((l) =>
            l.id === id ? { ...l, visible: !l.visible } : l,
          ),
        }))
      },

      replaceListsFromRemote: (lists) => {
        if (lists.length === 0) return
        const current = get()
        const remoteIds = new Set(lists.map((list) => list.id))
        const currentById = new Map(current.lists.map((list) => [list.id, list]))
        const merged = lists.map((list) => ({
          ...list,
          visible: currentById.get(list.id)?.visible ?? list.visible,
        }))
        set({
          lists: merged,
          activeListId: current.activeListId === 'all' || remoteIds.has(current.activeListId) ? current.activeListId : lists[0]!.id,
        })
      },

      getNextColor: () => {
        const { lists } = get()
        const usedColors = new Set(lists.map((l) => l.color))
        return DEFAULT_TASK_LIST_COLORS.find((c) => !usedColors.has(c)) || DEFAULT_TASK_LIST_COLORS[lists.length % DEFAULT_TASK_LIST_COLORS.length]
      },
    }),
    {
      name: 'silentsuite-task-lists',
      // Decrypted names stay in the tab when this device is not remembered.
      storage: createJSONStorage(() => tabScopedStateStorage),
    },
  ),
)

registerScopedStore(() => useTaskListStore.persist.rehydrate())
