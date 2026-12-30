'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import type { AndroidSettingsClient, AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { Group, NoticeRow, Row, TextButton } from './rows'

const link = 'text-[rgb(var(--primary-text))] underline [overflow-wrap:anywhere]'

// Text stays verbatim. Only a tapped web address leaves the app, through Android's HTTPS browser policy.
function Terms({ text }: { text: string }) {
  return (
    <div className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
      {text.split(/(https?:\/\/[^\s<>"()]+[^\s<>"().,;])/g).map((part, i) => i % 2
        ? <a key={i} href={part.replace(/^http:/, 'https:')} rel="noreferrer" className={link}>{part}</a>
        : part)}
    </div>
  )
}

export function AndroidLicenses({ getClient }: { getClient: () => AndroidSettingsClient | null }) {
  const t = useTranslations('AndroidSettings')
  const closeLabel = useTranslations('Premium')('close')
  const dialog = useRef<HTMLDialogElement>(null)
  const [client, setClient] = useState<AndroidSettingsClient | null>(null)
  const [credits, setCredits] = useState<AndroidSettingsResult<'readCredits'> | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  function select(index: number | null) {
    setText('')
    setFailed(false)
    setSelected(index)
  }
  function close() {
    select(null)
    setCredits(null)
    setClient(null)
  }
  useAndroidOverlayBack(client !== null, close)
  useAndroidOverlayBack(selected !== null, () => select(null))
  useLayoutEffect(() => {
    if (!client) return
    const node = dialog.current!
    const trigger = node.previousElementSibling
    node.showModal()
    node.querySelector('button')?.focus()
    return () => {
      node.close()
      if (trigger instanceof HTMLElement) trigger.focus()
    }
  }, [client])

  useEffect(() => {
    if (!client) return
    let cancelled = false
    async function read(bridge: AndroidSettingsClient) {
      if (selected === null) {
        if (credits) return
        const catalog = await bridge.request({ operation: 'readCredits', args: {} })
        if (!cancelled) setCredits(catalog)
        return
      }
      let terms = ''
      while (!cancelled) {
        const page = await bridge.request({ operation: 'readLicense', args: { index: selected, offset: terms.length } })
        if (cancelled) return
        terms += page.text
        if (!page.more) {
          setText(terms)
          return
        }
      }
    }
    void read(client).catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [client, credits, selected, retry])

  const status = failed
    ? <NoticeRow action={<TextButton onClick={() => { setFailed(false); setRetry(n => n + 1) }}>{t('retryRead')}</TextButton>}>
        <span role="alert">{t('unavailable')}</span>
      </NoticeRow>
    : <div role="status" className="p-4 text-sm">{t('waiting')}</div>

  return (
    <>
      <Row label={t('licenses')} onClick={() => setClient(getClient())} />
      {client && (
        <dialog ref={dialog} aria-label={t('licenses')} onCancel={close}
          className="m-auto w-[min(36rem,94vw)] rounded-3xl bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] backdrop:bg-slate-950/65">
          <div className="flex max-h-[calc(90dvh-var(--android-bottom,0px))] flex-col p-4">
            <div className="flex items-center justify-between pl-2">
              <h2 className="font-semibold">{t('licenses')}</h2>
              <button type="button" aria-label={closeLabel} onClick={close} className="grid h-12 w-12 place-items-center">
                <X aria-hidden="true" size={20} />
              </button>
            </div>
            <div className="overflow-y-auto overscroll-contain">
              {!credits ? status : <>
                <p className="px-2 pb-4 text-sm text-[rgb(var(--muted))]">{credits.warranty}</p>
                <Group>
                  {credits.components.map((item, index) => (
                    <div key={item.title}>
                      <Row label={item.title} expanded={selected === index}
                        onClick={() => select(selected === index ? null : index)} />
                      {selected === index && (
                        <article aria-label={item.title} aria-busy={!text && !failed} className="space-y-3 px-4 pb-4 text-sm leading-relaxed">
                          <p>© {item.copyright}</p>
                          <a href={item.website} rel="noreferrer" className={link + ' block'}>{item.website}</a>
                          {text ? <Terms text={text} /> : status}
                        </article>
                      )}
                    </div>
                  ))}
                </Group>
              </>}
            </div>
          </div>
        </dialog>
      )}
    </>
  )
}
