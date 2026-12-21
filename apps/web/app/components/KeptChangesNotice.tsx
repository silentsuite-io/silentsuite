'use client'

import { useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { deleteKeptChangesNow, refreshKeptChanges, useKeptChangesStore, type DeviceKeptChanges, type NotKept } from '@/app/lib/kept-changes'

// With NVDA and Chrome, a notice added two frames after a reload was cut off 0.1 to 0.2 seconds later,
// when the focused email field was announced. This wait is meant to put it after that.
const ANNOUNCE_DELAY_MS = 1000

/**
 * Sign-in page notice for changes kept when a session ended without Log out
 * (#1267): how many, until when, how to send them, and Delete now, which asks
 * once; and what that session end could not keep. Only counts and times are
 * read; no kept change is opened here.
 */
export function KeptChangesNotice() {
  const summary = useKeptChangesStore((s) => s.summary)
  const notKept = useKeptChangesStore((s) => s.notKept)
  // What the last Delete did, with a count so each one is announced and takes the focus.
  const [deleted, setDeleted] = useState<{ some: boolean; n: number } | null>(null)
  // Announcements start empty: a screen reader reads what is added to a live region already on the
  // page, so the notice goes in later, even when its counts are already known. The wait starts at the
  // first frame, so a tab that loads hidden keeps it until it is shown.
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let wait: ReturnType<typeof setTimeout> | undefined
    const frame = requestAnimationFrame(() => {
      wait = setTimeout(() => setReady(true), ANNOUNCE_DELAY_MS)
    })
    void refreshKeptChanges()
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(wait)
    }
  }, [])
  return (
    <>
      {notKept && <NotKeptAlert what={notKept} />}
      {deleted && <KeptChangesDeleted key={deleted.n} some={deleted.some} />}
      {/* Until the wait is over, an unseen copy keeps the notice's place, so the email field below does
          not move when the notice goes in. A copy, not the notice itself made visible later: what a
          screen reader reads is the notice added to the live region, and not every one reads a notice
          there that only turns visible. A notice known only after the wait has no place kept. */}
      {!ready && summary && (
        <div aria-hidden="true" inert data-testid="kept-changes-place" className="invisible">
          <KeptChangesNoticeBody summary={summary} onDeleted={() => {}} />
        </div>
      )}
      {/* Always rendered. The classes keep the form's space-y gap off it while it is empty. */}
      <div aria-live="polite" data-testid="kept-changes-live" className="empty:!mt-0 [&:first-child:empty+*]:mt-0">
        {ready && summary && <KeptChangesNoticeBody summary={summary} onDeleted={(count) => setDeleted((last) => ({ some: count > 0, n: (last?.n ?? 0) + 1 }))} />}
      </div>
    </>
  )
}

function NotKeptAlert({ what }: { what: NotKept }) {
  const t = useTranslations('KeptChanges')
  return (
    <p role="alert" data-testid="not-kept" className="rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
      {t(what === 'changes' ? 'changesNotKept' : 'noteTextNotKept')}
    </p>
  )
}

/**
 * Takes the focus Delete had, which went with the notice. None deleted: a sign-in in another tab
 * returned them first, to be sent, or they were deleted there.
 */
function KeptChangesDeleted({ some }: { some: boolean }) {
  const t = useTranslations('KeptChanges')
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <p ref={ref} tabIndex={-1} role="status" data-testid="kept-changes-deleted" className="rounded-md border border-[rgb(var(--border))] px-4 py-3 text-sm text-[rgb(var(--foreground))]">
      {t(some ? 'deleted' : 'nothingDeleted')}
    </p>
  )
}

function KeptChangesNoticeBody({ summary, onDeleted }: { summary: DeviceKeptChanges; onDeleted: (count: number) => void }) {
  const t = useTranslations('KeptChanges')
  const format = useFormatter()
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [failed, setFailed] = useState(false)
  // Each button that goes hands the focus to the one that takes its place.
  const focusNext = useRef<'deleteNow' | 'cancel' | 'confirm' | null>(null)
  const deleteNowRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!focusNext.current) return
    const target = { deleteNow: deleteNowRef, cancel: cancelRef, confirm: confirmRef }[focusNext.current].current
    // A disabled button cannot take it: the request waits for the render that enables it.
    if (!target || target.disabled) return
    target.focus()
    focusNext.current = null
  })

  const count = summary.count
  // Note text stored after the session end, under a key this browser keeps: said apart, and deleted with the rest.
  const storedAfterEnd = summary.storedAfterEnd
  const total = count + (storedAfterEnd?.count ?? 0)
  // Sending stops at the earliest keep's own time of day, so the time is shown with the date, in this
  // browser's zone: the provider's zone is the server's.
  const formatUntil = (until: number) => format.dateTime(new Date(until), {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })

  const deleteNow = async () => {
    if (deleting) return
    setDeleting(true)
    setFailed(false)
    try {
      // Only those this notice counted: changes kept meanwhile stay, and the notice then shows them.
      const deleted = await deleteKeptChangesNow(summary.ids)
      setConfirming(false)
      onDeleted(deleted)
    } catch {
      setFailed(true)
      focusNext.current = 'confirm'
    } finally {
      setDeleting(false)
      await refreshKeptChanges()
    }
  }

  return (
    <div
      data-testid="kept-changes-notice"
      className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200"
    >
      <p className="font-medium">{t('title')}</p>
      {count > 0 && <p>{t('kept', { count, date: formatUntil(summary.keptUntil) })}</p>}
      {storedAfterEnd && <p>{t('storedAfterEnd', { count: storedAfterEnd.count, date: formatUntil(storedAfterEnd.keptUntil) })}</p>}
      <p>{t('howToSend', { count: total })}</p>
      {failed && <p role="alert" className="text-red-700 dark:text-red-400">{t('deleteFailed')}</p>}
      {confirming ? (
        <div className="space-y-2">
          <p>{t('confirmDelete', { count: total })}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button ref={confirmRef} type="button" variant="outline" disabled={deleting} onClick={() => { void deleteNow() }}>
              {t('confirm')}
            </Button>
            <Button ref={cancelRef} type="button" variant="outline" disabled={deleting} onClick={() => { focusNext.current = 'deleteNow'; setConfirming(false) }}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <Button ref={deleteNowRef} type="button" variant="outline" onClick={() => { focusNext.current = 'cancel'; setConfirming(true) }}>
          {t('deleteNow')}
        </Button>
      )}
    </div>
  )
}
