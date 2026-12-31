'use client'

import { useEffect, useState, useCallback, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { AlertCircle, AlertTriangle, CheckCircle, X } from 'lucide-react'
import { useToastStore, type ToastMessage } from '@/app/stores/use-toast-store'

const TOAST_DURATION = 5000

const variantStyles: Record<ToastMessage['variant'], string> = {
  error: 'border-rose-500/30 text-rose-200',
  warning: 'border-amber-500/30 text-amber-200',
  success: 'border-success-500/30 text-success-200',
}

const variantIcons: Record<ToastMessage['variant'], typeof AlertCircle> = {
  error: AlertCircle,
  warning: AlertTriangle,
  success: CheckCircle,
}

const iconStyles: Record<ToastMessage['variant'], string> = {
  error: 'text-rose-400',
  warning: 'text-amber-400',
  success: 'text-success-300',
}

// Stores outside React raise these toasts with their English text, which tests and callers
// match on. They are translated here, where they are shown; any other message passes through.
const STORE_MESSAGE_KEYS: Record<string, string> = {
  'Failed to save task. Please try again.': 'taskSaveFailed',
  'Failed to delete task. Please try again.': 'taskDeleteFailed',
  'Connect to the internet to change Favorites.': 'favoritesOffline',
  'Failed to update favorite. Please try again.': 'favoriteUpdateFailed',
  'Failed to save contact. Please try again.': 'contactSaveFailed',
  'Failed to delete contact. Please try again.': 'contactDeleteFailed',
  'Sync failed. Check your connection.': 'syncFailedCheckConnection',
  'Sync failed. Retrying...': 'syncFailedRetrying',
  'Failed to save event. Please try again.': 'eventSaveFailed',
  'Failed to delete event. Please try again.': 'eventDeleteFailed',
  'Not saved: this event changed on another device.': 'eventSaveChanged',
  'Not saved: this task changed on another device.': 'taskSaveChanged',
  'Not deleted: this event changed on another device.': 'eventDeleteChanged',
  'Not deleted: this task changed on another device.': 'taskDeleteChanged',
  "This data hasn't finished loading yet. Retry sync, then try again.": 'dataNotLoaded',
  'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.': 'birthdaysCalendarManaged',
  // Notes. The first group is raised from the Notes stores with the catalog's own English. The
  // second is still raised by shared code that does not know the reason, so the English it
  // raises is shown reworded: these never end in "try again" for a failure that has a reason.
  'Note not saved. Your text is still here.': 'noteSaveFailed',
  'Note not deleted. It is still in your list.': 'noteDeleteFailed',
  'Note not moved. Move it again after the next sync.': 'noteMoveFailed',
  'Note not moved: some of its details could not be read.': 'noteMoveMetaUnreadable',
  'Note not moved: it changed. Move it again after the next sync.': 'noteMoveSourceChanged',
  'Note not moved: another app changed it into an item that is not a note.': 'noteMoveNotANote',
  'Note not moved: its latest text is not saved yet.': 'noteMoveTextNotSaved',
  'Note not deleted: its latest text is not saved yet.': 'noteDeleteTextNotSaved',
  'Note not deleted: it changed somewhere else.': 'noteDeleteChanged',
  'Notebook not created: the server did not confirm it.': 'notebookCreateFailed',
  'Failed to save note. Please try again.': 'noteSaveFailed',
  'Failed to delete note. Please try again.': 'noteDeleteFailed',
  'Failed to save note for offline sync. Please try again.': 'noteSaveOfflineFailed',
  'Failed to delete note for offline sync. Please try again.': 'noteDeleteOfflineFailed',
  'Failed to move note. Please try again.': 'noteMoveFailed',
  'Failed to create notebook. Please try again.': 'notebookCreateFailed',
}

// Collection messages name the collection or item type, and some carry counts, so they are
// matched by pattern. Each capture fills the named ICU argument; `kind` uses the collection
// type keys the catalogs select on.
const COLLECTION = '(calendar|task list|address book|notebook)'
const ITEMS = '(events|tasks|contacts|notes)'
const KINDS: Record<string, string> = {
  calendar: 'calendar', 'task list': 'tasks', 'address book': 'contacts', notebook: 'notes',
  events: 'calendar', tasks: 'tasks', contacts: 'contacts', notes: 'notes',
  event: 'calendar', task: 'tasks', contact: 'contacts', note: 'notes', preferences: 'preferences',
}
const STORE_MESSAGE_PATTERNS: [RegExp, string, string[]][] = [
  [new RegExp(`^Failed to create ${COLLECTION}\\. Please try again\\.$`), 'collectionCreateFailed', ['kind']],
  [new RegExp(`^Failed to delete ${COLLECTION}\\. Please try again\\.$`), 'collectionDeleteFailed', ['kind']],
  [new RegExp(`^Create another ${COLLECTION} before deleting this one\\.$`), 'collectionDeleteLastRefused', ['kind']],
  [new RegExp(`^Only an admin of this shared ${COLLECTION} can delete it\\.$`), 'collectionDeleteAdminOnly', ['kind']],
  [new RegExp(`^Deleted (\\d+) of (\\d+) ${ITEMS}\\. Please try again to delete the rest\\.$`), 'collectionItemsPartlyDeleted', ['deleted', 'total', 'kind']],
  [new RegExp(`^Failed to delete ${ITEMS}\\. Please try again\\.$`), 'collectionItemsDeleteFailed', ['kind']],
  [new RegExp(`^Move not confirmed: the (?:event|task|contact|note) may be in both ${COLLECTION}s\\. Check after the next sync\\.$`), 'itemMoveUnconfirmed', ['kind']],
]

// The same matching for messages worded in StoreToasts.
const MORE_MESSAGE_KEYS: Record<string, string> = {
  'Failed to save task. Sync and try again.': 'taskSyncFirst',
  'This task changed. Sync and try again.': 'taskChanged',
  'Failed to restore session. Please try signing in again.': 'sessionFailed',
  'Nothing was deleted. Changes are still waiting to upload.': 'nothingDeleted',
  'Some items could not be read. The list may be incomplete.': 'unreadable',
  'Failed to load sharing invitations. Please try again.': 'invitesFailed',
  'Failed to load sent sharing invitations. Please try again.': 'sentFailed',
  'Failed to cancel sharing invitation. Please try again.': 'cancelInviteFailed',
  'Failed to accept sharing invitation. Please try again.': 'acceptFailed',
  'Failed to reject sharing invitation. Please try again.': 'rejectFailed',
  'Could not fetch the security fingerprint for that account. Please verify the username and try again.': 'fingerprintFailed',
  'Failed to create sharing invitation. Invite again to fetch and compare a fresh fingerprint.': 'inviteFailed',
  'Failed to load collection members. Please try again.': 'membersFailed',
  'Failed to remove collection member. Please try again.': 'removeMemberFailed',
  'Failed to leave shared collection. Please try again.': 'leaveFailed',
  'Failed to update collection member access. Please try again.': 'accessFailed',
  'Failed to save preferences. Please try again.': 'savePreferences',
  'Choose this collection to edit it on Free. See your plan in Settings.': 'freeChoose',
  'Free includes one incoming share. Upgrade to Premium to accept more. See your plan in Settings.': 'freeShares',
  'Inviting others requires Premium. See your plan in Settings.': 'freeInvite',
  'Free includes up to 10 notes. Upgrade to Premium to add more. See your plan in Settings.': 'freeNotes',
  'Free includes up to 10 notes. Choose fewer notes or upgrade to Premium. See your plan in Settings.': 'freeFewer',
  'The server refused this session, and this device could not store unsaved note text. You are still signed in: copy that text before you log out.': 'noteTextNotStored',
  'The server refused this session, and this device could not keep unsynced changes for your next sign-in, so you are still signed in. Logging out deletes them.': 'changesNotKept',
}
const ITEM = '(event|task|contact|note|preferences)'
const MORE_MESSAGE_PATTERNS: [RegExp, string, string[]][] = [
  [new RegExp(`^Failed to save ${ITEM} for offline sync\\. Please try again\\.$`), 'saveOffline', ['kind']],
  [new RegExp(`^Failed to delete ${ITEM} for offline sync\\. Please try again\\.$`), 'deleteOffline', ['kind']],
  [new RegExp(`^Failed to move ${ITEM}\\. Please try again\\.$`), 'move', ['kind']],
  [new RegExp(`^Not deleted: this ${ITEM} changed on another device\\.$`), 'deleteChanged', ['kind']],
  [new RegExp(`^Failed to update ${COLLECTION}\\. Please try again\\.$`), 'update', ['kind']],
  [new RegExp(`^Free includes one ${COLLECTION}\\. Upgrade to Premium to add another\\. See your plan in Settings\\.$`), 'freeCollections', ['kind']],
  [/^Imported (\d+) of (\d+) (events|tasks|contacts|notes|preferences)\. Please try again to import the rest\.$/, 'importPartly', ['done', 'total', 'kind']],
  [/^Failed to import (events|tasks|contacts|notes|preferences)\. Please try again\.$/, 'importFailed', ['kind']],
  [new RegExp(`^No ${ITEM} was created: this ${COLLECTION} is no longer available to this account\\.$`), 'notCreated', ['kind']],
  [/^Couldn't delete "([^]*)" because it changed after you deleted it\. It's been restored\.$/, 'restored', ['title']],
]

type Translate = (key: string, values?: Record<string, string | number>) => string

function translateStoreMessage(message: string, t: Translate, more: Translate): string {
  return matchMessage(message, STORE_MESSAGE_KEYS, STORE_MESSAGE_PATTERNS, t)
    ?? matchMessage(message, MORE_MESSAGE_KEYS, MORE_MESSAGE_PATTERNS, more) ?? message
}

function matchMessage(message: string, keys: Record<string, string>, patterns: [RegExp, string, string[]][], t: Translate): string | null {
  // Own keys only: a message such as "constructor" must not hit Object.prototype.
  if (Object.hasOwn(keys, message)) return t(keys[message])
  for (const [pattern, key, names] of patterns) {
    const match = pattern.exec(message)
    if (!match) continue
    const values: Record<string, string | number> = {}
    names.forEach((name, i) => {
      const text = match[i + 1]
      values[name] = name === 'kind' ? KINDS[text] : name === 'title' ? text : Number(text)
    })
    return t(key, values)
  }
  return null
}

function ToastItem({ toast }: { toast: ToastMessage }) {
  const t = useTranslations('SharedToasts')
  const more = useTranslations('StoreToasts')
  const removeToast = useToastStore((s) => s.removeToast)
  const [fadeOut, setFadeOut] = useState(false)

  const dismiss = useCallback(() => {
    setFadeOut(true)
    setTimeout(() => removeToast(toast.id), 300)
  }, [removeToast, toast.id])

  // Toasts can arrive automatically, so they never buzz. Haptics stay with deliberate actions.
  useEffect(() => {
    if (toast.stay) return
    const fadeTimer = setTimeout(() => setFadeOut(true), TOAST_DURATION - 300)
    const removeTimer = setTimeout(() => removeToast(toast.id), TOAST_DURATION)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(removeTimer)
    }
  }, [removeToast, toast.id, toast.stay])

  const Icon = variantIcons[toast.variant]

  return (
    <div
      className={`pointer-events-auto flex items-center gap-2 rounded-lg border bg-slate-800 px-4 py-2.5 text-sm shadow-lg transition-opacity duration-300 ${variantStyles[toast.variant]} ${fadeOut ? 'opacity-0' : 'opacity-100'}`}
      role={toast.variant === 'error' ? 'alert' : 'status'}
      aria-live={toast.variant === 'error' ? 'assertive' : 'polite'}
    >
      <Icon className={`h-4 w-4 shrink-0 ${iconStyles[toast.variant]}`} />
      <span className="flex-1">{translateStoreMessage(toast.message, t, more)}</span>
      <button
        onClick={dismiss}
        // The ::before box makes the press area 24px without making the button or the toast larger.
        className="relative shrink-0 rounded p-0.5 transition-colors before:absolute before:-inset-[3px] hover:bg-white/10"
        aria-label={t('dismiss')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

// Keep page-specific messages and actions scoped to their page, even in the shared stack.
export function PageToast({ children }: { children: ReactNode }) {
  const stack = document.querySelector('[data-toast-stack]')
  return stack ? createPortal(children, stack) : children
}

/**
 * The one stack for the app's toasts, so they never cover each other: the offline toast
 * (`children`) centered on top, the store's toasts below it, bottom right (below sm, the full
 * width). The floating add button raises the stack on phones (globals.css).
 * z-[65]: over the z-60 sheets and dialogs whichever reached the body first, under the z-70
 * confirmations.
 */
export function ToastContainer({ children }: { children?: ReactNode }) {
  const toasts = useToastStore((s) => s.toasts)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted) return null

  return createPortal(
    // The stack itself takes no clicks: only its toasts do.
    <div
      data-toast-stack
      className="pointer-events-none fixed inset-x-4 bottom-[calc(1rem+var(--android-bottom,env(safe-area-inset-bottom)))] z-[65] flex flex-col gap-2"
    >
      {children}
      {toasts.length > 0 && (
        <div className="flex flex-col gap-2 self-end max-sm:self-stretch">
          {toasts.map((toast) => (
            <ToastItem key={toast.id} toast={toast} />
          ))}
        </div>
      )}
    </div>,
    document.body,
  )
}
