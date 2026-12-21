'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { changeSecurityKey, fetchSecurityKeys, type MfaMethod, type MfaStatus, type SecurityKey, type SecurityKeyStatus } from '@/app/lib/mfa'
import { createSecurityKey, SECURITY_KEYS, securityKeysEnabled, supportsSecurityKeys } from '@/app/lib/webauthn'
import { getAccountEpoch, isCurrentAccountEpoch, LOGOUT_GENERATION_KEY, readLogoutGeneration } from '@/app/lib/account-epoch'

type Account = { serverUrl: string; authToken: string | null }

function useKeys(experiment = false) {
  const account = useEtebaseStore(s => s.account) as unknown as Account | null
  const [result, setResult] = useState<{ account: Account; status: SecurityKeyStatus } | null>(null)
  const [revision, setRevision] = useState(0)
  const [notice, setNotice] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    setEnabled(securityKeysEnabled())
    function changed(event: StorageEvent) {
      if (!event.key || event.key === SECURITY_KEYS || event.key === LOGOUT_GENERATION_KEY) {
        setResult(null)
        setEnabled(securityKeysEnabled())
        if (event.key === SECURITY_KEYS) setRevision(n => n + 1)
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])

  const visible = experiment || enabled
  useEffect(() => {
    if (!account?.authToken || !supportsSecurityKeys() || !visible) return
    const epoch = getAccountEpoch()
    const generation = readLogoutGeneration()
    const controller = new AbortController()
    void fetchSecurityKeys(account, controller.signal).catch(() => null).then(status => {
      if (controller.signal.aborted || !isCurrentAccountEpoch(epoch) || generation !== readLogoutGeneration()) return
      setResult(status ? { account, status } : null)
      setFailed(!status && revision > 0)
    })
    return () => controller.abort()
  }, [account, visible, revision])

  function refresh(message?: string) {
    setNotice(message)
    setResult(null)
    setFailed(false)
    setRevision(n => n + 1)
  }

  return { account, enabled, setEnabled, status: result?.account === account ? result.status : null, refresh, failed, notice }
}

export function SecurityKeysExperiment() {
  const t = useTranslations('SecurityKeys')
  const { status, enabled, setEnabled } = useKeys(true)
  const [error, setError] = useState(false)
  if (!status) return null
  function toggle() {
    try {
      localStorage.setItem(SECURITY_KEYS, enabled ? 'off' : 'on')
      setError(false)
    } catch { setError(true) }
    setEnabled(securityKeysEnabled())
  }
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium">
        {t('title')}
        <input type="checkbox" role="switch" checked={enabled} onChange={toggle} aria-describedby="keys-experiment" className="h-5 w-5 accent-emerald-600" />
      </label>
      <p id="keys-experiment" className="text-sm text-[rgb(var(--muted))]">{t('experiment')}</p>
      {error && <p role="alert">{t('storage')}</p>}
    </div>
  )
}

export function SecurityKeysSection({ status, reload }: { status: MfaStatus; reload: () => void }) {
  const t = useTranslations('SecurityKeys')
  const common = useTranslations('TwoFactor')
  const keys = useKeys()
  if (!keys.enabled || !keys.account || (!keys.status && !keys.failed)) return null
  return (
    <section aria-label={t('title')} className="space-y-3 rounded-lg border border-[rgb(var(--border))] p-4 text-sm">
      <h2 className="font-semibold">{t('title')}</h2>
      {keys.status && keys.notice && <p role="alert">{keys.notice}</p>}
      {keys.status ? (
        <ManageKeys account={keys.account} keys={keys.status} recovery={status.recoveryCodesRemaining > 0} reload={reload} refresh={keys.refresh} />
      ) : (
        <>
          <p role="alert">{common('checkFailed')}</p>
          <Button size="sm" onClick={() => keys.refresh()}>{common('retry')}</Button>
        </>
      )}
    </section>
  )
}

interface ManageProps {
  account: Account
  keys: SecurityKeyStatus
  recovery: boolean
  reload: () => void
  refresh: (message?: string) => void
}

