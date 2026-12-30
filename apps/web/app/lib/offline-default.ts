import { isAndroidBundle } from './android-bundle'
import { canOfferOfflineCopy } from './offline-admission'
import { offlineGeneration } from './offline-generation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

// The Android app keeps the encrypted copy unless the person turned it off: its earlier screens
// always opened without a connection. A browser stays opt-in, as others may use the same profile.
const TURNED_OFF = 'silentsuite-offline-copy-off'

/** The choice made with the switch. Turned off stays off for this account on this device. */
export function rememberOfflineCopyChoice(fingerprint: string, on: boolean) {
  if (!isAndroidBundle) return
  if (on) localStorage.removeItem(TURNED_OFF)
  else localStorage.setItem(TURNED_OFF, fingerprint)
}

/** Android app only: starts the copy once for a session that may have one, never over a choice or a copy. */
export async function keepOfflineCopyByDefault(active: () => boolean): Promise<void> {
  if (!isAndroidBundle) return
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const wanted = () => {
    const state = useEtebaseStore.getState()
    return active() && !!account && state.account === account && state.isInitialized && !!state.syncEngine
      && !state.offlineCopy && offlineGeneration() === null && localStorage.getItem(TURNED_OFF) !== accountFingerprint
  }
  if (!wanted() || !await canOfferOfflineCopy() || !wanted()) return
  await useEtebaseStore.getState().setOfflineCopy(true)
}
