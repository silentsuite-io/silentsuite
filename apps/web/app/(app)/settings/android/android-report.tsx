'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { z } from 'zod'
import { X } from 'lucide-react'
import { AndroidSettingsError, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { DiscardDialog } from '@/app/components/confirm-dialog'
import { SwitchRow } from './rows'

export type ReportScreen = 'problem' | 'feature' | 'debug' | 'scheduling'
const draftSchema = z.object({
  includeLog: z.boolean().optional(), failure: z.string().uuid().optional(), includeSync: z.boolean().optional(), dropped: z.boolean().optional(),
  kind: z.enum(['problem', 'feature']), include: z.boolean(), summary: z.string(), description: z.string(), email: z.string(),
}).strict()
export type ReportDraft = z.infer<typeof draftSchema> & { locked: boolean }

export async function restoreReportDraft(client: AndroidSettingsClient, owner: string): Promise<ReportDraft | null> {
  let text = ''
  while (text.length <= 32768) {
    const part = await client.request({ operation: 'readReportDraft', args: { owner, offset: text.length } })
    if (!part) return null
    text += part.text
    if (!part.more) return { ...draftSchema.parse(JSON.parse(text)), locked: part.locked }
  }
  return null
}

const field = 'mt-1 w-full rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 text-base'
const button = 'min-h-12 rounded-xl px-3 font-medium text-[rgb(var(--primary-text))] disabled:opacity-50'

export function AndroidReport({ page, client, owner, draft, failure, initialSummary, close }: {
  page: ReportScreen; failure?: string; initialSummary?: string; client: AndroidSettingsClient; owner: string | null; draft?: ReportDraft; close: () => void
}) {
  const t = useTranslations('SettingsReport')
  const android = useTranslations('AndroidSettings')
  const scope = page === 'debug' || page === 'scheduling' ? page : 'report'
  const [kind, setKind] = useState<'problem' | 'feature'>(page === 'feature' ? 'feature' : 'problem')
  const [include, setInclude] = useState(draft?.include ?? page === 'problem')
  const [includeLog, setIncludeLog] = useState(draft?.includeLog ?? page === 'problem')
  const [summary, setSummary] = useState(draft?.summary ?? initialSummary ?? '')
  const [includeSync, setIncludeSync] = useState(draft?.includeSync ?? !!failure)
  const [dropped, setDropped] = useState(draft?.dropped ?? false)
  const [rejected, setRejected] = useState(false)
  const [cleared, setCleared] = useState(false)
  const guided = !!failure && kind === 'problem'
  const [description, setDescription] = useState(draft?.description ?? '')
  const [email, setEmail] = useState(draft?.email ?? '')
  const [preview, setPreview] = useState<{ id: string; text: string; history: string; log: boolean }>()
  const [reference, setReference] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState<'sent' | 'unconfirmed' | 'sending' | undefined>(draft?.locked ? 'unconfirmed' : undefined)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const finished = status === 'sent' || status === 'unconfirmed'
  const locked = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  // Mirror edits only to Android's activity state. Restoring a draft never dispatches an action.
  useEffect(() => {
    if (!owner || scope !== 'report' || status) return
    const text = JSON.stringify({ kind, include, includeLog, summary, description, email,
      ...(failure && { failure, includeSync, dropped }) })
    void client.request({ operation: 'saveReportDraft', args: { owner, text } }).catch(() => {})
  }, [client, owner, scope, kind, include, includeLog, summary, description, email, status, failure, includeSync, dropped])

  function dismiss() {
    if (owner && scope === 'report')
      void client.request({ operation: 'saveReportDraft', args: { owner, text: '' } }).catch(() => {})
    close()
  }
  const typed = scope === 'report' && !finished && !!(description || email || summary !== (initialSummary ?? ''))
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  function leave() {
    if (!typed) return dismiss()
    setConfirmDiscard(true)
    return false
  }
  useAndroidOverlayBack(true, leave, !busy)
  useAndroidOverlayBack(confirmDiscard, () => setConfirmDiscard(false))
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  const unavailable = android('controlUnavailable')
  const expired = android('reportSyncExpired')
  useEffect(() => {
    let active = true
    async function read() {
      let text = ''
      let history = ''
      let preview = ''
      while (active) {
        const part = await client.request({ operation: 'readReportPreview', args: {
          scope, preview, offset: text.length + history.length, ...(failure && { failure }),
        } })
        if (!active) return
        if (preview && part.preview !== preview) throw new AndroidSettingsError('stale')
        preview = part.preview
        if (part.history) history += part.text
        else text += part.text
        if (!part.more) {
          setPreview({ id: preview, text, history, log: part.log === true })
          return
        }
      }
    }
    void read().catch(reason => {
      if (active) setError(failure && reason instanceof AndroidSettingsError && reason.code === 'stale' ? expired : unavailable)
    })
    return () => { active = false }
  }, [client, scope, unavailable, failure, expired])

  const hasHistory = guided && !dropped && !!preview?.history
  const attached = hasHistory && includeSync

  async function act(action: 'clear' | 'copy' | 'share' | 'send' | 'email') {
    if (locked.current || !preview) return
    locked.current = true
    setBusy(true)
    setCopied(false)
    setError('')
    if (action === 'send') setStatus('sending')
    try {
      const result = action === 'clear'
        ? await client.request({ operation: 'useReport', args: { action, preview: preview.id } })
        : scope === 'report' && action !== 'share'
        ? await client.request({ operation: 'useReport', args: {
          preview: preview.id, action, kind, summary, description, email: action === 'send' ? email : '',
          include, ...(preview.log && { includeLog }), ...(failure && { includeSync: attached }),
        } })
        : await client.request({ operation: 'useDebugInfo', args: {
          preview: preview.id, action: action === 'share' ? 'share' : 'copy',
        } })
      const label = 'field' in result && result.field === 'SUMMARY' ? t('summaryLabel') : android('reportDescription')
      switch (result.status) {
        case 'cleared': setDropped(true); setCleared(true); return
        case 'expired':
          setDropped(true)
          setError(expired)
          if (action === 'send') setStatus(undefined)
          return
        case 'rejected': setRejected(true); setError(android('reportSyncRejected')); setStatus(undefined); return
        case 'noMail': setError(android('reportNoMail')); return
        case 'email': setError(t('errors.email')); break
        case 'required': setError(`${label} — ${android('reportRequired')}`); break
        case 'tooLong': setError(`${label} — ${t('errors.tooLong')}`); break
        case 'characters': setError(`${label} — ${t('errors.controlChars')}`); break
        case 'copied': setCopied(true); return
        case 'opened': return
        default:
          setReference(result.reference ?? '')
          setStatus(result.status)
          return
      }
      setStatus(undefined)
    } catch (reason) {
      if (action === 'send' && (!(reason instanceof AndroidSettingsError) || reason.uncertain)) {
        setStatus('unconfirmed')
      } else {
        if (action === 'send') setStatus(undefined)
        if (!(reason instanceof AndroidSettingsError && reason.code === 'cancelled'))
          setError(reason instanceof AndroidSettingsError && reason.code === 'invalid' ? t('errors.tooLong') : unavailable)
      }
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  const title = scope === 'debug' ? android('debugInfo') : scope === 'scheduling' ? android('schedulingDiagnostics')
    : kind === 'feature' ? t('kindFeature') : t('title')
  const text = <pre className="select-text whitespace-pre-wrap rounded-xl bg-[rgb(var(--surface))] p-3 text-xs [overflow-wrap:anywhere]">{preview?.text}</pre>
  return (
    <dialog ref={dialog} aria-label={title} onCancel={event => {
      event.preventDefault()
      if (confirmDiscard) setConfirmDiscard(false)
      else if (!busy) leave()
    }}
      className="bottom-[var(--android-bottom,0px)] m-auto max-h-[90dvh] w-[min(34rem,94vw)] rounded-3xl bg-[rgb(var(--background))] p-0 text-sm text-[rgb(var(--foreground))] shadow-xl backdrop:bg-slate-950/65">
      <div className="sticky top-0 z-10 flex items-center justify-between bg-[rgb(var(--background))] px-4 py-1">
        <h2 className="text-lg font-semibold">{title}</h2>
        <button type="button" className={button} disabled={busy} onClick={dismiss} aria-label={android('closeReport')}><X size={20} /></button>
      </div>
      <div className="space-y-3 px-4 pb-4">
        {scope === 'report' ? <>
          <fieldset disabled={busy || finished} className="min-w-0 space-y-3">
            <div className="flex rounded-xl bg-[rgb(var(--surface))] p-1" role="group" aria-label={t('kindLabel')}>
              {(['problem', 'feature'] as const).map(value => (
                <button key={value} type="button" aria-pressed={kind === value}
                  className={button + ' flex-1 aria-pressed:bg-[rgb(var(--primary))]/15'}
                  onClick={() => {
                    if (value === kind) return
                    setKind(value)
                    setInclude(value === 'problem')
                    setIncludeLog(value === 'problem')
                    if (failure) setDropped(true)
                  }}>
                  {value === 'problem' ? t('kindProblem') : t('kindFeature')}
                </button>
              ))}
            </div>
            <label className="block">{t('summaryLabel')}<input className={field} autoComplete="off" required value={summary} onChange={e => setSummary(e.target.value)} /></label>
            <label className="block">{android(guided ? 'reportSyncOptional' : 'reportDescription')}<textarea className={field} autoComplete="off" rows={4} required={!guided} value={description} onChange={e => setDescription(e.target.value)} /></label>
            <label className="block">{t('emailLabel')}<input className={field} inputMode="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} /></label>
            <p className="text-xs text-[rgb(var(--muted))]">{t('emailHint')}</p>
            {hasHistory && <>
              <SwitchRow label={android('reportSyncInclude')} checked={includeSync} onChange={setIncludeSync} />
              {attached && <pre className="select-text whitespace-pre-wrap rounded-xl bg-[rgb(var(--surface))] p-3 text-xs [overflow-wrap:anywhere]">{preview?.history}</pre>}
            </>}
            {guided && !dropped && preview && !preview.history && <p role="alert">{android('reportSyncExpired')}</p>}
            {cleared && <p role="status">{android('reportSyncCleared')}</p>}
            <SwitchRow label={t('includeDiagnostics')} checked={include} onChange={setInclude} />
            {include && preview && <>{text}<p>{t('previewHint')}</p></>}
            {preview?.log && <SwitchRow label={t('includeLog')} checked={includeLog} onChange={setIncludeLog} />}
          </fieldset>
          {hasHistory && <button type="button" disabled={busy} className={button}
            onClick={() => void act('clear')}>{android('reportSyncClear')}</button>}
          <p className="text-xs text-[rgb(var(--muted))]">{t('disclosure', { email: 'support@silentsuite.io' })}{' '}
            <a className="underline" href="https://silentsuite.io/privacy#problem-reports" rel="noreferrer">{t('privacyLink')}</a>
          </p>
        </> : <><p>{android('debugPrivacy')}</p>{text}</>}
        {!preview && !error && <progress className="w-full" />}
        {error && <p role="alert">{error}</p>}
        {copied && <p role="status">{t('copied')}</p>}
        {status && <p role="status" className="select-text">{t(status)}{reference && ` ${t('reference', { reference })}`}</p>}
        {status !== 'sent' && <fieldset disabled={!preview || busy} className="flex flex-wrap justify-end gap-1">
          {scope !== 'scheduling' && <button type="button" className={button} onClick={() => void act('copy')}>{t('copy')}</button>}
          {scope === 'report' ? <>
            <button type="button" className={button} onClick={() => void act('email')}>{t('emailInstead')}</button>
            {!finished && <button type="button" disabled={rejected && attached} className={button + ' bg-[rgb(var(--primary))]/15'} onClick={() => void act('send')}>{t('send')}</button>}
          </> : <button type="button" className={button} onClick={() => void act('share')}>{android('shareReport')}</button>}
        </fieldset>}
      </div>
      {confirmDiscard && <DiscardDialog onConfirm={dismiss} onCancel={() => setConfirmDiscard(false)} />}
    </dialog>
  )
}
