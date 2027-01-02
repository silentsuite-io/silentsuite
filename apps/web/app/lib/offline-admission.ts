import { useAuthStore, reminderDeadline, iosOfflineDeadline } from '../stores/use-auth-store'
import { useEtebaseStore } from '../stores/use-etebase-store'
import { AccountBoundaryChangedError, boundLogoutGeneration, captureSessionBoundary, getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'
import { androidBoundAccount, checkAndroidSession, isAndroidBundle } from './android-bundle'
import { isAndroidOwnServer } from './android-server-transport'
import { androidOfflineBinding } from './android-presentation'
import { readMeta, sealedPayloadDigest } from './data-cache'
import { isDesktopBundle } from './desktop-bundle'
import { isIOSStore } from './ios-store'
import { iosOfflinePrefix, offlineGeneration, wipeOfflineGeneration } from './offline-generation'
import { ANDROID_REPLICA_ACCOUNT, openingReplica, devicePurposeKey, secureGetSessionWithIdentity, readReplicaName, removeReplica, REPLICA_KEY, saveReplicaName, type PurposeKey } from './secure-storage'
import { isUserSelfHosted } from './self-hosted'
import { normalizeServerUrl } from './server-url'
import { admittedPreference, ownedPreference, getDeviceOwner, getSessionScope, NAME_STORE_KEYS, publishPrivateNames, sessionScopeVersion } from './session-scope'
import { fetchWhoami, serverBase } from './sync-session-identity'

type Sealed = { iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer }

function records(entry: PurposeKey, current: () => boolean, accountFingerprint: string) {
  const { identity, generation, owner, profile, server, key } = entry
  function algorithm(id: string, iv: Uint8Array<ArrayBuffer>) {
    if (!current()) throw new AccountBoundaryChangedError()
    const additionalData = new TextEncoder().encode(JSON.stringify([
      'replica', 1, server, owner, identity.id, identity.username, identity.loginVersion, profile, generation, id,
    ]))
    return { name: 'AES-GCM', iv, additionalData }
  }
  return {
    generation, current, profile: accountFingerprint,
    async seal(id: string, bytes: Uint8Array<ArrayBuffer>): Promise<Sealed> {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ct = await crypto.subtle.encrypt(algorithm(id, iv), key, bytes)
      if (!current()) throw new AccountBoundaryChangedError()
      return { iv, ct }
    },
    async open(id: string, { iv, ct }: Sealed) {
      const bytes = await crypto.subtle.decrypt(algorithm(id, iv), key, ct)
      if (!current()) throw new AccountBoundaryChangedError()
      return new Uint8Array(bytes)
    },
  }
}

export type OfflineAccess = ReturnType<typeof records>

function nameId(name: string) {
  return 'preference/' + name
}

async function loadNames(access: OfflineAccess) {
  const values = new Map<string, string>()
  for (const name of NAME_STORE_KEYS) {
    const sealed = await readReplicaName(name)
    if (sealed) values.set(name, new TextDecoder().decode(await access.open(nameId(name), sealed)))
  }
  return values
}

function deviceContext() {
  if ((isDesktopBundle && !isIOSStore) || getSessionScope() !== 'device') return null
  const prefix = isIOSStore ? iosOfflinePrefix() : ''
  if (prefix === null) return null
  const binding = boundLogoutGeneration()
  const { account, accountFingerprint } = useEtebaseStore.getState()
  if (!binding || !account?.authToken || !account.serverUrl || !accountFingerprint) return null
  const server = account.serverUrl
  const owner = getDeviceOwner()
  const androidBinding = isAndroidBundle ? androidOfflineBinding(accountFingerprint) : null
  // Billing names the owner of a hosted copy. On the user's own server Android's binding names the row and server.
  if (isAndroidBundle && (!androidBinding || !(isAndroidOwnServer() ? owner === null : owner))) return null
  const deadline = () => isIOSStore ? iosOfflineDeadline(owner, serverBase(server))
    : owner === null ? Number.MAX_SAFE_INTEGER : reminderDeadline(owner)
  const scope = sessionScopeVersion()
  const boundary = captureSessionBoundary(true, binding.value)
  const eligible = (principal?: number) => {
    const { user, isAuthenticated } = useAuthStore.getState()
    const live = useEtebaseStore.getState()
    return boundary() && binding === boundLogoutGeneration() && isCurrentAccountEpoch(binding.epoch)
      && (!isAndroidBundle || androidOfflineBinding(accountFingerprint) === androidBinding)
      && scope === sessionScopeVersion() && live.account === account && live.accountFingerprint === accountFingerprint
      && serverBase(normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? '')) === serverBase(server)
      && (!isIOSStore || (iosOfflinePrefix() === prefix && owner !== null))
      && (isIOSStore || isUserSelfHosted(server) === (owner === null))
      && isAuthenticated && user?.id === (isUserSelfHosted(server) ? 'self-hosted' : owner)
      && (owner === null || (user.rememberDevice === true && (deadline() ?? 0) > Date.now()
        && (!principal || user.etebasePrincipal == null || user.etebasePrincipal === String(principal))))
  }

  const matches = async (session: string) => {
    const { getAccountFingerprint, restoreSession } = await import('@silentsuite/core')
    const saved = await restoreSession(server, session)
    if (!saved.authToken || saved.serverUrl !== server || getAccountFingerprint(saved) !== accountFingerprint) return null
    // Another tab may have renewed this session: same account and server, newer token. Adopt it
    // (under the renewal lock, while still stored) instead of treating the copy as someone else's.
    if (saved.authToken !== account.authToken) {
      const { adoptStoredSession } = await import('./session-renewal')
      if (!await adoptStoredSession(account, saved)) return null
    }
    return saved.authToken === account.authToken ? saved : null
  }
  return { eligible, matches, owner, server, accountFingerprint, androidBinding, prefix, deadline }
}

