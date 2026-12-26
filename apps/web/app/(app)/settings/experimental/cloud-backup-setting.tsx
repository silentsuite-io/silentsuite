'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useFormatter, useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useHydratedNativeAccount } from '@/app/lib/calendar-session'
import {
  changeCloudBackup, CloudBackupError, connectCloudBackup, readCloudBackup, removeCloudBackup, runCloudBackup,
  type BackupSchedule, type CloudBackupConfig, type CloudBackupStatus,
} from '@/app/lib/cloud-backup/client'
import { GoogleGrantError, requestGoogleGrant, type GoogleClient, type GoogleGrant } from '@/app/lib/cloud-backup/google'
import { writeBackupMarker } from '@/app/lib/cloud-backup/notice'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { formatTimeAgo } from '@/app/lib/format-time-ago'
import { isIOSStore } from '@/app/lib/ios-store'
import { fetchMfaStatus, type MfaMethod, type MfaStatus } from '@/app/lib/mfa'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type Account = NonNullable<ReturnType<typeof useHydratedNativeAccount>>

const DOCS_URL = 'https://docs.silentsuite.io/user-guide/automatic-backups'
const INTERVALS = [[1, 'daily'], [7, 'weekly'], [30, 'monthly']] as const
const COPIES = [7, 14, 30, 60]
const DEFAULTS: BackupSchedule = { intervalDays: 1, keep: 7 }
const POLL_MS = 5000
/** The worker ends a check after two minutes. Far beyond that, it is not running. */
const CHECK_LIMIT_MS = 10 * 60_000
const ERRORS = [
  'unauthorized', 'not_found', 'forbidden', 'redirect', 'invalid', 'tls', 'private_address', 'full', 'too_large',
  'plan', 'expired', 'damaged', 'unreachable', 'timeout', 'internal',
] as const

const button = 'inline-flex items-center rounded-md px-3 py-1.5 text-sm max-md:min-h-[44px] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]'
const primary = button + ' bg-[rgb(var(--primary-strong))] font-medium text-white'
const secondary = button + ' border border-[rgb(var(--border))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
const label = 'block text-xs text-[rgb(var(--muted))]'
const field = 'mt-1 block w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))]'
const link = 'text-sm text-[rgb(var(--primary-text))] underline underline-offset-4'

/** The text for a code the backup server or its worker reports. */
function useErrorText() {
  const t = useTranslations('CloudBackup')
  return (code: string | null) => {
    const known = ERRORS.find((item) => item === code)
    return t(known ? `errors.${known}` : 'failed')
  }
}

/** Why connecting or changing failed. `invalid` names the text for a refused destination: what to check differs. */
function useFailureText(invalid: 'errors.invalid' | 'invalidLogin' | 'failed' = 'errors.invalid') {
  const t = useTranslations('CloudBackup')
  const mfaText = useMfaErrorText()
  return (failure: unknown) => {
    if (failure instanceof GoogleGrantError) return t(failure.reason)
    if (!(failure instanceof CloudBackupError)) return t('failed')
    if (failure.mfa) return mfaText(failure.mfa) ?? t('failed')
    if (failure.status === 429) return t('tooMany')
    if (failure.code === 'plan') return t('premium')
    return t(failure.code === 'invalid' ? invalid : 'failed')
  }
}

/** Google's client, where its window can come back to this page: not in the app bundles or on another address. */
function usableGoogle({ kinds, google }: CloudBackupStatus): GoogleClient | null {
  if (isAndroidBundle || isDesktopBundle || !kinds.includes('gdrive')) return null
  return google?.redirectUri.startsWith(window.location.origin + '/') ? google : null
}

