import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isCustomServer, isSelfHosted } from '@/app/lib/self-hosted'
import { currentUsage, parseFreeUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { fetchWithSessionRenewal } from '@/app/lib/session-renewal'

let sequence = 0

export async function loadUsage(editableCollection?: string, vacate = false): Promise<boolean> {
  const account = useEtebaseStore.getState().account
  const expected = useAuthStore.getState().hostedPlan
  if (isSelfHosted || !account?.authToken || !account.serverUrl || isCustomServer(account.serverUrl)
    || (expected !== 'free' && expected !== 'premium')) return false
  const request = ++sequence
  const epoch = getAccountEpoch()
  const current = () => isCurrentAccountEpoch(epoch) && request === sequence
    && useEtebaseStore.getState().account === account && useAuthStore.getState().hostedPlan === expected
  const url = ETEBASE_SERVER_URL.replace(/\/+$/, '') + '/api/v1/hosted-plan/'
  const options = { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000) } as const
  // Each request is re-sent once with a renewed token after a 401 (session-renewal.ts).
  const call = (target: string, init: { method?: string; json?: boolean; body?: string } = {}) => fetchWithSessionRenewal(account, (token) => fetch(target, {
    ...options, method: init.method, body: init.body,
    headers: { Authorization: 'Token ' + token, Accept: 'application/json', ...(init.json ? { 'Content-Type': 'application/json' } : {}) },
  }))
  try {
    const post = (uid: string, revision: number, clear = false) => call(url, {
      method: 'POST', json: true,
      body: JSON.stringify({ [clear ? 'vacateCollection' : 'editableCollection']: uid, revision }),
    })
    let conflict = false
    const priorRevision = currentUsage()?.revision
    if (editableCollection) {
      const previous = currentUsage()
      if (!previous) return false
      const result = await post(editableCollection, previous.revision, vacate)
      conflict = result.status === 409
      if ((!conflict && result.status !== 204) || !current()) return false
    }
    const [result, choices] = await Promise.all([call(url), call(url + 'selection/')])
    if (!result.ok || !choices.ok) return false
    const plan = await result.json()
    if (!current()) return false
    if (plan.plan !== expected) {
      void useAuthStore.getState().fetchSubscription()
      return false
    }
    const usage = parseFreeUsage({ ...await choices.json(), plan: plan.plan, storagePercent: plan.storagePercent })
    if (!usage || !current() || (priorRevision !== undefined && usage.revision < priorRevision)) return false
    if (editableCollection && !conflict && usage.revision === priorRevision) return false
    // Preferences are system data. Use the same writable collection on all devices.
    const target = useEtebaseStore.getState().collections.preferences.map(c => c.uid as string)
      .filter(id => usage.ownedCollections.includes(id)).sort()[0]
    if (target && !usage.editableCollections.includes(target) && !conflict) {
      const confirmed = await post(target, usage.revision)
      if (!current() || confirmed.status !== 204) return false
      const refreshed = await call(url + 'selection/')
      const checked = refreshed.ok && parseFreeUsage({ ...await refreshed.json(), plan: plan.plan, storagePercent: plan.storagePercent })
      if (!checked || !current() || checked.revision <= usage.revision || !checked.editableCollections.includes(target)) return false
      Object.assign(usage, checked)
    }
    useFreeSelection.setState(previous => previous.epoch === epoch ? { usage } : { epoch, usage, notes: null, noteRevision: undefined })
    return !conflict && (!editableCollection || usage.editableCollections.includes(editableCollection) !== vacate)
  } catch {
    // Keep the last confirmed choices for offline editing.
    return false
  }
}