// The protected route runs before the SDK store and native home policy mount.
// Prove the last confirmed Billing email locally without changing Billing state,
// trusting the URL fragment alone, or assuming that the SDK login is the email.
export async function verifyAndroidOfflineAccount(binding: string, email: string) {
  const { user } = useAuthStore.getState()
  const generation = offlineGeneration()
  const owner = getDeviceOwner()
  if (!isAndroidBundle || !owner || !generation || !user?.rememberDevice || user.id !== owner || user.email) return null
  const expires = reminderDeadline(owner)
  if (!expires) return null
  const epoch = getAccountEpoch()
  const scope = sessionScopeVersion()
  const boundary = captureSessionBoundary()
  const server = serverBase(normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? ''))
  if (isUserSelfHosted(server)) return null
  // The generation gates entry. Once admitted, the same session must still
  // be able to delete that generation when the user turns the copy off.
  const sessionCurrent = () => {
    try {
      const auth = useAuthStore.getState()
      return boundary() && isCurrentAccountEpoch(epoch) && scope === sessionScopeVersion() && getSessionScope() === 'device'
        && auth.isAuthenticated && auth.user === user && auth.subscriptionStatus === 'billing_unavailable'
        && androidBoundAccount() === email && getDeviceOwner() === owner
        && serverBase(normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? '')) === server
        && reminderDeadline(owner) === expires && Date.now() < expires
    } catch { return false }
  }
  const current = () => {
    try { return sessionCurrent() && offlineGeneration() === generation } catch { return false }
  }
  if (!current()) return null
  const fingerprint = (await readMeta())?.accountFingerprint
  if (!fingerprint) return null
  const profile = await sealedPayloadDigest(['android-replica-v1', fingerprint, binding])
  // Admission binds the key to the server URL exactly as the stored session names it. A session
  // saved by the Android account (one sign-in shared with the web home) ends it with a slash, one
  // saved by the web app does not, so take it from the stored session and compare only its base.
  const stored = await secureGetSessionWithIdentity()
  if (!stored || !current()) return null
  const core = await import('@silentsuite/core')
  const keyServer = (await core.restoreSession(server, stored.session)).serverUrl
  if (!keyServer || serverBase(keyServer) !== server || !current()) return null
  const entry = await devicePurposeKey(REPLICA_KEY, keyServer, profile, expires, current, async (session, identity) => {
    if (!identity || !current() || (user.etebasePrincipal != null && user.etebasePrincipal !== String(identity.id))) return null
    const saved = await core.restoreSession(server, session)
    return saved.authToken && saved.serverUrl === keyServer && saved.user?.username === identity.username
      && core.getAccountFingerprint(saved) === fingerprint ? identity : null
  }, undefined, binding, true)
  if (!entry || !current()) return null
  const sealed = await readReplicaName(ANDROID_REPLICA_ACCOUNT)
  if (!sealed) return null
  const bytes = await records(entry, current, fingerprint).open(ANDROID_REPLICA_ACCOUNT, sealed)
  const confirmed = new TextDecoder().decode(bytes)
  if (checkAndroidSession(confirmed, email) !== 'allowed' || !current()) return null
  return { email: confirmed, fingerprint, binding, current, sessionCurrent }
}

