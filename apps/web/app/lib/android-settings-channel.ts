import { z } from 'zod'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'

// Native exposes this object with WebViewCompat.addWebMessageListener. Both
// directions carry JSON strings. IDs are UUIDs, args are always an object, and
// successful writes/actions return null unless they return a handoff attempt.
export const ANDROID_SETTINGS_BRIDGE = 'silentSuiteAndroidSettings'
export const ANDROID_SETTINGS_VERSION = 1
export const ANDROID_SETTINGS_REQUEST_BYTES = 4096
export const ANDROID_SETTINGS_REPLY_BYTES = 8192

export const integrationTypes = ['calendar', 'contacts', 'tasks'] as const
export const integrationModes = ['both', 'androidOnly', 'webOnly'] as const
export const notesNetworkPolicies = ['wifiOnly', 'any'] as const
export const androidAppLanguages = ['system', 'en', 'de', 'it', 'ru'] as const
export const themeModes = ['system', 'light', 'dark'] as const
export const syncIntervals = [-1, 900, 1800, 3600, 7200, 14400, 86400] as const

type Integration = typeof integrationTypes[number]
type IntegrationMode = typeof integrationModes[number]
type NotesNetwork = typeof notesNetworkPolicies[number]
type Theme = typeof themeModes[number]
type SyncInterval = typeof syncIntervals[number]
export const setupModes = ['androidOnly', 'webOnly'] as const
export type SetupMode = typeof setupModes[number]
type NoArgs = Record<string, never>

type GuideDomain = { type: Integration; uid?: string; file?: true }
type GuideReview = GuideDomain & { id: string }

