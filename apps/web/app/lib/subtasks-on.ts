import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

/** Whether subtasks are on for this account on this device. */
export function subtasksOn(): boolean {
  const { hydrated, subtasksAccounts } = useExperimentalStore.getState()
  const account = useEtebaseStore.getState().accountFingerprint
  return hydrated && !!account && subtasksAccounts.includes(account)
}