/** Backups our server makes. On exactly while a connection exists there, so every device shows the same. */
export function CloudBackupSetting() {
  const t = useTranslations('CloudBackup')
  const failureText = useFailureText()
  const account = useHydratedNativeAccount()
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const [status, setStatus] = useState<CloudBackupStatus | null>(null)
  const [form, setForm] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // A slow answer from before a change must not replace the one after it.
  const newest = useRef(0)

  const load = useCallback(async () => {
    if (!account?.authToken) return
    const request = ++newest.current
    const next = await readCloudBackup(account)
    if (request === newest.current) setStatus(next)
  }, [account])

  useEffect(() => { void load().catch(() => undefined) }, [load])

  const config = status?.config
  const pending = !!config && (config.state === 'checking' || (!!config.nextRunAt && Date.parse(config.nextRunAt) <= Date.now()))
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => { void load().catch(() => undefined) }, POLL_MS)
    return () => clearInterval(timer)
  }, [pending, load])

  // The server has no backups to offer, or could not be asked.
  if (!account || !status) return null
  // Signing needs Web Crypto, which browsers leave out on a self-hosted plain http page.
  const secure = !!globalThis.crypto?.subtle

  const act = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
      await load()
    } catch (failure) {
      setError(failureText(failure))
      setStatus(status)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-cloud-backup" className="font-medium text-[rgb(var(--foreground))]">{t('title')}</label>
        {(config || status.allowed) && (
          <input
            id="enable-cloud-backup"
            type="checkbox"
            role="switch"
            checked={!!config || form}
            disabled={busy}
            onChange={() => { if (config) setStopping(true); else setForm(!form) }}
            className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
          />
        )}
      </div>
      {!status.allowed && <PremiumPrompt>{t('premium')}</PremiumPrompt>}
      {form && !secure && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{t('needsHttps')}</p>}
      {form && secure && status.allowed ? (
        <ConnectForm
          account={account}
          schedule={config ?? DEFAULTS}
          google={usableGoogle(status)}
          kind={config?.kind}
          onCancel={config ? () => setForm(false) : undefined}
          onConnected={async () => {
            if (fingerprint) writeBackupMarker(fingerprint, '')
            await load()
            setForm(false)
          }}
        />
      ) : config && (
        <Connected
          config={config}
          pending={pending}
          busy={busy}
          allowed={status.allowed}
          onSchedule={(schedule) => {
            setStatus({ ...status, config: { ...config, ...schedule } })
            void act(() => changeCloudBackup(account, schedule))
          }}
          onRun={() => void act(() => runCloudBackup(account))}
          onReconnect={() => { setError(''); setForm(true) }}
        />
      )}
      {/* Also while backups are off: the files outlive the connection. The app bundles do not carry the tool. */}
      {!form && !isAndroidBundle && !isDesktopBundle && (
        <a href="/silentsuite-restore.html" download className={link + ' inline-block'}>{t('restoreTool')}</a>
      )}
      {error && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{error}</p>}
      {stopping && createPortal(
        <ConfirmDialog
          title={t('stopTitle')}
          message={t('stopMessage')}
          confirmLabel={t('stop')}
          onCancel={() => setStopping(false)}
          onConfirm={() => {
            setStopping(false)
            setForm(false)
            void act(async () => {
              await removeCloudBackup(account)
              if (fingerprint) writeBackupMarker(fingerprint, null)
            })
          }}
        />,
        document.body,
      )}
    </div>
  )
}

function Connected({ config, pending, busy, allowed, onSchedule, onRun, onReconnect }: {
  config: CloudBackupConfig
  pending: boolean
  busy: boolean
  allowed: boolean
  onSchedule: (schedule: BackupSchedule) => void
  onRun: () => void
  onReconnect: () => void
}) {
  const t = useTranslations('CloudBackup')
  const ago = useTranslations('SharedSync')
  const format = useFormatter()
  const errorText = useErrorText()
  const { state, error, lastSuccessAt, lastSize, nextRunAt } = config
  const failed = state === 'error' && !pending
  const drive = config.kind === 'gdrive'
  const canReconnect = failed && error !== 'damaged' && error !== 'plan'
  const stuck = state === 'checking' && !!nextRunAt && Date.now() - Date.parse(nextRunAt) > CHECK_LIMIT_MS
  const when = lastSuccessAt && formatTimeAgo(new Date(lastSuccessAt), ago)
  const large = (lastSize ?? 0) >= 1e6
  const size = lastSize && format.number(lastSize / (large ? 1e6 : 1e3), {
    style: 'unit', unit: large ? 'megabyte' : 'kilobyte', maximumFractionDigits: large ? 1 : 0,
  })

  return (
    <>
      <div className="space-y-1 text-sm text-[rgb(var(--muted))]">
        <p className="break-words text-[rgb(var(--foreground))]"><bdi>{drive ? 'Google Drive' : config.host}</bdi></p>
        {stuck
          ? <p role="alert" className="text-[rgb(var(--danger-text))]">{t('checkStuck')}</p>
          : pending && <p role="status">{t(state === 'checking' ? 'checking' : 'running')}</p>}
        {/* Without the plan, the line above already says why backups stopped. */}
        {failed && allowed && <p role="alert" className="text-[rgb(var(--danger-text))]">{errorText(error)}</p>}
        {when && size && <p>{t(state === 'active' ? 'last' : 'lastComplete', { when, size })}</p>}
      </div>
      {allowed && (
        <>
          <ScheduleFields schedule={config} disabled={busy} canDelete={config.canDelete} onChange={onSchedule} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {canReconnect && (drive && (isAndroidBundle || isDesktopBundle)
              ? <p className="text-sm text-[rgb(var(--muted))]">{t('googleReconnect')}</p>
              : <button type="button" className={primary} disabled={busy} onClick={onReconnect}>{t('reconnect')}</button>
            )}
            <button type="button" className={secondary} disabled={busy || pending} onClick={onRun}>{t('run')}</button>
          </div>
        </>
      )}
    </>
  )
}

