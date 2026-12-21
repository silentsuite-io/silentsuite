import { isCurrentAccountEpoch } from './account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

// Legacy checklist ticks were inferred from nonempty stores, so only trust
// the separate record written by successful import callbacks.
const key = 'silentsuite-onboarding-imports'
export const importsChanged = 'silentsuite-imports-changed'

export function completedImports(owner: string | null | undefined): string[] {
  if (!owner) return []
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (saved?.owner === owner && Array.isArray(saved.completed)) return saved.completed
  } catch {}
  return []
}

export function recordImport(epoch: number, domain: 'calendar' | 'tasks' | 'contacts', count: number) {
  const owner = useEtebaseStore.getState().accountFingerprint
  if (!owner || !isCurrentAccountEpoch(epoch) || count <= 0) return
  const completed = new Set(completedImports(owner))
  completed.add('import-' + domain)
  try {
    localStorage.setItem(key, JSON.stringify({ owner, completed: [...completed] }))
    window.dispatchEvent(new Event(importsChanged))
  } catch {}
}
