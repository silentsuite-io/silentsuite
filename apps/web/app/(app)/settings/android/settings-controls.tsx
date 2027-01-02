'use client'

import { AppearanceSetting } from '../experimental/appearance-setting'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { haptic } from '@/app/lib/haptics'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { useCalendarOpen } from '@/app/components/use-calendar-open'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { Input } from '@silentsuite/ui'
import { changeAndroidIntegration, publishAndroidIntegrations, useAndroidNotesVisible } from '@/app/lib/android-presentation'
import { ConnectedCalendarsSetting } from '@/app/lib/hosted-caldav/settings'
import { AndroidSignOutReview } from '@/app/components/android-sign-out-review'
import { captureSignOutAccount, type SignOutAccount } from '@/app/lib/local-only-changes'
import { getAccountEpoch, isCurrentAccountEpoch, readLogoutGeneration } from '@/app/lib/account-epoch'
import { androidNotesSettingsHref } from '@/app/lib/android-bundle'
import { collectionHref, takeImportTarget } from '@/app/lib/collection-link'
import { ChoiceRow, Group, NoticeRow, Row, SwitchRow, TextButton } from './rows'
import { SendLog } from '../report/send-log'
import { AndroidCalendarSetup } from './first-calendar-android'
import { AndroidImportGuide, CollectionImport } from './android-import-guide'
import { AndroidReport, restoreReportDraft, type ReportDraft, type ReportScreen } from './android-report'
import { AndroidLicenses } from './android-licenses'
import { RemovedCalendars } from '../collection/linked-calendar'
import { OfflineCopySetting } from '../experimental/offline-copy-setting'
import { takeGuideOffer } from '@/app/lib/android-guide-offer'
import type { AndroidSettingsTopic } from './settings-list'
import {
  AndroidSettingsError,
  connectAndroidSettings,
  integrationModes,
  setupModes,
  integrationTypes,
  notesNetworkPolicies,
  syncIntervals,
  androidAppLanguages,
  themeModes,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidServiceStatus,
  type AndroidSettingsClient,
  type AndroidSettingsCommand,
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'


interface SettingsSnapshot { device: AndroidDeviceSettings; account: AndroidAccountSettings }

async function readReminders(client: AndroidSettingsClient) {
  const read = () => client.request({ operation: 'readReminders', args: { takeRoute: false } })
  try {
    return await read()
  } catch (error) {
    if (error instanceof AndroidSettingsError && error.code === 'stale') return read().catch(() => null)
    return null
  }
}

async function readSettings(client: AndroidSettingsClient): Promise<SettingsSnapshot> {
  const [device, account] = await Promise.all([
    client.request({ operation: 'readDeviceSettings', args: {} }),
    client.request({ operation: 'readAccountSettings', args: {} }),
  ])
  if (!account.matchesBoundAccount) throw new AndroidSettingsError('stale')
  return { device, account }
}

/** The controls of one topic. Every topic reads the same native snapshot and shares the write rules in `run`. */
export function AndroidSettingsControls({ topic, plan }: {
  topic: Exclude<AndroidSettingsTopic, 'calendar' | 'date-time'> | 'account' | 'experimental'; plan?: string
}) {
  const system = useTranslations('SystemSync')
  const shared = useTranslations('SharedSync')
  const locale = useLocale()
  const syncStatus = useSyncStore(state => state.syncStatus)
  const experimental = topic === 'experimental'
  const appearance = topic === 'appearance'
  const extras = topic === 'extras'
  const t = useTranslations('AndroidSettings')
  const navigation = useTranslations('Navigation')
  const report = useTranslations('SettingsReport')
  const integrationLabels = { calendar: navigation('calendar'), contacts: navigation('contacts'), tasks: navigation('tasks') }
  const networkLabels = { wifiOnly: t('wifiOnly'), any: t('anyNetwork') }
  const languageLabel = useTranslations('SettingsAccount.Preferences.Language')('title')
  const themeLabels = { system: t('followSystem'), light: t('light'), dark: t('dark') }
  const intervalLabels = {
    [-1]: t('manual'),
    900: t('minutes', { count: 15 }),
    1800: t('minutes', { count: 30 }),
    3600: t('hours', { count: 1 }),
    7200: t('hours', { count: 2 }),
    14400: t('hours', { count: 4 }),
    86400: t('hours', { count: 24 }),
  }
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const tBirthdays = useTranslations('SettingsExperimental.BirthdaysContacts')
  const userId = useAuthStore(s => s.user?.id)
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const generation = topic === 'help' || topic === 'sync' ? readLogoutGeneration() : undefined
  // Self-hosted sessions share a placeholder user ID. Never restore on that ID alone.
  const owner = userId && generation !== undefined && (userId !== 'self-hosted' || fingerprint)
    ? JSON.stringify([userId, userId === 'self-hosted' ? fingerprint : null, generation]) : null
  const [screen, setScreen] = useState<{
    page: ReportScreen; client: AndroidSettingsClient; owner: string | null; epoch: number; draft?: ReportDraft
    failure?: string; initialSummary?: string
  } | null>(null)
  const showReport = (page: ReportScreen, failure?: string, initialSummary?: string) => () => {
    if (clientRef.current && snapshot && !changing.current)
      setScreen({ page, failure, initialSummary, client: clientRef.current, owner, epoch: getAccountEpoch() })
  }
  const first = useTranslations('FirstCalendar')
  const [setup, setSetup] = useState<'signup' | 'repeat'>()
  const setupRefresh = useRef<() => void>(() => {})
  const [guide, setGuide] = useState<AndroidSettingsClient | null>(null)
  const clientRef = useRef<AndroidSettingsClient | null>(null)
  const changing = useRef(false)
  const readSequence = useRef(0)
  const pendingRefresh = useRef<(() => Promise<void>) | null>(null)
  const [deviceReview, setDeviceReview] = useState<SignOutAccount | null>(null)
  const [showAdvancedSync, setShowAdvancedSync] = useState(false)
  const [loading, setLoading] = useState(true)
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [birthdays, setBirthdays] = useState<AndroidSettingsResult<'readBirthdaysState'> | null>(null)
  const transfer = useTranslations('AndroidTransfers')
  const tExperiments = useTranslations('Experiments')
  const importHelp = useTranslations('AndroidImportGuide')
  const [destination, setDestination] = useState<AndroidSettingsResult<'readTransfers'>['collections'][number]>()
  const [wake, setWake] = useState<AndroidSettingsResult<'readCalendarWake'> | null>(null)
  const [transfers, setTransfers] = useState<(AndroidSettingsResult<'readTransfers'> & { offset: number }) | null>(null)
  const [syncChanges, setSyncChanges] = useState(0)
  const readSyncChanges = useRef(0)
  const [rereading, setRereading] = useState(false)
  const reread = useRef<Promise<void> | null>(null)
  const notes = useTranslations('AndroidNotes')
  const tNotifications = useTranslations('Notifications')
  const hapticChoice = usePreferencesStore(s => s.hapticFeedback)
  const setHapticFeedback = usePreferencesStore(s => s.setHapticFeedback)
  // null while the phone setting is still being read, undefined if it could not be read.
  const [phoneHaptics, setPhoneHaptics] = useState<boolean | null | undefined>(null)
  const [busy, setBusy] = useState(false)
  const router = useRouter()
  const notesVisible = useAndroidNotesVisible()
  const [openAfterSwitch, setOpenAfterSwitch] = useState(false)
  const waitingForNotes = useRef(false)
  useEffect(() => {
    // The Notes tab links here while notes still move. Wait for the shell to verify the new owner and session.
    if (openAfterSwitch && notesVisible && window.location.hash === '#notes') router.replace('/notes/')
  }, [openAfterSwitch, notesVisible, router])
  const [error, setError] = useState('')
  const [proxyHost, setProxyHost] = useState('')
  const [reminders, setReminders] = useState<AndroidSettingsResult<'readReminders'> | null>()
  const [proxyPort, setProxyPort] = useState('')
  const [webData, setWebData] = useState<(AndroidSettingsResult<'reviewWebAppData'> & { offset: number }) | null>(null)
  const [proxyOpen, setProxyOpen] = useState(false)
  const { theme, setTheme } = useTheme()
  useEffect(() => {
    // Earlier versions linked the Notes choice here.
    if (experimental && window.location.hash === '#notes') router.replace(androidNotesSettingsHref)
  }, [experimental, router])
  useEffect(() => { setError(''); setDestination(undefined); setSetup(undefined) }, [topic])
  // A collection's page sends its import here. Android checks the type and the access again.
  useEffect(() => {
    if (topic !== 'transfers' || !transfers) return
    const target = takeImportTarget()
    if (target && transfers.ready.includes(target.type)) setDestination({ ...target, name: target.name.slice(0, 96), writable: true })
  }, [topic, transfers])

  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) {
      setLoading(false)
      return
    }
    clientRef.current = client
    setScreen(current => current?.client === client ? current : null)
    let restored = false
    const refresh = async (): Promise<void> => {
      setScreen(current => current && isCurrentAccountEpoch(current.epoch) ? current : null)
      if (changing.current) {
        pendingRefresh.current = refresh
        return
      }
      setWebData(null)
      setTransfers(null)
      const request = ++readSequence.current
      const epoch = getAccountEpoch()
      const currentRead = () => clientRef.current === client && request === readSequence.current && isCurrentAccountEpoch(epoch)
      if (appearance) {
        void readReminders(client).then(state => {
          if (currentRead()) setReminders(state)
        })
        void client.request({ operation: 'readHapticFeedback', args: {} }).then(state => {
          if (currentRead()) setPhoneHaptics(state.phoneEnabled)
        }, () => { if (currentRead()) setPhoneHaptics(undefined) })
      }
      if (extras) {
        void client.request({ operation: 'readBirthdaysState', args: {} }).then(state => {
          if (currentRead()) setBirthdays(state)
        }, () => {
          if (currentRead()) setBirthdays(null)
        })
      }
      if (experimental) {
        void client.request({ operation: 'readCalendarWake', args: {} }).then(state => {
          if (currentRead()) setWake(state)
        }, () => {
          if (currentRead()) setWake(null)
        })
      }
      try {
        const next = await readSettings(client)
        if (currentRead() && !restored && owner && (topic === 'help' || (topic === 'sync' && next.account.repairs?.failureDraft))) {
          const draft = await restoreReportDraft(client, owner).catch(() => null)
          if (currentRead()) {
            restored = true
            if (draft && !!draft.failure === (topic === 'sync'))
              setScreen(current => current ?? { page: draft.kind, failure: draft.failure, client, owner, epoch, draft })
          }
        }
        if (currentRead() && !changing.current) {
          setLoading(false)
          if (!next.account.repairs?.unreadable) publishAndroidIntegrations(next.account.integrations)
          if (topic === 'transfers' && next.account.useWebHome) {
            if (takeGuideOffer(epoch)) setSetup('signup')
            setGuide(client)
          }
          // The Notes tab leads here while the last Android changes are sent. Go on to Notes after that.
          if (topic === 'notes' && next.account.useWebHome) {
            if (next.account.notesEditor === 'native') waitingForNotes.current = true
            else if (next.account.notesEditor === 'web' && waitingForNotes.current) {
              waitingForNotes.current = false
              setOpenAfterSwitch(true)
            }
          }
          setSnapshot(next)
        }
      } catch (failure) {
        if (currentRead() && !changing.current) {
          if (failure instanceof AndroidSettingsError && failure.code === 'stale') setScreen(null)
          setSnapshot(null)
          setLoading(false)
        }
      }
    }
    setupRefresh.current = refresh
    void refresh()
    if (topic === 'sync') window.addEventListener('systemsyncchange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      clientRef.current = null
      pendingRefresh.current = null
      window.removeEventListener('systemsyncchange', refresh)
      window.removeEventListener('focus', refresh)
      client.close()
    }
  }, [appearance, experimental, extras, topic, owner])

  const run = async (command: AndroidSettingsCommand) => {
    const client = clientRef.current
    if (!client || !snapshot || changing.current) return
    if (command.operation === 'setBirthdaysEnabled' && (free || birthdays?.enabled == null || birthdays.blockedBy !== null)) return
    changing.current = true
    readSequence.current++
    setBusy(true)
    setError('')
    const epoch = getAccountEpoch()
    const stillCurrent = () => clientRef.current === client && isCurrentAccountEpoch(epoch)
    const updateSnapshot = async () => {
      const next = await readSettings(client)
      if (stillCurrent()) {
        if (!next.account.repairs?.unreadable) publishAndroidIntegrations(next.account.integrations)
        setSnapshot(next)
      }
      return next
    }
    try {
      const pending = reread.current
      if (pending && (command.operation === 'readTransfers' || command.operation === 'exportData')) {
        // Android never answers a read that ends while the app is in the background, so the wait is short.
        await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 1000))])
        if (reread.current === pending) {
          reread.current = null
          setRereading(false)
        }
      }
      if (command.operation === 'reviewWebAppData') {
        const page = await client.request(command)
        if (stillCurrent()) setWebData({ ...page, offset: command.args.offset })
        return
      }
      if (command.operation === 'setCalendarWake') {
        const state = await client.request(command)
        if (stillCurrent()) setWake(state)
        return
      }
      if (command.operation === 'syncAll') useSyncStore.getState().simulateSyncCycle()
      if (command.operation === 'readTransfers') {
        const page = await client.request(command)
        if (stillCurrent()) setTransfers({ ...page, offset: command.args.offset })
        return
      }
      if (command.operation === 'exportData') {
        // Android reports completion. A picker launch alone says nothing about the result.
        await client.request(command)
        return
      }
      if (command.operation === 'setSystemSync') {
        await changeAndroidIntegration(command.args.type, async () => {
          if (!stillCurrent()) return
          try {
            await client.request(command)
          } catch (failure) {
            if (!(failure instanceof AndroidSettingsError) || failure.code !== 'failed') throw failure
            // A previous pause may still be settling. Refresh the actual mode before reporting it.
            const next = await updateSnapshot()
            if (next.account.integrations[command.args.type].availability !== 'waiting') throw failure
            if (stillCurrent()) setError(t('previousChangePending'))
            return
          }
          await updateSnapshot()
          if (stillCurrent()) window.dispatchEvent(new Event('focus'))
        })
      } else {
        await client.request(command)
        if (command.operation === 'confirmWebDataDeletion' && stillCurrent()) setWebData(null)
        if (command.operation === 'openSignInAgain') return
        if ((command.operation === 'setReminders' || command.operation === 'removePhoneCopies') && stillCurrent()) {
          const saved = await readReminders(client)
          if (!stillCurrent()) return
          setReminders(saved)
          window.dispatchEvent(new Event('focus'))
        }
        // Launch acknowledgements precede Android's onResume snapshot.
        if (command.operation === 'installTasksOrg' || command.operation === 'installOpenTasks' ||
          command.operation === 'openBatterySettings' || command.operation === 'openIntegrationPermissions' ||
          command.operation === 'openSystemApp' || command.operation === 'openClientCertificate' || command.operation === 'openExactAlarms' || command.operation === 'openNotificationSettings') return
        if (command.operation === 'setBirthdaysEnabled' && stillCurrent())
          setBirthdays({ enabled: command.args.enabled, blockedBy: null })
        await updateSnapshot()
      }
    } catch (failure) {
      if (!stillCurrent()) return
      const code = failure instanceof AndroidSettingsError ? failure.code : 'failed'
      if (code === 'webNotes') {
        setError(notes('nativeRefusal'))
        return
      }
      if ((command.operation === 'confirmWebDataDeletion' || command.operation === 'reviewWebAppData') && code !== 'cancelled')
        setWebData(null)
      if (code === 'stale') setSnapshot(null)
      if (code !== 'stale' && (command.operation === 'resetSyncModes' || command.operation === 'enableMasterSync' ||
        command.operation === 'hideTaskReminder')) window.dispatchEvent(new Event('focus'))
      if (command.operation === 'setBirthdaysEnabled' && (code === 'contactsSyncPaused' || code === 'contactsSyncEnabling')) {
        setBirthdays(previous => previous && { ...previous, blockedBy: code })
        return
      }
      if (command.operation === 'openSystemApp') {
        setError(system('noApp'))
        return
      }
      if (code !== 'cancelled') setError(code === 'unavailable' ? t('controlUnavailable') : t('changeFailed'))
      if (command.operation === 'setBirthdaysEnabled' && code !== 'stale') {
        setBirthdays(null)
        const state = await client.request({ operation: 'readBirthdaysState', args: {} }).catch(() => null)
        if (stillCurrent()) setBirthdays(state)
      }
    } finally {
      changing.current = false
      if (clientRef.current === client) {
        setBusy(false)
        const refresh = pendingRefresh.current
        pendingRefresh.current = null
        void refresh?.()
      }
    }
  }

  // ntfy answers within seconds. The switch itself reports when it did not.
  const settingUp = wake?.visible && wake.status === 'settingUp'
  useEffect(() => {
    if (!settingUp) return
    const timer = setInterval(() => {
      const client = clientRef.current
      if (!client || changing.current) return
      const request = readSequence.current
      void client.request({ operation: 'readCalendarWake', args: {} }).then(state => {
        if (clientRef.current === client && request === readSequence.current) setWake(state)
      }, () => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [settingUp])

  const open = (command: AndroidSettingsCommand) => () => void run(command)
  const retry = () => window.dispatchEvent(new Event('focus'))
  const account = snapshot?.account
  const calendar = topic === 'sync' && !screen ? account?.integrations.calendar : undefined
  // Keep the existing all-types Sync now action and its scope visible in one place.
  const calendarNeedsSync = calendar?.mode === 'both' && calendar.availability === 'ready'
    && calendar.status?.lastSuccessAt === null
  const syncDisabled = syncStatus === 'offline' || syncStatus === 'syncing'
  const calendarOpen = useCalendarOpen(calendar?.mode === 'both' && (calendar.availability === 'ready'
    || calendar.availability === 'permissionRequired') ? calendar.status : undefined,
    calendar?.availability === 'permissionRequired', busy, !!error,
    open({ operation: 'openSystemApp', args: { type: 'calendar' } }),
    open({ operation: 'syncAll', args: {} }),
    open({ operation: 'openIntegrationPermissions', args: { type: 'calendar' } }))
  const device = snapshot?.device
  const placeholder = loading ? '' : t('unavailable')

  // The import and export page needs a list from Android. A new snapshot (also after returning from a
  // file picker) asks once; a failed read waits for the next one instead of repeating itself.
  const runRef = useRef(run)
  runRef.current = run
  useEffect(() => {
    if (topic === 'transfers' && account?.useWebHome) void runRef.current({ operation: 'readTransfers', args: { offset: 0 } })
  }, [topic, account])

  // A type that is missing here can finish its first sync while the page is open. That can happen
  // during a read or a command, so the change is counted and the list is read again afterwards.
  useEffect(() => {
    if (topic !== 'transfers') return
    const changed = () => setSyncChanges(count => count + 1)
    window.addEventListener('systemsyncchange', changed)
    return () => window.removeEventListener('systemsyncchange', changed)
  }, [topic])
  const incomplete = topic === 'transfers' && !destination && transfers && transfers.ready.length < integrationTypes.length
    ? transfers.offset : undefined
  useEffect(() => {
    const client = clientRef.current
    if (!client || busy || changing.current || rereading || incomplete === undefined || syncChanges === readSyncChanges.current) return
    // Android refuses a second read while one is open. A change during this one is read when it ends.
    const previous = readSyncChanges.current
    readSyncChanges.current = syncChanges
    const request = readSequence.current
    setRereading(true)
    const pending: Promise<void> = client.request({ operation: 'readTransfers', args: { offset: incomplete } }).then(page => {
      if (clientRef.current === client && request === readSequence.current) setTransfers({ ...page, offset: incomplete })
      else readSyncChanges.current = previous
    }, () => {}).then(() => {
      if (reread.current !== pending) return
      reread.current = null
      setRereading(false)
    })
    reread.current = pending
  }, [busy, incomplete, rereading, syncChanges])

  // Android draws its own screens, so one choice sets both. The app's part works without Android.
  const chooseTheme = (mode: typeof themeModes[number]) => {
    setTheme(mode)
    void run({ operation: 'setTheme', args: { mode } })
  }

  function accountRows() {
    return (
      <>
        <Group>
          {account?.hosted !== false &&
            <Row label={t('subscription')} value={plan} onClick={open({ operation: 'openSubscription', args: {} })} />}
          {account?.activeConsent && account.canSignInAgain && (
            <Row label={t('signInAgain')} onClick={open({ operation: 'openSignInAgain', args: {} })} />
          )}
          <Row label={t('switchAccount')} onClick={open({ operation: 'openAccountPicker', args: {} })} />
          <Row label={t('addAccount')} onClick={open({ operation: 'addAccount', args: {} })} />
        </Group>
        <Group>
          <Row danger label={t('signOut')} onClick={() => setDeviceReview(captureSignOutAccount())} />
        </Group>
        {deviceReview && <AndroidSignOutReview account={deviceReview} onClose={() => setDeviceReview(null)} />}
      </>
    )
  }

  function serviceDetails(status: AndroidServiceStatus, headline: string | null = system(`status.${status.label}`)) {
    if (!headline && !status.lastIssue && !status.lastSuccessAt) return null
    const time = (at: number) => new Date(at).toLocaleString(locale, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    })
    const issue = status.lastIssue
    return <p className="px-4 pb-3 text-xs text-[rgb(var(--muted))]">
      {headline}
      {issue && <span className="block">{system(issue.recovered ? 'previousIssue' : 'lastIssue', {
        reason: system(`reason.${issue.reason}`), time: time(issue.at),
      })}</span>}
      {status.lastSuccessAt && <span className="block">{system('lastSuccess', { time: time(status.lastSuccessAt) })}</span>}
    </p>
  }

  function syncRows() {
    const repairs = account?.useWebHome && account.activeConsent ? account.repairs : undefined
    const reports = !!repairs?.failures?.length && <Group>
      {repairs.failures.map(({ ticket, service, recent }) => {
        const name = navigation(service)
        return <Row key={ticket} label={t(recent ? 'reportRecentFailure' : 'reportFailure', { service: name })}
          onClick={showReport('problem', ticket, t('reportSyncSummary', { service: name }))} />
      })}
    </Group>
    const nativeNotes = account?.notesEnabled && account.notesEditor === 'native' ? repairs?.notesStatus : undefined
    const pending = repairs?.pendingNotes
    const pendingText = !account?.hasUnsyncedNotes ? undefined : pending === undefined
      ? notes('unsyncedNotes') : pending === null ? notes('checkFailed') : system('pendingNotes', { count: pending })
    const pendingHeadline = nativeNotes?.label === 'SYNCED' && !nativeNotes.held
    const notesSummary = (nativeNotes || pendingText) && <Group>
      <Row label={navigation('notes')} href={androidNotesSettingsHref} />
      {nativeNotes && serviceDetails(nativeNotes, nativeNotes.held ? system(nativeNotes.held)
        : pendingHeadline ? pendingText : undefined)}
      {pendingText && !pendingHeadline &&
        <p className="px-4 py-3 text-sm">{pendingText}</p>}
    </Group>
    const calendar = account?.integrations.calendar
    const connectedCopies = <SwitchRow label={t('connectedCalendarSync')} note={t('connectedCalendarSyncNote')}
      checked={account?.connectedCalendarsEnabled}
      disabled={account?.connectedCalendarsEnabled === undefined || (!account.connectedCalendarsEnabled &&
        (repairs?.unreadable || calendar?.mode === 'webOnly' || calendar?.availability !== 'ready'))}
      onChange={enabled => void run({ operation: 'setConnectedCalendarsEnabled', args: { enabled } })} />
    if (repairs?.unreadable) return (
      <>{reports}{notesSummary}<Group>
        <NoticeRow action={<TextButton onClick={open({ operation: 'resetSyncModes', args: {} })}>{t('resetModes')}</TextButton>}>{t('unreadable')}</NoticeRow>
        {account?.connectedCalendarsEnabled && connectedCopies}
      </Group></>
    )
    const modeLabels = { both: t('appAndAndroid'), androidOnly: t('justAndroid'), webOnly: t('justApp') }
    const tasksOnAndroid = !!account && account.integrations.tasks.mode !== 'webOnly'
    const missingTaskApp = tasksOnAndroid && repairs?.taskProvider === 'none'
    const taskApp = !tasksOnAndroid || !repairs || missingTaskApp ? null : repairs.taskProvider === 'tasksOrg' ? 'Tasks.org' : 'OpenTasks'
    const canInstallTaskApp = tasksOnAndroid && !!repairs && (repairs.installTasksOrg || repairs.installOpenTasks)
    const installTaskApps = canInstallTaskApp && <>
      {repairs.installTasksOrg && <Row label={t('installTasksOrg')} onClick={open({ operation: 'installTasksOrg', args: {} })} />}
      {repairs.installOpenTasks && <Row label={t('installOpenTasks')} onClick={open({ operation: 'installOpenTasks', args: {} })} />}
    </>
    return (
      <>
        {reports}
        {(repairs?.masterPaused || repairs?.batteryRestricted) && (
          <Group>
            {repairs.masterPaused && <NoticeRow action={<TextButton onClick={open({ operation: 'enableMasterSync', args: {} })}>{t('enableSync')}</TextButton>}>{t('syncPaused')}</NoticeRow>}
            {repairs.batteryRestricted && <NoticeRow action={<TextButton onClick={open({ operation: 'openBatterySettings', args: {} })}>{t('batterySettings')}</TextButton>}>{t('batteryRestricted')}</NoticeRow>}
          </Group>
        )}
        <Group>
          {integrationTypes.map(type => {
            const current = account?.integrations[type]
            const status = current?.status
            const onAndroid = !!current && current.mode !== 'webOnly'
            return (
              <div key={type} id={`${type}-sync`}>
                <ChoiceRow title={t('useWhere', { type: integrationLabels[type] })} label={type === 'tasks' && taskApp ? integrationLabels[type] + ' · ' + taskApp : integrationLabels[type]}
                  value={current?.mode} placeholder={placeholder}
                  // Existing dual-mode selections must always show their real saved value.
                  options={showAdvancedSync || current?.mode === 'both' ? integrationModes : setupModes}
                  labels={modeLabels} onChange={mode => void run({ operation: 'setSystemSync', args: { type, mode } })} />
                {type === 'calendar' && account?.useWebHome && <Row label={first('try')} onClick={() => setSetup('repeat')} />}
                {type === 'calendar' && connectedCopies}
                {onAndroid && status && serviceDetails(status, current.availability === 'ready' ? undefined : null)}
                {/* Native collection reads and creation are scoped to each type's own route. */}
                {current?.mode === 'androidOnly' && (
                  <Row label={system(`collections.${type}`)} href={`/${type}/`} />
                )}
                {current?.mode === 'both' && current.availability === 'ready' && (type === 'calendar'
                  ? <Row {...calendarOpen} disabled={calendarOpen.disabled || (calendarNeedsSync && syncDisabled)}
                      value={calendarNeedsSync ? system('allTypes') : undefined} />
                  : <Row label={system(`open.${type}`)} onClick={open({ operation: 'openSystemApp', args: { type } })} />
                )}
                {type === 'tasks' && missingTaskApp ? (
                  <NoticeRow action={repairs?.taskReminder && <TextButton onClick={open({ operation: 'hideTaskReminder', args: {} })}>{t('hideReminder')}</TextButton>}>
                    {repairs?.taskReminder ? t('taskAppNeeded') : t('unavailable')}
                  </NoticeRow>
                ) : current?.availability === 'waiting' ? (
                  <NoticeRow>{t('waiting')}</NoticeRow>
                ) : onAndroid && current.availability === 'permissionRequired' ? (
                  type === 'calendar' && current.mode === 'both' ? <Row {...calendarOpen} /> :
                  <NoticeRow action={<TextButton onClick={open({ operation: 'openIntegrationPermissions', args: { type } })}>{t('reviewPermission')}</TextButton>}>{t('permissionRequired')}</NoticeRow>
                ) : onAndroid && current.availability === 'unavailable' && <NoticeRow>{t('unavailable')}</NoticeRow>}
              </div>
            )
          })}
          {missingTaskApp && installTaskApps}
        </Group>
        {notesSummary}
        <Group>
          <ChoiceRow label={t('syncInterval')} value={account?.syncInterval} placeholder={placeholder} options={syncIntervals} labels={intervalLabels}
            onChange={seconds => void run({ operation: 'setSyncInterval', args: { seconds } })} />
          <SwitchRow label={t('syncWifiOnly')} checked={account?.syncWifiOnly} onChange={enabled => void run({ operation: 'setSyncWifiOnly', args: { enabled } })} />
          {account?.useWebHome && account.backgroundRefresh !== undefined && (
            <SwitchRow label={t('backgroundRefresh')} checked={account.backgroundRefresh} onChange={enabled => void run({ operation: 'setBackgroundRefresh', args: { enabled } })} />
          )}
          {account?.hasLegacyWifiNetwork && <Row label={t('removeSavedWifi')} onClick={open({ operation: 'clearLegacyWifiNetwork', args: {} })} />}
          {!calendarNeedsSync && <Row label={shared('syncNow')} disabled={syncDisabled}
            onClick={open({ operation: 'syncAll', args: {} })} />}
        </Group>
        <Group>
          <SwitchRow label={t('advancedSync')} checked={showAdvancedSync} onChange={setShowAdvancedSync} />
          {!missingTaskApp && installTaskApps}
          {(!repairs || (taskApp && !canInstallTaskApp)) &&
            <SwitchRow label={t('preferTasksOrg')} checked={device?.preferTasksOrg} onChange={enabled => void run({ operation: 'setPreferTasksOrg', args: { enabled } })} />}
        </Group>
      </>
    )
  }

  function notesRows() {
    const editor = account?.notesEditor
    return (
      <>
        <Group>
          {/* The web home moves Notes over by itself once every change is sent. */}
          {account?.useWebHome && editor === 'native' && <div role="status"><NoticeRow>{notes('sendingFirst')}</NoticeRow></div>}
          {editor === 'transition' && <div role="status"><NoticeRow>{notes('checkFailed')}</NoticeRow></div>}
          {account?.useWebHome && editor === 'native' && account.notesEnabled &&
            <Row label={notes('syncNow')} onClick={open({ operation: 'syncNativeNotesForHandoff', args: {} })} />}
        </Group>
        {/* Android refuses these while the web editor owns Notes. */}
        {editor !== 'web' && (
          <Group>
            <SwitchRow label={t('enableNativeNotes')} checked={account?.notesEnabled} onChange={enabled => void run({ operation: 'setNotesEnabled', args: { enabled } })} />
            {account?.notesEnabled && <>
              <ChoiceRow label={t('notesAutomaticNetwork')} value={account.notesAutomaticNetwork} options={notesNetworkPolicies} labels={networkLabels}
                onChange={policy => void run({ operation: 'setNotesAutomaticNetwork', args: { policy } })} />
              <ChoiceRow label={t('notesSyncNowNetwork')} value={account.notesSyncNowNetwork} options={notesNetworkPolicies} labels={networkLabels}
                onChange={policy => void run({ operation: 'setNotesSyncNowNetwork', args: { policy } })} />
            </>}
          </Group>
        )}
        {/* The note widgets still fetch their own copy of the notes. */}
        {editor === 'web' && account?.widgetsEnabled && (
          <Group label={t('widgets')}>
            <ChoiceRow label={t('notesAutomaticNetwork')} value={account.notesAutomaticNetwork} options={notesNetworkPolicies} labels={networkLabels}
              onChange={policy => void run({ operation: 'setNotesAutomaticNetwork', args: { policy } })} />
          </Group>
        )}
        {/* The device may hold unmatched changes even when this account is clear. */}
        <Group><Row label={notes('unsyncedNotes')} onClick={open({ operation: 'openUnsyncedNotes', args: {} })} /></Group>
      </>
    )
  }

  function appearanceRows() {
    const warningLabels = {
      missing: t('calendarAppMissing'),
      blocked: t('calendarNotificationsBlocked'),
      uncertain: t('calendarRemindersUncertain'),
    }
    const calendar = account?.integrations.calendar
    const warning = calendar?.availability === 'ready' && calendar.mode !== 'webOnly'
      ? account?.calendarReminderWarning : undefined
    const blocked = (['calendar', 'tasks'] as const).filter(type =>
      account?.integrations[type].mode === 'webOnly' && !reminders?.[type])
    const reminderStatus = !reminders?.enabled ? null
      : reminders.retrying ? t('remindersRetrying')
      : !reminders.permitted ? t('notificationsOff')
      : !reminders.exact ? t('remindersLate')
      : reminders.limited ? t('remindersLimited') : null
    return (
      <>
        <Group>
          <Row label={t('notifications')} value={device && !device.notificationsAllowed ? navigation('off') : undefined}
            onClick={open({ operation: 'openNotificationSettings', args: {} })} />
          <SwitchRow label={tNotifications('hapticFeedback')} note={tNotifications('hapticFeedbackDescription')}
            checked={hapticChoice ?? phoneHaptics ?? false} disabled={hapticChoice === null && phoneHaptics === null}
            onChange={enabled => { setHapticFeedback(enabled); if (enabled) haptic('tap') }} />
          <SwitchRow label={t('showChangeNotifications')} checked={device?.showChangeNotification} onChange={enabled => void run({ operation: 'setChangeNotifications', args: { enabled } })} />
        </Group>
        {account?.useWebHome && reminders === null && (
          <Group>
            <NoticeRow action={<>
              <TextButton onClick={retry}>{t('retryRead')}</TextButton>
              <TextButton onClick={open({ operation: 'setReminders', args: { enabled: false } })}>{t('disableReminders')}</TextButton>
            </>}>{t('reminders')}</NoticeRow>
          </Group>
        )}
        {account?.useWebHome && reminders && (
          <Group>
            <SwitchRow label={t('enableReminders')} checked={reminders.enabled} onChange={enabled => void run({ operation: 'setReminders', args: { enabled } })} />
            {warning && <div role="status"><NoticeRow>{warningLabels[warning]}</NoticeRow></div>}
            {reminderStatus && <div role="status"><NoticeRow>{reminderStatus}</NoticeRow></div>}
            {reminders.enabled && !reminders.retrying && blocked.map(type => (
              <Row key={type} label={t('remindersBlocked', { type: integrationLabels[type] })} onClick={open({ operation: 'removePhoneCopies', args: { type } })} />
            ))}
            {reminders.enabled && !reminders.exact && <Row label={t('exactAlarmSettings')} onClick={open({ operation: 'openExactAlarms', args: {} })} />}
          </Group>
        )}
      </>
    )
  }

  function transferRows() {
    if (!account) return null
    if (!account.useWebHome) return <p className="px-4 text-sm text-[rgb(var(--muted))]">{t('unavailable')}</p>
    if (guide && destination) return <CollectionImport client={guide} destination={destination}
      close={() => { setDestination(undefined); retry() }} />
    if (!transfers) return busy || !error ? null : <TextButton onClick={retry}>{t('retryRead')}</TextButton>
    const missing = integrationTypes.filter(type => !transfers.ready.includes(type))
    const page = (offset: number) => open({ operation: 'readTransfers', args: { offset } })
    return (
      <>
        <div className="space-y-2">
          <Group label={transfer('export')}>
            {!missing.length && <Row label={transfer('zip')} onClick={open({ operation: 'exportData', args: { type: 'zip' } })} />}
            {transfers.ready.map(type => (
              <Row key={type} label={transfer('exportType', { type: integrationLabels[type], format: type === 'contacts' ? 'VCF' : 'ICS' })}
                onClick={open({ operation: 'exportData', args: { type } })} />
            ))}
          </Group>
          {missing.length > 0 && <p className="px-4 text-xs text-[rgb(var(--muted))]">{!transfers.ready.length ? transfer('needsSync') : transfer('missing', { types: missing.map(type => integrationLabels[type]).join(', ') })}</p>}
          {missing.length > 0 && <Row label={importHelp('settings')} href="/settings/android/#system-sync" />}
          {transfers.ready.length > 0 && <p className="px-4 text-xs text-[rgb(var(--muted))]">{transfer('warning')}</p>}
        </div>
        {transfers.collections.length > 0 && <Group label={transfer('collections')}>
          {transfers.collections.map(({ uid, name, type, writable }) => (
            <div key={uid} role="group" aria-label={name || transfer('unnamed')}>
              <NoticeRow action={<>
                {writable && <TextButton onClick={() => {
                  if (window.location.hash !== '#transfers') window.history.replaceState(window.history.state, '', '#transfers')
                  setDestination({ type, uid, name, writable })
                }}>{transfer('import')}</TextButton>}
                <TextButton onClick={open({ operation: 'exportData', args: { type, uid } })}>{transfer('export')}</TextButton>
              </>}>
                <span className="block text-[rgb(var(--foreground))] [overflow-wrap:anywhere]">{name || transfer('unnamed')}</span>
                <span className="block text-xs text-[rgb(var(--muted))]">{integrationLabels[type]}</span>
              </NoticeRow>
            </div>
          ))}
        </Group>}
        {(transfers.offset > 0 || transfers.more) && (
          <div className="flex justify-between px-2 text-sm">
            {transfers.offset > 0 && <TextButton onClick={page(transfers.offset - 6)}>{transfer('previous')}</TextButton>}
            {transfers.more && <span className="ml-auto"><TextButton onClick={page(transfers.offset + 6)}>{transfer('next')}</TextButton></span>}
          </div>
        )}
      </>
    )
  }

  function helpRows() {
    return (
      <>
        <Group>
          <Row label={report('title')} onClick={showReport('problem')} />
          <Row label={report('kindFeature')} onClick={showReport('feature')} />
        </Group>
        <Group>
          <AndroidLicenses getClient={() => clientRef.current} />
          <Row label={t('version')} value={device?.appVersion} />
        </Group>
      </>
    )
  }

  function networkRows() {
    const port = Number(proxyPort)
    const validEndpoint = !!proxyHost.trim() && /^[0-9]+$/.test(proxyPort) && port > 0 && port <= 65535
    return (
      <Group>
        <SwitchRow label={t('useProxy')} checked={device?.proxyEnabled} onChange={enabled => {
          // Android has nothing to turn on until an address is saved.
          if (enabled && !device?.proxyConfigured) setProxyOpen(true)
          else void run({ operation: 'setNativeProxy', args: { enabled } })
        }} />
        <Row label={t('proxyAddress')} value={device?.proxyConfigured ? t('proxySaved') : undefined} expanded={proxyOpen} onClick={() => setProxyOpen(!proxyOpen)} />
        {proxyOpen && (
          <div className="space-y-3 px-4 py-3 text-sm">
            <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
              <label>{t('proxyHost')}<Input value={proxyHost} maxLength={253} autoCapitalize="none" onChange={event => setProxyHost(event.target.value)} /></label>
              <label>{t('proxyPort')}<Input value={proxyPort} inputMode="numeric" maxLength={5} onChange={event => setProxyPort(event.target.value)} /></label>
            </div>
            <div className="text-right">
              <TextButton disabled={!validEndpoint} onClick={open({ operation: 'setNativeProxy', args: { enabled: true, endpoint: { host: proxyHost.trim(), port } } })}>{t('setProxy')}</TextButton>
            </div>
          </div>
        )}
        {account?.clientCertificate && <Row label={t('clientCertificate')} onClick={open({ operation: 'openClientCertificate', args: {} })} />}
        <SwitchRow label={t('distrustSystemCertificates')} checked={device?.distrustSystemCertificates} onChange={enabled => void run({ operation: 'setDistrustSystemCertificates', args: { enabled } })} />
      </Group>
    )
  }

  function diagnosticsRows() {
    return (
      <>
        <Group>
          <SwitchRow label={t('logToFile')} checked={device?.logToFile} onChange={enabled => void run({ operation: 'setLogToFile', args: { enabled } })} />
          {device?.logToFile && <SendLog
            send={async () => (await clientRef.current!.request({ operation: 'sendLog', args: {} })).reference}
            fallback={t('shareLog')} onFallback={open({ operation: 'shareLog', args: {} })} />}
          <SwitchRow label={t('verboseLogging')} checked={device?.verboseLogging} onChange={enabled => void run({ operation: 'setVerboseLogging', args: { enabled } })} />
          <Row label={t('debugInfo')} onClick={showReport('debug')} />
          <Row label={t('schedulingDiagnostics')} onClick={showReport('scheduling')} />
        </Group>
        <Group>
          <Row label={t('recoverContacts')} href={collectionHref({ type: 'contacts', deleted: true })} />
          <RemovedCalendars />
          {/* Android allows this review only at its own address. */}
          <Row label={t('reviewWebAppData')} href="/settings/android/#android-home" />
          <Row label={t('resetHints')} onClick={open({ operation: 'resetHints', args: {} })} />
          {device?.canResetCertificates && <Row danger label={t('resetCertificates')} onClick={open({ operation: 'resetCertificates', args: {} })} />}
        </Group>
      </>
    )
  }

  function homeRows() {
    const review = (offset: number) => open({ operation: 'reviewWebAppData', args: { offset } })
    return (
      <>
        <Group>
          <Row label={t('reviewWebAppData')} disabled={!!account && !account.activeConsent && !account.hasEarlierWebData}
            expanded={!!webData} onClick={webData ? () => setWebData(null) : review(0)} />
        </Group>
        {webData && <Group label={webData.kept ? t('earlierCopy', { number: webData.offset }) : t('currentCopy')}>
          <NoticeRow>{webData.notes ? t('webDataNotesWarning') : t('webDataWarning')}</NoticeRow>
          {webData.kept ? <NoticeRow>{t('earlierCopyWarning')}</NoticeRow> : <Row label={t('openToSync')} href="/calendar/" />}
          <Row label={t('keepWebData')} onClick={() => setWebData(null)} />
          <Row danger label={webData.kept ? t('deleteEarlierCopy') : t('deleteCurrentCopy')}
            onClick={open({ operation: 'confirmWebDataDeletion', args: { offer: webData.offer } })} />
          {(webData.more || webData.offset > 0) && <div className="flex justify-between px-4 py-3 text-sm">
            {webData.offset > 0 && <TextButton onClick={review(webData.offset - 1)}>{transfer('previous')}</TextButton>}
            {webData.more && <span className="ml-auto"><TextButton onClick={review(webData.offset + 1)}>{transfer('next')}</TextButton></span>}
          </div>}
        </Group>}
      </>
    )
  }

  function extrasRows() {
    return (
      <>
        <Group>
          <SwitchRow label={t('birthdaysCalendar')} checked={birthdays?.enabled ?? undefined} disabled={free || birthdays?.enabled == null || birthdays.blockedBy !== null}
            describedBy={birthdays?.blockedBy ? 'birthdays-contacts-reason' : undefined} onChange={enabled => void run({ operation: 'setBirthdaysEnabled', args: { enabled } })} />
          {free && <NoticeRow><PremiumPrompt>{tExperiments('birthdaysPremium')}</PremiumPrompt></NoticeRow>}
          {birthdays?.blockedBy && (
            <div className="px-4 py-2 text-sm">
              <p id="birthdays-contacts-reason" role="status" className="text-[rgb(var(--muted))]">{tBirthdays(birthdays.blockedBy)}</p>
              <Link href="/settings/android/#contacts-sync" className="touch-target text-[rgb(var(--primary-text))] underline">{tBirthdays('openContactsSync')}</Link>
            </div>
          )}
          {!loading && birthdays?.enabled == null && !birthdays?.blockedBy && <div role="status"><NoticeRow>{t('birthdaysUnavailable')}</NoticeRow></div>}
          <SwitchRow label={t('widgets')} note={account && !account.calendarWidgetsAvailable ? t('widgetsUnavailable') : undefined}
            checked={account?.widgetsEnabled} onChange={enabled => void run({ operation: 'setWidgetsEnabled', args: { enabled } })} />
        </Group>
      </>
    )
  }

  function experimentalRows() {
    return (
      <Group>
        <SwitchRow label={t('newSync')} note={account?.newSync === 'paused' ? t('newSyncPaused') : undefined}
          checked={!!account && account.newSync !== 'off'} onChange={enabled => void run({ operation: 'setNewSync', args: { enabled } })} />
        {wake?.visible && <SwitchRow label={t('calendarWake.title')} checked={wake.on} disabled={!wake.enabled}
          note={t(`calendarWake.${wake.status}`, { server: wake.server ?? '' })}
          onChange={enabled => void run({ operation: 'setCalendarWake', args: { enabled } })} />}
      </Group>
    )
  }

  const rows = {
    account: accountRows, sync: syncRows, notes: notesRows, appearance: appearanceRows, transfers: transferRows,
    help: helpRows, network: networkRows, diagnostics: diagnosticsRows, 'android-home': homeRows,
    advanced: () => <>{networkRows()}{diagnosticsRows()}</>,
    extras: extrasRows, experimental: experimentalRows,
  }[topic]

  useEffect(() => {
    if (setup !== 'signup') return
    const refresh = () => setupRefresh.current()
    window.addEventListener('systemsyncchange', refresh)
    return () => window.removeEventListener('systemsyncchange', refresh)
  }, [setup])

  if (setup && (setup === 'signup' ? topic === 'transfers' : topic === 'sync') && account?.useWebHome && clientRef.current) {
    return <AndroidCalendarSetup client={clientRef.current} calendar={account.integrations.calendar}
      repeat={setup === 'repeat'} busy={busy} error={error}
      sync={open({ operation: 'syncAll', args: {} })}
      repair={open({ operation: 'openIntegrationPermissions', args: { type: 'calendar' } })}
      enableApp={open({ operation: 'setSystemSync', args: { type: 'calendar', mode: 'both' } })}
      close={() => {
        setSetup(undefined)
        if (setup === 'signup') router.replace('/calendar/')
      }} />
  }

  return (
    <div className="space-y-4">
      {screen && screen.owner === owner && isCurrentAccountEpoch(screen.epoch) && <AndroidReport {...screen} close={() => {
        setScreen(null)
        if (screen.failure) window.dispatchEvent(new Event('systemsyncchange'))
      }} />}
      {topic === 'transfers' && account?.useWebHome && guide && !destination && (
        <AndroidImportGuide client={guide} autoStart={false} />
      )}
      {!snapshot && !loading && (
        <div role="status" className="flex items-center justify-between gap-2 px-4 text-sm text-[rgb(var(--muted))]">
          {t('controlsUnavailable')}<TextButton onClick={retry}>{t('retryRead')}</TextButton>
        </div>
      )}
      {error && <p role="alert" className="px-4 text-sm text-[rgb(var(--danger-text))]">{error}</p>}
      {topic === 'help' && (
        <Group>
          <Row label={t('guide')} href="https://docs.silentsuite.io/user-guide/apps/android" />
          <Row label={t('faq')} href="https://docs.silentsuite.io/user-guide/faq" />
          <Row label={t('source')} href="https://github.com/silentsuite-io/silentsuite" />
        </Group>
      )}
      {topic === 'transfers' && !destination && <ConnectedCalendarsSetting />}
      <fieldset disabled={!snapshot || busy} className="min-w-0 space-y-4" aria-label={experimental ? t('experimentalControls') : t('controls')}>
        {rows()}
      </fieldset>
      {topic === 'sync' && <OfflineCopySetting />}
      {appearance && <AppearanceSetting android />}
      {topic === 'appearance' && (
        <Group>
          <ChoiceRow label={languageLabel} value={device?.appLanguage ?? undefined} placeholder={placeholder}
            disabled={busy || device?.appLanguage === undefined} options={androidAppLanguages}
            labels={{ system: t('followSystem'), en: 'English', de: 'Deutsch', it: 'Italiano', ru: 'Русский' }}
            onChange={language => void run({ operation: 'setAppLanguage', args: { language } })} />
          <ChoiceRow label={t('theme')} value={themeModes.find(mode => mode === theme)} disabled={busy} options={themeModes} labels={themeLabels} onChange={chooseTheme} />
        </Group>
      )}
    </div>
  )
}