function ScheduleFields({ schedule: { intervalDays, keep }, disabled, canDelete = true, onChange }: {
  schedule: BackupSchedule
  disabled?: boolean
  canDelete?: boolean
  onChange: (schedule: BackupSchedule) => void
}) {
  const t = useTranslations('CloudBackup')
  const copies = COPIES.includes(keep) ? COPIES : [...COPIES, keep].sort((a, b) => a - b)
  return (
    <div className="grid grid-cols-2 gap-3">
      <label className={label}>{t('interval')}
        <select className={field} value={intervalDays} disabled={disabled}
          onChange={(e) => onChange({ intervalDays: Number(e.target.value), keep })}>
          {INTERVALS.map(([days, name]) => <option key={days} value={days}>{t(name)}</option>)}
        </select>
      </label>
      {canDelete ? (
        <label className={label}>{t('keep')}
          <select className={field} value={keep} disabled={disabled}
            onChange={(e) => onChange({ intervalDays, keep: Number(e.target.value) })}>
            {copies.map((count) => <option key={count} value={count}>{intervalDays === 1 && count === 7 ? t('weekRetention') : t('copies', { count })}</option>)}
          </select>
        </label>
      ) : <p className="self-end text-xs text-[rgb(var(--muted))]">{t('cannotDelete')}</p>}
    </div>
  )
}

/** A Nextcloud folder link, which has a password but no user name. The server tells them apart the same way. */
function isFolderLink(address: string) {
  try {
    const parts = new URL(address).pathname.split('/').filter(Boolean).map(decodeURIComponent)
    return !parts.includes('remote.php') && !parts.includes('public.php') &&
      parts.at(-2) === 's' && /^[A-Za-z0-9-]+$/.test(parts.at(-1) ?? '')
  } catch {
    return false // The address may still be incomplete.
  }
}