// Checking the switch must never create a key, migrate names or contact the server.
export async function canOfferOfflineCopy() {
  const device = deviceContext()
  if (!device?.eligible()) return false
  const stored = await secureGetSessionWithIdentity()
  if (!stored || !device.eligible(stored.identity?.id)) return false
  const saved = await device.matches(stored.session)
  return !!saved && device.eligible(stored.identity?.id)
    && (stored.identity ? stored.identity.username === saved.user?.username : device.owner === null)
}

// Called only after normal authentication. This grants no sync or edit rights.
// Only explicit opt-in and recovery of that same account may create a key.
// `verifyOnly` (the Android Background refresh) admits only a copy whose key, opt-in and
// generation already match and changes nothing otherwise: no key, no rebuild, no deletion, no
// name migration. The open app repairs or discards a copy as today; a run never does (B1, B9).
export async function admitOfflineCopy(enable = false, verifyOnly = false) {
  const device = deviceContext()
  if (!device) return null
  const { owner, server, accountFingerprint } = device
  let principal: number | undefined
  const eligible = () => device.eligible(principal)
  try {
    if (!eligible()) return null
    const marker = offlineGeneration()
    if (verifyOnly && (enable || !marker || marker.startsWith('deleting:') || marker.startsWith('rebuild:'))) return null
    if (marker?.startsWith('deleting:')) {
      await removeReplica(marker.slice('deleting:'.length), eligible)
      return null
    }
    if (enable ? marker !== null : !marker) return null
    if ((await readMeta())?.accountFingerprint !== accountFingerprint || !eligible()) return null
    const rebuildFrom = marker?.startsWith('rebuild:') ? marker.slice('rebuild:'.length) : undefined
    if (marker && !(rebuildFrom ?? marker).startsWith(device.prefix)) return null
    if (rebuildFrom && !await wipeOfflineGeneration(rebuildFrom)) return null
    const creating = enable || !!rebuildFrom
    const generation = creating ? device.prefix + crypto.randomUUID() : marker!
    let admitted = false
    let retired = false
    const current = () => {
      if (retired) return false
      try {
        if (eligible() && offlineGeneration() === generation) return true
      } catch { /* Missing evidence ends this admission. */ }
      if (admitted) retired = true
      return false
    }
    // A preference can change in another tab while WebCrypto runs. Don't
    // replace a newer value with the one that was encrypted earlier.
    const originals = new Map<string, string | null>()
    const preparing = () => current() || (creating && eligible() && offlineGeneration() === marker
      && [...originals].every(([name, value]) => localStorage.getItem(name) === value))
    const expires = device.deadline()
    if (!expires) return null
    const profile = device.androidBinding
      ? await sealedPayloadDigest(['android-replica-v1', accountFingerprint, device.androidBinding])
      : accountFingerprint
    const entry = await devicePurposeKey(REPLICA_KEY, server, profile, expires, preparing, async (session, identity) => {
      const saved = await device.matches(session)
      if (!saved?.authToken || !preparing()) return null
      if (!identity && enable && owner === null) {
        identity = await fetchWhoami(server, saved.authToken, { redirect: 'error', signal: AbortSignal.timeout(5000) })
      }
      if (!identity || identity.username !== saved.user?.username) return null
      principal = identity.id
      return identity
    }, creating ? {
      generation, rebuildFrom,
      async prepare(fresh) {
        const names = new Map<string, Sealed>()
        if (device.androidBinding) {
          const email = useAuthStore.getState().user?.email
          if (!email || checkAndroidSession(email, androidBoundAccount()) !== 'allowed') throw new AccountBoundaryChangedError()
          names.set(ANDROID_REPLICA_ACCOUNT, await records(fresh, preparing, accountFingerprint)
            .seal(ANDROID_REPLICA_ACCOUNT, new TextEncoder().encode(email)))
        }
        if (rebuildFrom) return names
        for (const name of NAME_STORE_KEYS) {
          const raw = localStorage.getItem(name)
          originals.set(name, raw)
          const value = admittedPreference(name, raw)
          if (value !== null) names.set(name, await records(fresh, preparing, accountFingerprint).seal(nameId(name), new TextEncoder().encode(value)))
        }
        return names
      },
    } : undefined, device.androidBinding ?? undefined, verifyOnly)
    if (!entry || !current()) return null
    admitted = true
    const access = records(entry, current, accountFingerprint)
    // The refresh document shows nothing, so it neither moves nor publishes the private names.
    if (verifyOnly) return { ...access, disable: async () => false }
    // The contact email can change while the copy stays; the next offline start compares it.
    const email = useAuthStore.getState().user?.email
    if (device.androidBinding && email && checkAndroidSession(email, androidBoundAccount()) === 'allowed') {
      const sealed = await access.seal(ANDROID_REPLICA_ACCOUNT, new TextEncoder().encode(email))
      await saveReplicaName(ANDROID_REPLICA_ACCOUNT, sealed, current)
    }
    for (const name of NAME_STORE_KEYS) {
      if (!current()) return null
      localStorage.removeItem(name)
      sessionStorage.removeItem(name)
    }
    const values = await loadNames(access)
    if (!current()) return null
    let pending = Promise.resolve()
    publishPrivateNames({
      current, values,
      save(name, value) {
        if (value === null) values.delete(name)
        else values.set(name, value)
        pending = pending.then(async () => {
          const sealed = value === null ? null : await access.seal(nameId(name), new TextEncoder().encode(value))
          await saveReplicaName(name, sealed, current)
        }).catch(() => { /* Keep live preferences on storage failure. */ })
      },
    })
    return {
      ...access,
      async disable() {
        if (!current()) return false
        const removed = await removeReplica(generation, eligible)
        if (!removed || !eligible() || offlineGeneration()) return false
        for (const [name, value] of values) {
          if (!eligible() || offlineGeneration()) return false
          localStorage.setItem(name, ownedPreference(name, value, owner))
          if (offlineGeneration()) localStorage.removeItem(name)
        }
        return true
      },
    }
  } catch {
    // Replica failures cannot change the normal sign-in or renewal result.
    return null
  }
}

