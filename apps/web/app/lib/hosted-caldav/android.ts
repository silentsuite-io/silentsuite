// Provider access follows the verified WebView account. Only the system calendar adapter needs the device opt-in.
let readOwner: (() => string | null) | undefined
const listeners = new Set<() => void>()

export function publishAndroidCalendars(owner?: () => string | null) {
  readOwner = owner
  for (const listener of listeners) listener()
}

export function androidCalendarsEnabled(fingerprint: string) {
  return readOwner?.() === fingerprint
}

export function subscribeAndroidCalendars(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