export interface AndroidSettingsArgs {
  readGuideStatus: GuideDomain
  reviewGuide: GuideReview & { offset: number }
  startGuide: GuideReview & { target: number; sources: string }
  decideGuide: GuideReview & { choice: 'skip' | 'copy' | 'update' | 'cancel' }
  readReminders: { takeRoute: boolean }
  setReminders: { enabled: boolean }
  revokeReminders: NoArgs
  openExactAlarms: NoArgs
  beginReminders: { type: 'calendar' | 'tasks'; count: number; item: string; limited: boolean; revision: string }
  stageReminder: { lease: string; index: number; item: string; slot: string; title: string; at: number; wall: string; offset: number }
  commitReminders: { lease: string }
  resetSyncModes: NoArgs
  enableMasterSync: NoArgs
  installTasksOrg: NoArgs
  installOpenTasks: NoArgs
  hideTaskReminder: NoArgs
  openBatterySettings: NoArgs
  readLinkedCalendar: { uid: string; id: string; offset: number }
  settleLinkedCalendar: { uid: string; id: string; line: number; choice: 'DISCARD_DRAFT' | 'KEEP_PROVIDER' | 'APPLY_MINE' | 'CONFIRM' }
  readRemovedCalendars: NoArgs
  emailEventGuests: { uid: string; item: string }
  readTransfers: { offset: number }
  importCollection: { type: Integration; uid: string; file: boolean; id: string; offset: number }
  exportData: { type: Integration; uid?: string } | { type: 'zip' }
  readPresentation: { restored?: true }
  takeDestination: NoArgs
  readNavigation: NoArgs
  readFirstCalendarEvent: { uid: string; token: string }
  readSystemSync: { type: Integration; offset: number; revision: number }
  syncSystemType: { type: Integration }
  openSystemApp: { type: Integration }
  readDeviceSettings: NoArgs
  readHapticFeedback: NoArgs
  performHaptic: { kind: 'selection' | 'tap' | 'success' | 'warning' | 'error' | 'longPress'; mode: 'phone' | 'on' }
  readAccountSettings: NoArgs
  readBirthdaysState: NoArgs
  refreshAfterInvitation: NoArgs
  syncAll: NoArgs
  openAccountPicker: NoArgs
  addAccount: NoArgs
  openSubscription: NoArgs
  openSignInAgain: NoArgs
  // Only the bundled /setup/ page of a new account in setup may send this.
  saveSetupModes: Record<Integration, SetupMode>
  reviewWebAppData: { offset: number }
  confirmWebDataDeletion: { offer: string }
  syncNativeNotesForHandoff: NoArgs
  setConnectedCalendarsEnabled: { enabled: boolean }
  setNotesEnabled: { enabled: boolean }
  setNotesAutomaticNetwork: { policy: NotesNetwork }
  setNotesSyncNowNetwork: { policy: NotesNetwork }
  setBirthdaysEnabled: { enabled: boolean }
  setWidgetsEnabled: { enabled: boolean }
  setBackgroundRefresh: { enabled: boolean }
  setNewSync: { enabled: boolean }
  readCalendarWake: NoArgs
  setCalendarWake: { enabled: boolean }
  openClientCertificate: NoArgs
  openPasswordChange: NoArgs
  setSystemSync: { type: Integration; mode: IntegrationMode }
  openIntegrationPermissions: { type: Integration }
  setSyncInterval: { seconds: SyncInterval }
  setSyncWifiOnly: { enabled: boolean }
  clearLegacyWifiNetwork: NoArgs
  setPreferTasksOrg: { enabled: boolean }
  openNotificationSettings: NoArgs
  setChangeNotifications: { enabled: boolean }
  setTheme: { mode: Theme }
  setAppLanguage: { language: typeof androidAppLanguages[number] }
  resetHints: NoArgs
  openUnsyncedNotes: NoArgs
  saveReportDraft: { owner: string; text: string }
  readReportDraft: { owner: string; offset: number }
  readReportPreview: { scope: 'report' | 'debug' | 'scheduling'; preview: string; offset: number; failure?: string }
  useReport: {
    preview: string; action: 'send' | 'email' | 'copy'; kind: 'problem' | 'feature'
    summary: string; description: string; email: string; include: boolean; includeSync?: boolean; includeLog?: boolean
  } | { preview: string; action: 'clear' }
  useDebugInfo: { preview: string; action: 'share' | 'copy' }
  readCredits: NoArgs
  readLicense: { index: number; offset: number }
  setNativeProxy: { enabled: boolean; endpoint?: { host: string; port: number } }
  setDistrustSystemCertificates: { enabled: boolean }
  resetCertificates: NoArgs
  setLogToFile: { enabled: boolean }
  setVerboseLogging: { enabled: boolean }
  shareLog: NoArgs
  sendLog: NoArgs
  removePhoneCopies: { type: 'calendar' | 'tasks' }
  reviewRemoveAccount: NoArgs
  adoptSession: NoArgs
  readSessionSecret: NoArgs
  readSignOutCount: NoArgs | { type: Integration; uid: string; item?: string }
  reviewDeviceSignOut: { webCount: number; webToken?: string }
  awaitDeviceSync: NoArgs
}

export type AndroidSettingsOperation = keyof AndroidSettingsArgs
export type AndroidSettingsCommand<O extends AndroidSettingsOperation = AndroidSettingsOperation> = {
  [K in O]: { operation: K; args: AndroidSettingsArgs[K] }
}[O]
export type AndroidSettingsRequest<O extends AndroidSettingsOperation = AndroidSettingsOperation> =
  AndroidSettingsCommand<O> & { version: 1; id: string }

const notesEditor = z.enum(['native', 'web', 'transition'])
const birthdaysBlockCodes = ['contactsSyncPaused', 'contactsSyncEnabling'] as const
const systemLabel = z.enum([
  'CHECKING', 'SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED', 'NEVER_SYNCED', 'SYNCED', 'MANUAL',
  'INTERRUPTED', 'NETWORK', 'AUTHENTICATION', 'CONFIGURATION', 'PROVIDER', 'STORAGE',
  'PARENT_REFRESH', 'CHILD_REMOVED', 'UNKNOWN', 'SYNC_PAUSED', 'PERMISSION_NEEDED',
  'TASK_APP_NEEDED', 'SETUP_NEEDED',
])