// A cold opening can display the remembered agenda, but it never publishes
// a session, hydrates writable stores or starts sync. Normal restore owns those.
export async function openingCalendar(owner: string, active: () => boolean, binding?: string) {
  const generation = offlineGeneration()
  const expires = reminderDeadline(owner)
  const email = androidBoundAccount()
  if (!generation || !expires || isDesktopBundle || (isAndroidBundle && (!binding || !email))) return null
  const epoch = getAccountEpoch()
  const boundary = captureSessionBoundary()
  const scope = sessionScopeVersion()
  const server = () => serverBase(normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? ''))
  const base = server()
  const current = () => {
    try {
      return active() && boundary() && isCurrentAccountEpoch(epoch) && scope === sessionScopeVersion()
        && !useAuthStore.getState().user && offlineGeneration() === generation && server() === base
        && reminderDeadline(owner) === expires && Date.now() < expires && androidBoundAccount() === email
    } catch { return false }
  }
  if (!current() || isUserSelfHosted(base)) return null
  const fingerprint = (await readMeta())?.accountFingerprint
  if (!fingerprint || !current()) return null
  const profile = binding ? await sealedPayloadDigest(['android-replica-v1', fingerprint, binding]) : fingerprint
  const stored = await openingReplica(owner, generation, profile, binding)
  if (!stored || !current() || serverBase(stored.entry.server) !== base) return null
  const access = records(stored.entry, current, fingerprint)
  const read = async (id: string, key = id) => {
    const sealed = await readReplicaName(key)
    return sealed ? new TextDecoder().decode(await access.open(id, sealed)) : null
  }
  if (isAndroidBundle && checkAndroidSession(await read(ANDROID_REPLICA_ACCOUNT), email) !== 'allowed') return null
  const name = 'silentsuite-calendar-lists'
  const lists = JSON.parse(await read(nameId(name), name) ?? 'null')
  if (lists?.version !== 1 || (lists.owner != null && lists.owner !== owner) || !current()) return null
  const calendars: import('@/app/stores/use-calendar-list-store').CalendarList[] = lists.state.calendars
  const visible = new Set(calendars.filter(c => c.visible && c.birthdayMarker === 'none').map(c => c.id))
  const [core, { readOfflineSnapshot }, queue] = await Promise.all([
    import('@silentsuite/core'), import('./offline-copy'), import('./offline-queue'),
  ])
  const account = await core.restoreSession(base, stored.session)
  if (!current() || !account.authToken || account.serverUrl !== stored.entry.server
    || account.user?.username !== stored.entry.identity.username || core.getAccountFingerprint(account) !== fingerprint) return null
  const { snapshot } = await readOfflineSnapshot(access, account, 'etebase.vevent', true)
  if (!snapshot?.verified || !current() || await queue.hasSessionEnded(fingerprint)) return null
  // Leave calendar drafts and deletions to the regular queue projection.
  const pending = await queue.readQueueProjection({ accountEpoch: epoch, accountFingerprint: fingerprint })
  if (!current() || pending.some(row => row.collectionType === 'calendar')) return null
  const events = snapshot.collections.flatMap(({ collection, items }) => visible.has(collection.uid)
    ? items.map(item => {
      const content = snapshot.verified!.get(item)!.content
      const event = core.deserializeCalendarEvent(typeof content === 'string' ? content : new TextDecoder().decode(content))
      return { ...event, id: item.uid, calendarId: collection.uid }
    }) : [])
  if (!events.length || !current()) return null
  // Successful restore resets the in-memory stores and advances their epoch.
  // Keep the already verified display through the plan read only for that same identity.
  const displayCurrent = () => {
    if (current()) return true
    try {
      const { user, isAuthenticated } = useAuthStore.getState()
      return active() && boundary() && isAuthenticated && user?.id === owner && user.rememberDevice
        && getDeviceOwner() === owner && server() === base && offlineGeneration() === generation
        && (!user.etebasePrincipal || user.etebasePrincipal === String(stored.entry.identity.id))
        && androidBoundAccount() === email && checkAndroidSession(user.email, email) === 'allowed'
        && Date.now() < expires && !!reminderDeadline(owner)
    } catch { return false }
  }
  return { calendars, events, current: displayCurrent, expires }
}