function ConnectForm({ account, schedule: initial, google, kind, onConnected, onCancel }: {
  account: Account
  schedule: BackupSchedule
  /** Null where Google Drive is not offered. */
  google: GoogleClient | null
  /** What is connected now, if anything. */
  kind?: string
  onConnected: () => Promise<void>
  /** Back to the connection there is. Without one, the switch closes the form. */
  onCancel?: () => void
}) {
  const t = useTranslations('CloudBackup')
  const mfaText = useMfaErrorText()
  const [cloud, setCloud] = useState(google && kind === 'gdrive' ? 'gdrive' : 'nextcloud')
  const nextcloud = cloud === 'nextcloud'
  const drive = cloud === 'gdrive' ? google : null
  /** Google's answer, kept in memory only until it is sent. */
  const [grant, setGrant] = useState<GoogleGrant | null>(null)
  const googleWindow = useRef<AbortController | null>(null)
  const [address, setAddress] = useState('')
  const [schedule, setSchedule] = useState<BackupSchedule>({ intervalDays: initial.intervalDays, keep: initial.keep })
  const [mfa, setMfa] = useState<Pick<MfaStatus, 'enabled' | 'recoveryCodesRemaining'> | null>(null)
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const folderLink = isFolderLink(address)
  const failureText = useFailureText(drive ? 'failed' : folderLink ? 'errors.invalid' : 'invalidLogin')

  useEffect(() => {
    let current = true
    void fetchMfaStatus(account).then((status) => { if (current && status) setMfa(status) })
    return () => { current = false }
  }, [account])

  // Closing the form or leaving the page closes Google's window too.
  useEffect(() => () => googleWindow.current?.abort(), [])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    // User name and password stay in their inputs until sent; they are never kept in state or storage.
    const login = new FormData(event.currentTarget)
    // Google's page comes first, or the 2FA code would run out on the way.
    const factor = mfa?.enabled && (!drive || grant) ? mfaFactor(method, code) : undefined
    if (factor === null) { setError(mfaText({ kind: 'required' }) ?? ''); return }
    setBusy(true)
    setError('')
    try {
      let answer = grant
      if (drive && !answer) {
        googleWindow.current = new AbortController()
        answer = await requestGoogleGrant(drive, googleWindow.current.signal)
        setGrant(answer)
        if (mfa?.enabled) return
      }
      await connectCloudBackup(account, drive && answer ? { kind: 'gdrive', ...answer } : {
        kind: 'webdav',
        url: address.trim(),
        username: folderLink ? '' : String(login.get('username')),
        password: String(login.get('password')),
        nextcloud,
      }, schedule, factor)
      await onConnected()
    } catch (failure) {
      setCode('')
      // Only a refused 2FA code can be corrected with the same answer from Google.
      if (!(failure instanceof CloudBackupError && failure.mfa)) setGrant(null)
      // The status could not be read, or 2FA was turned on since: ask for the code now.
      if (failure instanceof CloudBackupError && failure.mfa && !mfa?.enabled) setMfa({ enabled: true, recoveryCodesRemaining: 1 })
      setError(failureText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="space-y-3" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <label className={label}>{t('cloud')}
          <select className={field} value={cloud} onChange={(e) => { setCloud(e.target.value); setGrant(null) }}>
            <option value="nextcloud">Nextcloud</option>
            {google && <option value="gdrive">Google Drive</option>}
            <option value="webdav">{t('otherCloud')}</option>
          </select>
        </label>
        {!drive && (
          <>
            <label className={label}>{t(nextcloud ? 'address' : 'folderAddress')}
              <input className={field} type="url" required maxLength={2000} autoComplete="off"
                placeholder={nextcloud ? 'https://cloud.example.com' : 'https://dav.example.com/backups/'}
                value={address} onChange={(e) => setAddress(e.target.value)} />
            </label>
            {!folderLink && (
              <div>
                <label className={label}>{t('username')}
                  <input className={field} name="username" required maxLength={1024} autoComplete="off" autoCapitalize="none" spellCheck={false}
                    aria-describedby={nextcloud ? 'cloud-backup-username-hint' : undefined} />
                </label>
                {nextcloud && <p id="cloud-backup-username-hint" className="mt-1 text-xs text-[rgb(var(--muted))]">{t('usernameHint')}</p>}
              </div>
            )}
            <label className={label}>{t(nextcloud && !folderLink ? 'appPassword' : 'password')}
              {/* new-password: browsers must not fill in the SilentSuite password here. */}
              <input className={field} name="password" type="password" required maxLength={1024} autoComplete="new-password" />
            </label>
          </>
        )}
        <ScheduleFields schedule={schedule} onChange={setSchedule} />
        {mfa?.enabled && (!drive || grant) && (
          <MfaCodeField id="cloud-backup-mfa-code" compact method={method} value={code} onChange={setCode} onMethodChange={setMethod}
            recoveryAvailable={mfa.recoveryCodesRemaining > 0} autoFocus={!!drive} />
        )}
      </fieldset>
      <p className="text-sm text-[rgb(var(--muted))]">
        {t(drive ? 'accessGoogle' : folderLink ? 'accessFolder' : nextcloud ? 'accessAccount' : 'accessWebdav')}
        {/* The iOS app opens no web pages. */}
        {!isIOSStore && <>{' '}<a href={DOCS_URL} target="_blank" rel="noreferrer" className={link}>{t('learnMore')}</a></>}
      </p>
      {error && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={busy}>{t(busy ? 'connecting' : drive && !grant ? 'continueGoogle' : 'connect')}</button>
        {onCancel && <button type="button" className={secondary} disabled={busy} onClick={onCancel}>{t('cancel')}</button>}
      </div>
    </form>
  )
}