function ManageKeys({ account, keys, recovery, reload, refresh }: ManageProps) {
  const t = useTranslations('SecurityKeys')
  const common = useTranslations('TwoFactor')
  const locale = useLocale()
  const message = useMfaErrorText()
  const [target, setTarget] = useState<SecurityKey | 'add' | null>(null)
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [options, setOptions] = useState<PublicKeyCredentialCreationOptionsJSON>()
  const started = useRef<{ epoch: number; generation: ReturnType<typeof readLogoutGeneration>; token: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [account])
  useEffect(() => {
    if (!recovery && method === 'recovery') { setMethod('totp'); setCode('') }
  }, [method, recovery])

  const factor = mfaFactor(method, code)
  const invalidName = Array.from(name.trim()).length > 40 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name.trim())
  const valid = factor && (target !== 'add' || (name.trim() && !invalidName))

  function cancel() {
    operation.current?.abort()
    setWaiting(false)
    setTarget(null)
    setMethod('totp')
    setCode('')
    setName('')
    started.current = null
    setOptions(undefined)
    setError(null)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!target || busy || waiting || (!options && !valid)) return
    const epoch = getAccountEpoch()
    const generation = readLogoutGeneration()
    const controller = new AbortController()
    operation.current = controller
    const current = () => !controller.signal.aborted && securityKeysEnabled() && isCurrentAccountEpoch(epoch) &&
      readLogoutGeneration() === generation && !!account.authToken && useEtebaseStore.getState().account === account
    if (!current()) return
    setError(null)
    try {
      let action: Parameters<typeof changeSecurityKey>[1]
      if (options) {
        if (started.current?.epoch !== epoch || started.current.generation !== generation || started.current.token !== account.authToken) {
          cancel()
          refresh(t('uncertain'))
          return
        }
        setWaiting(true)
        const credential = await createSecurityKey(options, controller.signal).catch(() => null)
        if (!current()) return
        setWaiting(false)
        if (!credential) { setError(t('refused')); return }
        action = { kind: 'finish', name: name.trim(), credential }
      } else {
        if (!factor) return
        action = target === 'add' ? { kind: 'begin', factor } : { kind: 'remove', keyId: target.keyId, factor }
      }
      setBusy(true)
      const result = await changeSecurityKey(account, action, current)
      if (!current()) return
      setCode('')
      if (!result.ok) {
        setError(message(result.error))
        if (action.kind === 'finish' || ['failed', 'unavailable'].includes(result.error.kind)) {
          refresh(result.error.kind === 'locked' ? message(result.error) ?? undefined : t('uncertain'))
        }
        if (method === 'recovery') reload()
      } else if (result.options) {
        started.current = { epoch, generation, token: account.authToken }
        setOptions(result.options)
        if (method === 'recovery') reload()
      } else {
        refresh()
        reload()
      }
    } catch {
      if (current()) { reload(); refresh(t('uncertain')) }
    } finally {
      if (current()) setBusy(false)
    }
  }

  if (target) return (
    <form className="space-y-3" onSubmit={submit}>
      {options ? <p role="status" className="break-words">{t('ready', { name: name.trim() })}</p> : (
        <>
          {target === 'add' ? (
            <label className="block">{t('name')}
              <input autoFocus required value={name} onChange={e => setName(e.target.value)} disabled={busy} aria-invalid={invalidName}
                className="mt-1 w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2" />
            </label>
          ) : <p className="break-words">{t('warning', { name: target.name })}</p>}
          {target === 'add' && invalidName && <p role="alert" className="text-red-400">{t('nameHint')}</p>}
          <MfaCodeField id="security-key-code" method={method} value={code} onChange={setCode} onMethodChange={setMethod}
            autoFocus={target !== 'add'} recoveryAvailable={recovery} disabled={busy} />
        </>
      )}
      {error && <p role="alert" className="text-red-400">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" type="button" variant="secondary" disabled={busy} onClick={cancel}>{common('cancel')}</Button>
        <Button size="sm" type="submit" disabled={busy || waiting || (!options && !valid)}>
          {options ? common('touchKey') : target === 'add' ? common('continue') : common('confirm')}
        </Button>
      </div>
    </form>
  )

  return (
    <>
      <p className="text-xs text-[rgb(var(--muted))]">{t('description')}</p>
      {keys.keys.map(key => (
        <div key={key.keyId} className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <bdi className="break-all font-medium">{key.name}</bdi>
            <p className="text-xs text-[rgb(var(--muted))]">
              {t('added', { date: new Date(key.createdAt).toLocaleDateString(locale) })}
              {key.lastUsedAt && ' · ' + t('used', { date: new Date(key.lastUsedAt).toLocaleDateString(locale) })}
            </p>
            {!key.usable && <p>{t('obsolete')}</p>}
          </div>
          <Button type="button" size="sm" variant="secondary" aria-label={t('removeNamed', { name: key.name })} onClick={() => setTarget(key)}>{t('remove')}</Button>
        </div>
      ))}
      {keys.keys.length === 1 && keys.canRegister && <p>{t('backup')}</p>}
      {keys.keys.length >= 5 ? <p>{t('limit')}</p> : keys.canRegister && (
        <Button type="button" size="sm" onClick={() => setTarget('add')}>{t('add')}</Button>
      )}
    </>
  )
}
