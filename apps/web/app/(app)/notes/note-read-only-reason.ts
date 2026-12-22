import { appPageHref, isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'

/**
 * Why an open note is read-only, from what the page already knows.
 *
 * A reason is shown only when the page can tell it for sure. Anything still loading, unknown or
 * owned by another notice gives null, never a guessed reason.
 */
export type NoteReadOnlyReason = 'shared-read-only' | 'account' | 'free-notebook' | 'free-note'

export interface NoteReadOnlyInput {
  /** The note's notebook is listed for this account. False while it is not listed yet, or no longer. */
  notebookKnown: boolean
  /** Etebase access of the note's notebook: 0 read-only, 1 admin, 2 read/write. Missing or unknown gives no reason. */
  accessLevel: number | undefined
  /** The account may write at all (hosted subscription or trial, or the desktop app's session). */
  accountCanWrite: boolean
  /** The Android app is not pausing Notes writes while it re-reads its access. */
  appCanWrite: boolean
  /** A session end keeps this account's changes, so the page is signing out (#1267). */
  editingPaused: boolean
  hostedFree: boolean
  /** The Free usage of this account is loaded; before that Free limits cannot be told. */
  freeUsageLoaded: boolean
  /** Free: the notebook is owned or shared with this account and is not among the ones Free keeps editable. */
  notebookPaused: boolean
  /** Free: the notebook is shared with this account, so the 10-note limit does not apply to its notes. */
  notebookIncoming: boolean
  /** Free: this note is among the up to 10 own notes Free keeps editable. */
  noteEditableOnFree: boolean
  /** Free: the account's choice of notes is known, a saved choice or a finished read of the preferences. Before that, no note is editable on Free. */
  noteChoiceLoaded: boolean
}

export function noteReadOnlyReason(input: NoteReadOnlyInput): NoteReadOnlyReason | null {
  if (input.editingPaused || !input.notebookKnown) return null
  const level = input.accessLevel
  // A read-only share stays read-only after a subscription returns, so it wins over the account line.
  if (level === 0) return 'shared-read-only'
  if (level !== 1 && level !== 2) return null
  if (!input.accountCanWrite) return 'account'
  // While the Android app re-reads its access, writes pause for a moment and the page is not told when it ends.
  if (!input.appCanWrite) return null
  if (!input.hostedFree || !input.freeUsageLoaded) return null
  if (input.notebookPaused) return 'free-notebook'
  if (!input.notebookIncoming && !input.noteEditableOnFree && input.noteChoiceLoaded) return 'free-note'
  return null
}

/**
 * The Settings page that shows the Free note and notebook choices: Subscription on the web,
 * Account in the Android, iOS and desktop bundles, which have no Subscription page.
 */
export function freePlanSettingsHref(): string {
  return isAndroidBundle || isIOSStore || isDesktopBundle
    ? appPageHref('/settings/account')
    : '/settings/subscription'
}
