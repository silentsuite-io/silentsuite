'use client'

import { saveNoteChoice, usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useHiddenCalendarIds } from '@/app/lib/birthday-calendar/shown'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { loadUsage } from '@/app/lib/hosted-plan-api'
import { cacheFreeChoices, editableNotes, FREE_NOTES, ownNotes, useFreeSelection } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { COLLECTION_TYPES, collectionName } from '@/app/(app)/settings/sharing/sharing-model'

export function FreePlanSync() {
  const plan = useAuthStore(s => s.hostedPlan)
  const account = useEtebaseStore(s => s.account)
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const initialized = useEtebaseStore(s => s.isInitialized)
  const selection = useFreeSelection()
  useEffect(() => {
    if (initialized && fingerprint && plan === 'free') {
      void cacheFreeChoices(fingerprint, selection).catch(() => undefined)
    }
  }, [fingerprint, initialized, plan, selection])
  // The sync engine replaces collection objects on every item refresh. Recheck
  // the allowance only when the membership changes.
  const membership = useEtebaseStore(s => Object.values(s.collections).flatMap(rows => rows.map(c => c.uid)).sort().join(','))
  const online = useSyncStore(s => s.isOnline)
  useEffect(() => {
    if (!plan) {
      useFreeSelection.setState({ epoch: -1, usage: null, notes: null, noteRevision: undefined })
      return
    }
    if (plan !== 'free' || !online || !account) return
    void loadUsage()
    const refresh = () => { void loadUsage() }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [plan, account, online, membership])
  return null
}

/** What an account over the Free limits still has to choose, from the confirmed usage. */
function useFreeChoices() {
  const selection = useFreeSelection()
  const collections = useEtebaseStore(s => s.collections)
  const notes = useNoteStore(s => s.notes)
  const t = useTranslations('Premium')
  const sharing = useTranslations('SettingsInvitations')
  const hidden = useHiddenCalendarIds()
  const usage = selection.epoch === getAccountEpoch() ? selection.usage : null
  const groups = COLLECTION_TYPES.map(type => ({
    name: sharing('kind', { type }),
    ids: collections[type].map(c => c.uid as string).filter(uid => usage?.ownedCollections.includes(uid) && !hidden.includes(uid)),
  }))
  groups.push({ name: t('sharedWithYou'), ids: usage?.incomingCollections ?? [] })
  const choices = groups.filter(group => group.ids.length > 1 || (group.ids.length === 1 && !usage?.editableCollections.includes(group.ids[0]!)))
  const noteChoices = ownNotes(notes, usage).filter(note => usage?.editableCollections.includes(note.notebookId ?? ''))
  const count = groups.reduce((sum, group) => sum + group.ids.length, 0)
  return { selection, collections, notes, usage, count, choices, noteChoices }
}

/** Whether there is something to choose on Settings › Subscription; null until the usage is known. */
export function useFreeChoiceNeeded(): boolean | null {
  const { usage, choices, noteChoices } = useFreeChoices()
  return usage && (choices.length > 0 || noteChoices.length > FREE_NOTES)
}

export function FreePlanDetails({ preview = false }: { preview?: boolean }) {
  const t = useTranslations('Premium')
  const { selection, collections, notes, usage, count, choices, noteChoices } = useFreeChoices()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const selected = editableNotes(notes, selection)
  const saveNotes = async (ids: string[]) => {
    const epoch = getAccountEpoch()
    setBusy(true)
    if (!collections.preferences.length) {
      const prefs = usePreferencesSyncStore.getState()
      const created = await prefs.pushNow({ suppressErrorToast: true }).catch(() => false)
      if (!isCurrentAccountEpoch(epoch)) return
      if (created) await loadUsage()
    }
    if (!isCurrentAccountEpoch(epoch)) return
    const ok = await saveNoteChoice(ids, selection.noteRevision).catch(() => false)
    if (!isCurrentAccountEpoch(epoch)) return
    setFailed(!ok)
    setBusy(false)
  }
  const choose = async (id?: string) => {
    const epoch = getAccountEpoch()
    setBusy(true)
    const ok = await loadUsage(id)
    if (!isCurrentAccountEpoch(epoch)) return
    setFailed(!ok)
    setBusy(false)
  }
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { void loadUsage().catch(() => false).then(() => setLoaded(true)) }, [])
  const all = COLLECTION_TYPES.flatMap(type => collections[type])
  const storage = usage?.storagePercent ?? null
  return (
    <div className="space-y-3 text-sm text-[rgb(var(--foreground))]">
      {preview && <p>{t('includes')}</p>}
      {!preview && (
        <dl className="space-y-3">
          <div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-[rgb(var(--muted))]">{t('storage')}</dt>
              <dd className="font-semibold">{storage === null ? '–' : storage + '%'}</dd>
            </div>
            {storage !== null && <div role="progressbar" aria-label={t('storage')} aria-valuenow={storage}
              className="mt-2 h-2 overflow-hidden rounded-full bg-[rgb(var(--background))] ring-1 ring-[rgb(var(--border))]">
              <div className={`h-full rounded-full ${storage >= 80 ? 'bg-amber-500' : 'bg-[rgb(var(--primary-text))] text-[rgb(var(--background))]'}`} style={{ width: storage + '%' }} />
            </div>}
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-[rgb(var(--muted))]">{t('collectionCount')}</dt>
            <dd className="font-semibold">{usage ? count : '–'}</dd>
          </div>
        </dl>
      )}
      {!preview && loaded && !usage && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void choose()}>{t('checkUsage')}</Button>}
      {choices.length > 0 && <p>{t('chooseCollections')}</p>}
      {choices.map(group => (
        <label key={group.name} className="block">
          {group.name}
          <select className="mt-1 block w-full rounded border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-2"
            value={group.ids.find(id => usage?.editableCollections.includes(id)) ?? ''} disabled={busy}
            onChange={event => void choose(event.target.value)}>
            <option value="" disabled>{t('chooseCollection')}</option>
            {group.ids.map((id, i) => <option key={id} value={id}>{collectionName(all.find(c => c.uid === id), group.name + ' ' + (i + 1))}</option>)}
          </select>
        </label>
      ))}
      {failed && <p role="alert">{t('choiceFailed')}</p>}
      {noteChoices.length > FREE_NOTES && (
        <fieldset>
          <legend>{t('chooseNotes')}</legend>
          <div className="max-h-60 overflow-auto">
            {noteChoices.map(note => (
              <label key={note.id} className="flex min-h-11 items-center gap-2">
                <input type="checkbox" checked={selected.includes(note.id)}
                  disabled={busy || (!selected.includes(note.id) && selected.length >= FREE_NOTES)}
                  onChange={event => void saveNotes(event.target.checked ? [...selected, note.id] : selected.filter(id => id !== note.id))} />
                {note.title}
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  )
}