const syncTime = z.number().int().positive().max(8640000000000000)
const serviceStatus = z.object({
  label: systemLabel,
  lastSuccessAt: syncTime.nullable(),
  lastIssue: z.object({
    at: syncTime, recovered: z.boolean(),
    reason: z.enum(['NETWORK', 'AUTHENTICATION', 'PERMISSION', 'PROVIDER', 'STORAGE', 'CONFIGURATION',
      'SETUP_REQUIRED', 'PARENT_REFRESH', 'CHILD_REMOVED', 'UNKNOWN', 'INTERRUPTED']),
  }).strict().optional(),
}).strict()
export type AndroidServiceStatus = z.infer<typeof serviceStatus>

const calendarWake = z.union([
  z.object({ visible: z.literal(false) }).strict(),
  z.object({
    visible: z.literal(true), on: z.boolean(), enabled: z.boolean(),
    status: z.enum(['off', 'notSaved', 'settingUp', 'on', 'paused', 'installPushApp', 'wrongPushServer', 'noAnswer',
      'unreachable', 'notAvailable', 'offline']),
    server: z.string().max(253).optional(),
  }).strict(),
])

const integration = z.object({
  mode: z.enum(integrationModes),
  availability: z.enum(['ready', 'waiting', 'permissionRequired', 'unavailable']),
  automatic: z.boolean(),
  status: serviceStatus.optional(),
}).strict()

const navigationEntry = z.object({ mode: z.enum(integrationModes), label: systemLabel.optional() }).strict()

const guideCount = z.number().int().nonnegative().safe()
const guideLabel = z.string().max(80)
const guideStatus = z.union([
  z.object({
    state: z.literal('nothing'), id: z.string().uuid(),
    problem: z.enum(['contactsFile', 'noPicker', 'nothingImported']),
  }).strict(),
  z.object({ state: z.enum(['idle', 'interrupted', 'cancelled']) }).strict(),
  z.object({ state: z.enum(['running', 'choice']), id: z.string().uuid(), done: guideCount, total: guideCount }).strict(),
  z.object({
    state: z.literal('finished'), id: z.string().uuid(), added: guideCount, updated: guideCount,
    failed: guideCount, total: guideCount, ambiguous: z.boolean(),
  }).strict(),
])

const guidePage = z.union([
  z.object({ reason: z.enum(['permission', 'appOnly', 'taskApp', 'sync', 'offline', 'overflow', 'unavailable']) }).strict(),
  z.object({
    id: z.string().uuid(), free: z.boolean(), phoneOnly: guideCount, more: z.boolean(),
    sources: z.array(z.object({ label: guideLabel, checked: z.boolean() }).strict()).max(6),
    targets: z.array(guideLabel).max(6),
  }).strict(),
])

