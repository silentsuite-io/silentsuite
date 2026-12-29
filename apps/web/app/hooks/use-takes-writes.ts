import { useCallback } from 'react'
import { currentUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { listTakesMoves } from '@/app/lib/task-move'
import { useAuthStore } from '@/app/stores/use-auth-store'

/** Whether a collection takes new items: it accepts writes and is not paused on Free. */
export function useTakesWrites() {
  const hostedPlan = useAuthStore((s) => s.hostedPlan)
  const usage = useFreeSelection(() => currentUsage())
  return useCallback(
    (list: { id: string; accessLevel?: number } | undefined) => listTakesMoves(list, hostedPlan, usage),
    [hostedPlan, usage],
  )
}
