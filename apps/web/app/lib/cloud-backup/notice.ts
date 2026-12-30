import type { CloudBackupConfig } from './client'

const DAY_MS = 86_400_000

/** Set in browsers where backups were set up. Holds only which problem was dismissed, never the cloud or its login. */
const key = (fingerprint: string) => 'silentsuite-cloud-backup:' + fingerprint

/** The dismissed problem, '' for none, or null where backups were not set up. */
export function readBackupMarker(fingerprint: string): string | null {
  try { return localStorage.getItem(key(fingerprint)) } catch { return null }
}

export function writeBackupMarker(fingerprint: string, dismissed: string | null): void {
  try {
    if (dismissed === null) localStorage.removeItem(key(fingerprint))
    else localStorage.setItem(key(fingerprint), dismissed)
  } catch { /* No notice in this browser; the card still shows the state. */ }
}

/** Names the current problem, so a dismissed one stays away and a new one shows again. */
export function backupProblem({ state, error, lastSuccessAt, intervalDays }: CloudBackupConfig, now = Date.now()): string | null {
  if (state === 'error') return `${error}:${lastSuccessAt}`
  return lastSuccessAt && now - Date.parse(lastSuccessAt) > 3 * intervalDays * DAY_MS ? `late:${lastSuccessAt}` : null
}