export const androidSettingsReadResults = {
  readSignOutCount: z.object({ count: z.number().int().nonnegative().safe().nullable() }).strict(),
  readGuideStatus: guideStatus,
  reviewGuide: guidePage,
  importCollection: guidePage,
  readCredits: z.object({
    warranty: z.string().min(1),
    components: z.array(z.object({
      title: z.string().min(1), website: z.string().url().startsWith('https://'), copyright: z.string().min(1),
    }).strict()).min(1),
  }).strict(),
  readLicense: z.object({ text: z.string().min(1).max(6000), more: z.boolean() }).strict(),
  readNavigation: z.object({ calendar: navigationEntry, contacts: navigationEntry, tasks: navigationEntry }).strict(),
  readLinkedCalendar: z.object({
    id: z.string().uuid(), more: z.boolean(), data: z.string().regex(/^[A-Za-z0-9_-]*$/),
  }).strict(),
  readRemovedCalendars: z.object({
    uids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(32),
  }).strict(),
  readTransfers: z.object({
    ready: z.array(z.enum(integrationTypes)).max(3),
    collections: z.array(z.object({
      type: z.enum(integrationTypes), uid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      name: z.string().max(96), writable: z.boolean(),
    }).strict()).max(6),
    more: z.boolean(),
  }).strict(),
  readPresentation: z.object({
    phonePalette: z.string().length(66).regex(/^[0-9a-f]+$/).optional(),
    guideOffer: z.literal(true).optional(),
    guidePending: z.literal(true).optional(),
    destination: z.literal(true).optional(),
    unsyncedNotes: z.literal(true).optional(),
    connectedCalendarsEnabled: z.boolean().optional(),
    calendar: z.boolean(), tasks: z.boolean(), contacts: z.boolean(), notesEditor,
    offlineBinding: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict(),
  readFirstCalendarEvent: z.object({ ready: z.boolean(), name: z.string().max(240).optional(), title: z.string().max(240).optional() }).strict(),
  readSystemSync: z.object({
    type: z.enum(integrationTypes),
    label: systemLabel,
    lastSuccessAt: z.number().int().positive().max(8640000000000000).nullable(),
    interval: z.union([z.literal(-1), z.number().int().positive()]),
    master: z.boolean(), automatic: z.boolean(), canSync: z.boolean(),
    provider: z.boolean(), permissionRequired: z.boolean(),
    collections: z.array(z.object({
      uid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
      name: z.string().max(240), readOnly: z.boolean(), removed: z.boolean(),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      itemCount: z.number().int().nonnegative().max(2147483647).optional(),
    }).strict()).max(4),
    total: z.number().int().nonnegative().nullable(),
    offset: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
  }).strict(),
  readDeviceSettings: z.object({
    appVersion: z.string().min(1),
    preferTasksOrg: z.boolean(),
    notificationsAllowed: z.boolean(),
    showChangeNotification: z.boolean(),
    theme: z.enum(themeModes),
    appLanguage: z.enum(androidAppLanguages).nullable().optional(),
    proxyEnabled: z.boolean(),
    proxyConfigured: z.boolean(),
    distrustSystemCertificates: z.boolean(),
    canResetCertificates: z.boolean(),
    logToFile: z.boolean(),
    verboseLogging: z.boolean(),
  }).strict(),
  readCalendarWake: calendarWake,
  readHapticFeedback: z.object({ phoneEnabled: z.boolean() }).strict(),
  readBirthdaysState: z.object({
    enabled: z.boolean().nullable(),
    blockedBy: z.enum(birthdaysBlockCodes).nullable(),
  }).strict(),
  readAccountSettings: z.object({
    matchesBoundAccount: z.boolean(),
    canSignInAgain: z.boolean().optional(),
    useWebHome: z.boolean(),
    activeConsent: z.boolean(),
    hasEarlierWebData: z.boolean(),
    notesEditor,
    connectedCalendarsEnabled: z.boolean().optional(),
    notesEnabled: z.boolean(),
    notesAutomaticNetwork: z.enum(notesNetworkPolicies),
    notesSyncNowNetwork: z.enum(notesNetworkPolicies),
    widgetsEnabled: z.boolean(),
    backgroundRefresh: z.boolean().optional(),
    newSync: z.enum(['off', 'on', 'paused']),
    calendarWidgetsAvailable: z.boolean(),
    calendarReminderWarning: z.enum(['missing', 'blocked', 'uncertain']).optional(),
    repairs: z.object({
      unreadable: z.boolean(),
      masterPaused: z.boolean(),
      batteryRestricted: z.boolean(),
      taskProvider: z.enum(['tasksOrg', 'openTasks', 'none']),
      installTasksOrg: z.boolean(),
      installOpenTasks: z.boolean(),
      taskReminder: z.boolean(),
      failures: z.array(z.object({
        ticket: z.string().uuid(), service: z.enum(['calendar', 'contacts', 'tasks', 'notes']), recent: z.boolean(),
      }).strict()).max(4).optional(),
      failureDraft: z.boolean().optional(),
      pendingNotes: z.number().int().nonnegative().safe().nullable().optional(),
      notesStatus: serviceStatus.extend({ held: z.enum(['wifi', 'savedWifi']).optional() }).optional(),
    }).strict().optional(),
    integrations: z.object({ calendar: integration, contacts: integration, tasks: integration }).strict(),
    syncInterval: z.union([z.literal(-1), z.literal(900), z.literal(1800), z.literal(3600), z.literal(7200), z.literal(14400), z.literal(86400)]),
    syncWifiOnly: z.boolean(),
    hasLegacyWifiNetwork: z.boolean(),
    hasUnsyncedNotes: z.boolean(),
    canRemoveAccount: z.boolean(),
    hosted: z.boolean().optional(),
    clientCertificate: z.boolean().optional(),
  }).strict(),
}

const androidSettingsResults = {
  ...androidSettingsReadResults,
  reviewWebAppData: z.object({ offer: z.string().uuid(), kept: z.boolean(), notes: z.boolean(), more: z.boolean() }).strict(),
  readReportDraft: z.object({ text: z.string().min(1).max(1024), more: z.boolean(), locked: z.boolean() }).strict().nullable(),
  readReportPreview: z.object({ preview: z.string().uuid(), text: z.string().min(1).max(1024), more: z.boolean(), history: z.literal(true).optional(), log: z.literal(true).optional() }).strict(),
  useReport: z.object({
    status: z.enum(['sent', 'unconfirmed', 'copied', 'opened', 'noMail', 'email', 'cleared', 'expired', 'rejected', 'required', 'tooLong', 'characters']),
    field: z.enum(['SUMMARY', 'DESCRIPTION', 'CONTACT_EMAIL', 'BODY']).optional(),
    reference: z.string().max(16).optional(),
  }).strict(),
  // Empty when the relay gave no reference code.
  sendLog: z.object({ reference: z.string().max(16) }).strict(),
  useDebugInfo: z.object({ status: z.enum(['copied', 'opened']) }).strict(),
  // One place Android was asked to open, for example from a notification.
  takeDestination: z.object({ path: z.string().max(256).nullable() }).strict(),
  setCalendarWake: calendarWake,
  startGuide: guideStatus,
  decideGuide: guideStatus,
  readReminders: z.object({
    enabled: z.boolean(), exact: z.boolean(), permitted: z.boolean(), limited: z.boolean(), retrying: z.boolean(),
    calendar: z.string(), tasks: z.string(), destination: z.enum(['calendar', 'tasks']).optional(),
    item: z.string().regex(/^[a-f0-9]{64}$/).optional(), at: z.number().int().safe().optional(),
    // The types that only SilentSuite can ring for.
    kept: z.array(z.enum(['calendar', 'tasks'])).default([]),
  }).strict(),
  beginReminders: z.object({ lease: z.string().uuid() }).strict(),
  // The account's own session for an empty web home of an account made by the web sign-in.
  adoptSession: z.object({ session: z.string().max(7000).regex(/^[A-Za-z0-9_\-+/=]+$/) }).strict(),
  // See android-session-secret.ts. Null when this phone can't keep one.
  readSessionSecret: z.object({ secret: z.string().regex(/^[0-9a-f]{64}$/).nullable() }).strict(),
  // Web → native returns the token that the bound view must settle.
}
type OperationWithResult = keyof typeof androidSettingsResults
export type AndroidSettingsResult<O extends AndroidSettingsOperation> =
  O extends OperationWithResult ? z.infer<typeof androidSettingsResults[O]> : null
export type AndroidDeviceSettings = AndroidSettingsResult<'readDeviceSettings'>
export type AndroidAccountSettings = AndroidSettingsResult<'readAccountSettings'>

const errorCode = z.enum(['invalid', 'unavailable', 'stale', 'cancelled', 'failed', 'blocked', 'webNotes', ...birthdaysBlockCodes])
export type AndroidSettingsErrorCode = z.infer<typeof errorCode>
const envelope = { version: z.literal(ANDROID_SETTINGS_VERSION), id: z.string().uuid() }
const replySchema = z.discriminatedUnion('ok', [
  z.object({ ...envelope, ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ ...envelope, ok: z.literal(false), error: errorCode }).strict(),
])
export type AndroidSettingsReply = z.infer<typeof replySchema>

export class AndroidSettingsError extends Error {
  constructor(public readonly code: AndroidSettingsErrorCode, public readonly uncertain = false) {
    super(code)
  }
}

interface AndroidMessagePort {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

export interface AndroidSettingsClient {
  request<O extends AndroidSettingsOperation>(command: AndroidSettingsCommand<O>): Promise<AndroidSettingsResult<O>>
  close(): void
}

/** A document-owned client. Each settings mount closes its requests on exit. */
export function connectAndroidSettings(): AndroidSettingsClient | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  const port = (window as Window & { [ANDROID_SETTINGS_BRIDGE]?: AndroidMessagePort })[ANDROID_SETTINGS_BRIDGE]
  if (typeof port?.postMessage !== 'function' || typeof port.addEventListener !== 'function' ||
    typeof port.removeEventListener !== 'function') return null

  const epoch = getAccountEpoch()
  let closed = false
  const pending = new Map<string, (reply: AndroidSettingsReply | AndroidSettingsError) => void>()
  const onMessage = (event: MessageEvent) => {
    if (typeof event.data !== 'string' || event.data.length > ANDROID_SETTINGS_REPLY_BYTES) return
    try {
      if (new TextEncoder().encode(event.data).length > ANDROID_SETTINGS_REPLY_BYTES) return
      const parsed = replySchema.safeParse(JSON.parse(event.data))
      if (parsed.success) pending.get(parsed.data.id)?.(parsed.data)
    } catch {
      // A malformed reply never settles a request.
    }
  }
  const close = () => {
    if (closed) return
    closed = true
    port.removeEventListener('message', onMessage)
    window.removeEventListener('pagehide', close)
    for (const complete of pending.values()) complete(new AndroidSettingsError('stale'))
  }
  port.addEventListener('message', onMessage)
  window.addEventListener('pagehide', close)

  return {
    async request<O extends AndroidSettingsOperation>(command: AndroidSettingsCommand<O>) {
      if (closed || !isCurrentAccountEpoch(epoch)) throw new AndroidSettingsError('stale')
      const id = crypto.randomUUID()
      const request: AndroidSettingsRequest<O> = { version: ANDROID_SETTINGS_VERSION, id, ...command }
      const raw = JSON.stringify(request)
      const limit = command.operation === 'useReport' || command.operation === 'saveReportDraft' ? 32 * 1024 : ANDROID_SETTINGS_REQUEST_BYTES
      if (new TextEncoder().encode(raw).length > limit) {
        throw new AndroidSettingsError('invalid')
      }
      const result = await new Promise<unknown>((resolve, reject) => {
        const complete = (reply: AndroidSettingsReply | AndroidSettingsError) => {
          pending.delete(id)
          clearTimeout(timeout)
          if (reply instanceof AndroidSettingsError) reject(reply)
          else if (closed || !isCurrentAccountEpoch(epoch)) reject(new AndroidSettingsError('stale'))
          else if (!reply.ok) reject(new AndroidSettingsError(reply.error))
          else resolve(reply.result)
        }
        // A send includes reading the final native confirmation and one 20-second transport attempt.
        const wait = command.operation === 'useReport' && 'action' in command.args && command.args.action === 'send' ? 300_000 : 60_000
        const timeout = setTimeout(() => complete(new AndroidSettingsError('unavailable', true)), wait)
        pending.set(id, complete)
        try {
          port.postMessage(raw)
        } catch {
          complete(new AndroidSettingsError('unavailable'))
        }
      })
      const schema = Object.hasOwn(androidSettingsResults, command.operation)
        ? androidSettingsResults[command.operation as OperationWithResult]
        : z.null()
      const parsed = schema.safeParse(result)
      if (!parsed.success) throw new AndroidSettingsError('invalid', true)
      return parsed.data as AndroidSettingsResult<O>
    },
    close,
  }
}
