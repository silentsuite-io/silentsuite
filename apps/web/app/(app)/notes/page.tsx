'use client'

import { usePaneResize } from '@/app/components/pane-resizer'
import { PrivateLinks, usePrivateLinksEnabled } from '@/app/components/PrivateLinks'

import { collectionPaused, editableNotes, FREE_NOTES, ownNotes, unlistedNoteIds, useFreeSelection } from '@/app/lib/hosted-plan'
import { androidDomainCanWrite, useAndroidUnsyncedNotes } from '@/app/lib/android-presentation'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type Ref, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { androidNotesSettingsHref, isAndroidBundle } from '@/app/lib/android-bundle'
import { FirstNotebookSetup } from './first-notebook-setup'
import { discardLinkedItem, requestLinkedItem, useLinkedItemSelection } from '@/app/hooks/use-linked-item-selection'
import { useAndroidOverlayBack, usePhoneOverlayBack } from '@/app/lib/use-android-overlay-back'
import { NOTE_TARGET_EVENT, takeNoteTarget } from '@/app/lib/android-note-target'
import { NoteContactLinkList, NoteContactPicker, useNoteContactLinkAction } from './NoteContactLinks'
import { NoteActionsMenu, type NoteAction } from './NoteActionsMenu'
import { freePlanSettingsHref, noteReadOnlyReason, type NoteReadOnlyReason } from './note-read-only-reason'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { hasWaitingNoteCustody, useEtebaseStore, type SealedEditingBase } from '@/app/stores/use-etebase-store'
import { NOTE_CONTROL, NOTE_CONTROL_HEIGHT } from './note-control'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { quietOfflineToastFor } from '@/app/lib/offline-save-notice'
import { ArrowLeft, Eye, Folder, Layers, Lock, Plus, Search, StickyNote, Trash2, Users, WifiOff, ChevronDown, TriangleAlert } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import type { DateFormat, Note, TimeFormat } from '@silentsuite/core'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  getNoteCopyInFlight,
  getNoteCopyNotebook,
  getNoteObligation,
  holdNoteDraft,
  isNoteRefusal,
  isQueuedNoteRecord,
  observeNoteCustody,
  proveNoteBase,
  readNewerNoteVersion,
  registerNoteEditor,
  noteCopyMayHaveLanded,
  noteEditorStateChanged,
  reopenHeldNoteText,
  releaseHeldNoteDraft,
  releaseNoteObligation,
  useNoteStore,
  watchQueuedNoteEdit,
  type NoteCopyFailure,
  type NoteCopyResult,
  type NoteRefusal,
  type StoredNote,
} from '@/app/stores/use-note-store'
import { canWriteNotebook, newNoteNotebook, useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useNotebookNewNoteStore } from '@/app/stores/use-notebook-new-note-store'
import { NoteNotCreatedError, type NoteNotCreatedReason } from '@/app/lib/note-not-created'
import { foldForSearch, noteMatchesFoldedQuery } from '@/app/lib/note-search-fold'
import { sortNotebooksForDisplay } from '@/app/lib/notebook-order'
import { showErrorToast, showWarningToast, useToastStore } from '@/app/stores/use-toast-store'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useTabOnlySession } from '@/app/lib/tab-only-changes'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { formatDate, formatLocaleTime } from '@/app/lib/date'
import { PullToRefresh } from '@/app/components/PullToRefresh'
import { useMatchMedia, usePhoneLayout } from '@/app/hooks/use-match-media'
import { openCollectionMenu, useCollectionMenu } from '@/app/components/collection-menu'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { NotesEmptyState } from '@/app/components/empty-state'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { ITEM_MENU_ROW, useItemMenu, type ItemAction } from '@/app/components/item-menu'
import type { RefusedInput } from './MarkdownEditor'
import { FocusReporter, NewNoteButton } from './NewNoteButton'
import { NotebookFilterLabel, NotebookFilterStatus } from './NotebookFilterLabel'
import { NotebookFilterPicker } from './NotebookFilterPicker'
import { NotebookSheetCloseContext } from '@/app/components/NotebookListPanel'
import { NoteBar, NoteRowSlot, type OnePaneBar } from './NoteBar'
import { useNoteAboveKeyboard } from './visible-area'
import { NotePreviewPending } from './NotePreviewPending'
import { loadedNotePreview, scheduleNotePreviewWarmup } from './note-preview-warmup'
import { NoteTitleField } from './NoteTitleField'
import { holdTitleFocus, laterTitleHeld, type TitleHold } from './title-focus-hold'
import { useWebKitStorageCap } from './webkit-storage'
import { notebookListedFromCopy } from '@/app/lib/display-only-notebooks'

// The editor runs in the browser only. CodeMirror reads document.documentElement at load,
// and on the server Etebase's React Native shim sets global.document = {}, so loading it
// there throws and can stop the server at start.
const MarkdownEditor = dynamic(
  () => import('./MarkdownEditor').then((mod) => mod.MarkdownEditor),
  { ssr: false },
)

// The Markdown renderer is only needed once someone opens a preview. Its code is fetched early, once per
// page load (note-preview-warmup.ts), and `loading` keeps the page on screen with the busy box in place if it
// is still on its way when Preview is pressed: without it, React hides the whole page until the code arrives.
const NoteMarkdownPreview = dynamic(
  () => import('./NoteMarkdownPreview').then((mod) => mod.NoteMarkdownPreview),
  { loading: () => <NotePreviewPending /> },
)

// Each save is a new encrypted revision on the server, so wait for a real pause.
const SAVE_DEBOUNCE_MS = 1500

// iOS Safari zooms the page in when a focused field's text is under 16px. Below
// md and on touch screens the fields, and the preview and closing view body
// beside them, use 16px; a desktop with a mouse keeps the compact sizes. The
// editor's own rule is in MarkdownEditor.tsx. Tailwind reads classes only from
// literal strings, so the body pair is spelled out where it is used.
const TOUCH_FIELD_TEXT = 'max-md:text-base [@media(pointer:coarse)]:text-base'

const PREVIEW_CLASS = [
  'h-full overflow-y-auto pb-3 text-[0.9375rem] max-md:text-[1rem] [@media(pointer:coarse)]:text-[1rem] text-[rgb(var(--foreground))]',
  '[&_h1]:mb-2 [&_h1]:text-xl [&_h1]:font-semibold',
  '[&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:border-b [&_h2]:border-[rgb(var(--border))] [&_h2]:pb-1 [&_h2]:text-lg [&_h2]:font-semibold',
  '[&_h3]:mb-1.5 [&_h3]:mt-3 [&_h3]:text-[calc(1em+0.0625rem)] [&_h3]:font-semibold',
  '[&_h4]:mb-1 [&_h4]:mt-2.5 [&_h4]:font-semibold',
  '[&_h5]:mb-1 [&_h5]:mt-2 [&_h5]:text-[0.875em] [&_h5]:font-semibold',
  '[&_h6]:mb-1 [&_h6]:mt-2 [&_h6]:text-[0.875em] [&_h6]:font-semibold [&_h6]:text-[rgb(var(--muted))]',
  '[&_p]:mb-2 [&_p]:leading-relaxed',
  '[&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5',
  '[&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_li]:mb-0.5',
  '[&_a]:text-emerald-600 [&_a]:underline dark:[&_a]:text-emerald-400',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-[rgb(var(--border))] [&_blockquote]:pl-3 [&_blockquote]:text-[rgb(var(--muted))]',
  '[&_code]:rounded [&_code]:bg-[rgb(var(--background))] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]',
  '[&_pre]:mb-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-[rgb(var(--background))] [&_pre]:p-3',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_hr]:my-3 [&_hr]:border-[rgb(var(--border))]',
].join(' ')

type Draft = { title: string; content: string }

/**
 * Autosave progress shown next to the editor. 'clean' renders nothing. 'queued': the store kept
 * the text on this device for the offline queue, and the server does not have it yet.
 */
type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'queued' | 'failed' | 'copied'

/** The message for each reason a new note was not added to the list. */
const NOT_CREATED_KEY = {
  'queue-refused': 'createQueueRefused',
  failed: 'createFailed',
  'notebook-deleted': 'createNotebookDeleted',
  queued: 'createQueued',
  'no-session': 'createNoSession',
  unavailable: 'createUnavailable',
} as const satisfies Record<NoteNotCreatedReason, string>

const SAVE_STATE_KEY = {
  pending: 'saveStatePending',
  saving: 'saveStateSaving',
  saved: 'saveStateSaved',
  failed: 'saveStateFailed',
  copied: 'saveStateCopied',
} as const

const REFUSAL_KEY = {
  changed: 'conflictChanged',
  unproved: 'conflictUnproved',
  'notebook-deleted': 'notebookUnavailable',
  'read-only': 'notebookReadOnly',
} as const satisfies Record<NoteRefusal, string>

const COPY_FAILURE_KEY = {
  'note-limit': 'copyFailedNoteLimit',
  offline: 'copyFailedOffline',
  unconfirmed: 'copyFailedUnconfirmed',
  deleted: 'copyFailedDeleted',
  changed: 'copyFailedChanged',
  'read-only': 'copyFailedReadOnly',
  'no-notebook': 'copyFailedNoNotebook',
  'notebook-deleted': 'copyFailedNotebookDeleted',
  elsewhere: 'copyFailedElsewhere',
} as const satisfies Record<NoteCopyFailure, string>

/** The read-only look at the server's newer version, bound to the revision it read (#1113 D1). */
type NewerView =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'shown'; title: string; content: string; revision: string | null }
  | { kind: 'message'; reason: 'same' | 'deleted' | 'offline' | 'unreadable' | 'unknown' }

const NEWER_MESSAGE_KEY = {
  same: 'newerVersionSame',
  deleted: 'newerVersionDeleted',
  offline: 'newerVersionOffline',
  unreadable: 'newerVersionUnreadable',
  unknown: 'newerVersionUnknown',
} as const

const BORDERED_BUTTON_CLASS = 'rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 text-sm text-[rgb(var(--foreground))] transition-colors hover:bg-[rgb(var(--background))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] disabled:cursor-not-allowed disabled:opacity-60'
const NOTICE_BUTTON_CLASS = `touch-target ${BORDERED_BUTTON_CLASS}`
// Move sits in the notebook row, so it is as tall as the select and Preview beside it.
const MOVE_BUTTON_CLASS = `${NOTE_CONTROL} ${BORDERED_BUTTON_CLASS}`

/**
 * Breakpoint at which the list and the editor sit side by side. A 320 px list
 * next to the open 240 px sidebar leaves a tablet no room for the editor, so
 * while the sidebar is open the split waits for lg and md keeps one pane.
 * Class names are spelled out so Tailwind can see them.
 */
const LAYOUT = {
  md: {
    list: 'md:pr-2',
    listWhileOpen: 'hidden md:flex',
    detailWhileClosed: 'hidden md:flex',
    backButton: 'md:hidden',
    backTop: 'max-md:top-3',
    placeholder: 'md:flex',
    // One pane with a note open: Back and the title share one bar that stays at the top, New note
    // moves into the note's row, and the heading row keeps only what a screen reader needs.
    headingRowOpen: 'max-md:sr-only',
    headingButtons: 'max-md:hidden',
    // A sticky bar stops at the padding edge of the scroll area, 12px below its top, and the note scrolls through that strip.
    // The bar reaches up into the gap above it and pads itself by as much, so it sticks flush with the top and nothing moves.
    bar: 'max-md:sticky max-md:-top-3 max-md:z-20 max-md:-mt-3 max-md:bg-[rgb(var(--background))] max-md:pt-3',
    // As tall as the controls on it (note-control.ts), so their bottoms clear the bar's underline.
    titleRow: 'max-md:min-h-[44px]',
    inset: 'max-md:pl-[3.25rem]',
    previewInset: 'max-md:pr-[6.25rem] max-md:has-[[data-actions-off]]:pr-[3.25rem]',
    previewSlot: 'md:hidden',
    pickerRow: 'max-md:flex-nowrap',
    picker: 'max-md:max-w-[8.5rem]',
    newNoteSlot: 'md:hidden',
  },
  lg: {
    list: 'lg:pr-2',
    listWhileOpen: 'hidden lg:flex',
    detailWhileClosed: 'hidden lg:flex',
    backButton: 'lg:hidden',
    backTop: 'max-md:top-3 md:max-lg:top-4',
    placeholder: 'lg:flex',
    headingRowOpen: 'max-lg:sr-only',
    headingButtons: 'max-lg:hidden',
    // From 768px the scroll area's padding is 16px, so the bar pads itself by 16px and reaches up 12px, the gap above it.
    bar: 'max-lg:sticky max-lg:z-20 max-lg:bg-[rgb(var(--background))] max-md:-top-3 max-md:-mt-3 max-md:pt-3 md:max-lg:-top-4 md:max-lg:-mt-3 md:max-lg:pt-4',
    // 44px below 768px or with a coarse pointer, 40px between, the heights of the controls on it (note-control.ts).
    titleRow: 'max-md:min-h-[44px] md:max-lg:min-h-10 [@media(pointer:coarse)]:max-lg:min-h-[44px]',
    inset: 'max-lg:pl-[3.25rem]',
    previewInset: 'max-lg:pr-[6.25rem] max-lg:has-[[data-actions-off]]:pr-[3.25rem]',
    previewSlot: 'lg:hidden',
    pickerRow: 'max-lg:flex-nowrap',
    picker: 'max-lg:max-w-[8.5rem]',
    newNoteSlot: 'lg:hidden',
  },
} as const

/** The widths below LAYOUT's breakpoints, where list and note are never side by side. */
const ONE_PANE_QUERY = { md: '(max-width: 767.98px)', lg: '(max-width: 1023.98px)' } as const

/**
 * Saves the title typed while `note` was being created, when no editor opened it: the page was left
 * meanwhile, its notebook hidden, or another note made. As a closing editor's last save, it keeps the
 * note read-only until it ends, and its text is held when it was not accepted (#1113 D1), also when a
 * sync has dropped the note from the list.
 * `note` is as it was created, so a version made since is not saved over. `accountEpoch` is that of
 * the tap: in another account nothing is sent or held.
 */
async function saveTitleWithoutEditor(note: StoredNote, title: string, accountEpoch: number): Promise<void> {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  const draft = { title, content: note.content }
  const base = { title: note.title, content: note.content, revision: note.revision }
  let refusedWith: NoteRefusal | undefined
  beginClosingNoteSave(note.id)
  const saved = await useNoteStore.getState().updateNote(note.id, draft, {
    base,
    onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
  }).catch(() => false)
  if (!saved && isCurrentAccountEpoch(accountEpoch)) {
    holdNoteDraft(note.id, { draft, base, failed: refusedWith ?? 'error', notebookId: note.notebookId })
  }
  endClosingNoteSave(note.id)
}

/**
 * Where focus goes after the page renders: the row a note was opened from (Back), the title
 * when the list that held the row is hidden (keyboard open on a narrow layout), or a
 * neighboring row once a deleted note has left the list.
 */
type FocusRequest =
  | { kind: 'row'; id: string }
  | { kind: 'title-if-hidden'; rowId: string; waiting?: boolean }
  // settled: the delete has finished; a note still shown after that was kept.
  | { kind: 'after-delete'; deletedId: string; candidates: string[]; settled?: boolean }

/** A note from a misbehaving client must not take the whole list down with it. */
function isValidDate(date: Date): boolean {
  return !Number.isNaN(date.getTime())
}

/**
 * Last-edit label for the list: the time for notes edited today, otherwise the
 * date in the user's preferred format (short month and day when following the
 * system format, with the year once it differs).
 */
function formatNoteDate(date: Date, dateFormat: DateFormat, timeFormat: TimeFormat, locale: string, now = new Date()): string {
  if (!isValidDate(date)) return ''
  if (date.toDateString() === now.toDateString()) {
    return formatLocaleTime(date, locale, { hour: 'numeric', minute: '2-digit', hour12: timeFormat !== '24h' })
  }
  const sameYear = date.getFullYear() === now.getFullYear()
  return formatDate(date, dateFormat, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }, locale)
}

// memo: the page re-renders on every selection, focus and editor change, and without it each of those
// rendered all 5,000 rows again. A row draws only from these props (and the locale, which reaches it
// through context), so the default shallow comparison is enough; the two handlers must stay stable.
const NoteRow = memo(function NoteRow({ note, notebook, selected, dateLabel, tabStop, onSelect, onFocus, actions }: {
  note: Note
  /** Named on the row while the list spans several notebooks. */
  notebook?: Notebook
  selected: boolean
  dateLabel: string
  /** The list's one Tab stop; the arrow keys move between the other rows. */
  tabStop: boolean
  /** Receives the row's note id and the click, whose `detail` is 0 when the keyboard opened the note. */
  onSelect: (noteId: string, event: ReactMouseEvent<HTMLButtonElement>) => void
  onFocus: (noteId: string) => void
  /** What the row's menu offers for the note now. */
  actions: (noteId: string) => ItemAction[]
}) {
  const t = useTranslations('Notes')
  const { rowProps, menu } = useItemMenu(note.title.trim() || t('untitled'), () => actions(note.id))
  return (
    <>
    <button
      {...rowProps}
      type="button"
      onClick={(event) => onSelect(note.id, event)}
      onFocus={() => onFocus(note.id)}
      tabIndex={tabStop ? 0 : -1}
      data-note-id={note.id}
      aria-current={selected ? 'true' : undefined}
      // translate="no": a browser's page translation would send the note text to its service.
      translate="no"
      className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors focus-visible:-outline-offset-2 ${ITEM_MENU_ROW} ${
        selected
          ? 'bg-emerald-500/10'
          : 'bg-[rgb(var(--surface))] hover:bg-emerald-500/5'
      }`}
    >
      <div className="flex items-start gap-2">
        <StickyNote className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-[rgb(var(--foreground))]">
              {note.title.trim() || t('untitled')}
            </span>
            {/* leading-4 fixes the line height, so a browser minimum font size cannot make the row
                taller than the 3.75rem size the list assumes for rows it has not shown yet. */}
            <time dateTime={isValidDate(note.updated_at) ? note.updated_at.toISOString() : undefined} className="shrink-0 text-[11px] leading-4 text-[rgb(var(--muted))]">
              {dateLabel}
            </time>
          </div>
          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-[rgb(var(--muted))]">
            {notebook && (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: notebook.color }} aria-hidden="true" />
                <span className="max-w-[45%] shrink-0 truncate">{notebook.name}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className="min-w-0 truncate">{note.content.trim() || t('emptyNote')}</span>
          </span>
        </div>
      </div>
    </button>
    {menu}
    </>
  )
})

/**
 * Crossing the breakpoint moves the notebook row to another parent, which unmounts the controls in it. React
 * detaches the old ref while the old node is still in the page: if it held focus, the new one takes it.
 * Only a detach that the same commit answers with an attach counts, so a control that went away with focus
 * (Move after the choice is undone) does not hand it to the next one.
 */
function useFocusAcrossRemount<T extends HTMLElement>(
  target: (node: T) => HTMLElement | null = (node) => node,
  buttonRef?: RefObject<T | null>,
) {
  const local = useRef<T | null>(null)
  const current = buttonRef ?? local
  const hadFocus = useRef(false)
  useLayoutEffect(() => { hadFocus.current = false })
  return useCallback((node: T | null) => {
    if (node === null) {
      // Both parts of New note collapse into the same phone button.
      const group = buttonRef && current.current?.closest('[role="group"]')
      hadFocus.current = !!(group || current.current)?.contains(document.activeElement)
      current.current = null
      return
    }
    current.current = node
    if (hadFocus.current) {
      hadFocus.current = false
      target(node)?.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

/**
 * A note whose closed editor is still saving, shown read-only as plain text
 * until that save ends, so a new editor starts from its result (#1113 D1).
 */
function ClosingNoteView({ note, status = 'closingSave', titleHost, rowHost, rowHeight }: { note: Note; status?: 'closingSave' | 'reopeningHeldText'; titleHost: HTMLElement | null; rowHost: HTMLElement | null; rowHeight: number }) {
  const t = useTranslations('Notes')
  return (
    // translate="no": a browser's page translation would send the note text to its service.
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-busy="true" translate="no">
      {/* The editor's notebook row sat above the bar on a computer. While it is gone its height stays, so the bar does not jump up and back. */}
      {rowHost && rowHeight > 0 && createPortal(
        <div aria-hidden="true" data-testid="note-row-spacer" style={{ height: rowHeight }} />,
        rowHost,
      )}
      {titleHost && createPortal(
        <p className="h-7 w-full truncate text-lg font-semibold leading-7 text-[rgb(var(--foreground))]">
          {note.title.trim() || t('untitled')}
        </p>,
        titleHost,
      )}
      <span role="status" aria-live="polite" className="text-xs text-[rgb(var(--muted))]">{t(status)}</span>
      <div className="min-h-[16rem] flex-1 overflow-y-auto whitespace-break-spaces break-words pb-3 text-[0.9375rem] leading-[1.6] max-md:text-[1rem] [@media(pointer:coarse)]:text-[1rem] text-[rgb(var(--foreground))] opacity-60">
        {/* The editor's column (36em of text, left-aligned from md up) and its 1.6 line height, so the lines stay where they are when the editor returns. break-spaces, like CodeMirror's lines: a trailing space does not hang past the edge, so a line breaks where the editor's would. */}
        <div className="md:max-w-[36em]">{note.content}</div>
      </div>
    </div>
  )
}

/**
 * Title input, a toolbar (notebook picker, save state, Preview toggle,
 * Delete) and a CodeMirror Markdown editor. Edits autosave after a short pause, on tab hide, and when
 * the editor unmounts (note switch or navigation). Mount with `key={note.id}`
 * so each note gets its own draft. Text whose save failed is held in the note
 * store, and the next editor of the note starts from it (#1113 D1).
 */
function NoteEditor({ note, canWrite, readOnlyReason, canCopy, notebookGone, notebookReadOnly, copyTargets, moveRunning, notebooks, offlineNoticeId, offlineHint, onePane, titleHost, rowHost, autoFocusTitle = false, titleHold, titleHeldFor, autoFocusPicker = false, copied = false, actionsRef, actionsFocus, onDelete, onMove, onCopied, onCopyStarted }: {
  /** With the revision its text was read at; edits save only through that base (#744). */
  note: StoredNote
  canWrite: boolean
  /** Why the note is read-only, when the page can tell for sure; null when it is editable or the reason is unknown. */
  readOnlyReason: NoteReadOnlyReason | null
  /** Save as a copy can run: the note's own notebook takes it, or it is gone or read-only and another one can. */
  canCopy: boolean
  /** The note's notebook is no longer listed in this account (deleted elsewhere, or no longer shared). */
  notebookGone: boolean
  /** The note's notebook is listed read-only for this account (its owner made it read-only). */
  notebookReadOnly: boolean
  /** Shown, writable notebooks other than the note's own: the choices for a copy once its own is gone. */
  copyTargets: Notebook[]
  /** A move of this note is running, perhaps started from an earlier editor of it (#849). */
  moveRunning: boolean
  /** Choices for the notebook picker: the note's own plus every shown, writable notebook. */
  notebooks: Notebook[]
  /** The offline banner the picker's reason is read from while offline. */
  offlineNoticeId: string
  offlineHint: string
  /** The classes and parts that make the top of the note one bar below the one-pane breakpoint. */
  onePane?: OnePaneBar
  /** Where the title is drawn: the page's bar, which stays when the editor is replaced. */
  titleHost: HTMLElement | null
  /** Where the notebook row is drawn when the list and the note share the screen; null on a phone, where it follows the bar. */
  rowHost: HTMLElement | null
  /** Focus the title on mount, for a note the user has just created. */
  autoFocusTitle?: boolean
  /** iOS: the field that held the keyboard while this note was created; what was typed there is its title. */
  titleHold?: TitleHold
  /** That note as it was created, the version the held title was typed for. */
  titleHeldFor?: StoredNote
  /** Focus the notebook picker on mount, for a note just moved here. */
  autoFocusPicker?: boolean
  /** The note was just made by Save as a copy here. */
  copied?: boolean
  /** The "..." button now on screen. */
  actionsRef: RefObject<HTMLButtonElement | null>
  /** Where the dialogs the menu opens send focus back to. */
  actionsFocus: Pick<HTMLElement, 'focus'>
  /** Puts Delete note in the "..." menu when provided; the caller owns the confirmation. */
  onDelete?: () => void
  /** Moves the note to another notebook; resolves false when nothing moved. */
  onMove: (notebookId: string) => Promise<boolean>
  /** This note's text was saved as a copy with this id. */
  onCopied: (copyId: string) => void
  /** A Save as a copy this editor started; the page follows it even after this editor closes. */
  onCopyStarted: (running: Promise<NoteCopyResult>) => void
}) {
  const t = useTranslations('Notes')
  const updateNote = useNoteStore((s) => s.updateNote)
  const copyLocale = useLocale()
  const saveNoteCopy = useNoteStore((s) => s.saveNoteCopy)
  const accountEpoch = useRef(getAccountEpoch()).current
  const titleRef = useRef<HTMLTextAreaElement>(null)
  // Enter in the title: each request asks the text to take focus (it may still be loading).
  const [bodyFocusRequest, setBodyFocusRequest] = useState(0)
  // A task ticked in the preview, waiting for the editor to apply it: the
  // editor makes the change itself, so it lands in its undo history and comes
  // back through onChange to be saved like a typed edit. The id grows with
  // every tick, so a request is never applied twice.
  const [previewEdit, setPreviewEdit] = useState<{ id: number; value: string } | null>(null)
  const previewEditId = useRef(0)
  // Text an earlier editor of this note could not save, on the base it was typed on (#1113 D1).
  const [held] = useState(() => getHeldNoteDraft(note.id))
  const [title, setTitle] = useState(held?.draft.title ?? note.title)
  const [content, setContent] = useState(held?.draft.content ?? note.content)
  const [preview, setPreview] = useState(false)
  // Once per page load, when the browser is idle after a note opens: the preview's code and a worker's code.
  useEffect(() => scheduleNotePreviewWarmup(), [])
  // Chosen when Preview is turned on and kept while it is on: the warmed-up preview renders at once, the
  // lazy one (still on its way) shows its loading placeholder first.
  const PreviewBody = useMemo(() => (preview ? loadedNotePreview() ?? NoteMarkdownPreview : NoteMarkdownPreview), [preview])
  // A paste or drop the editor refused because it brought no text; the count makes a repeat read out again.
  const [refusedInput, setRefusedInput] = useState<{ kind: RefusedInput; count: number } | null>(null)
  const [saveState, setSaveState] = useState<SaveState>(
    held ? (held.failed || held.copy ? 'failed' : 'pending') : copied ? 'copied' : 'clean',
  )
  // Opened on the record of a save this tab queued: the label says so once the queue confirms it still waits.
  const [openedOnQueued] = useState(() => !held && !copied && isQueuedNoteRecord(note))
  const [moving, setMoving] = useState(false)
  const [moveFailed, setMoveFailed] = useState(false)
  // The notebook chosen in the picker; nothing moves until Move is pressed, because the arrow
  // keys change a closed select at once in some browsers.
  const [showMove, setShowMove] = useState(autoFocusPicker)
  const [moveTarget, setMoveTarget] = useState<string | null>(null)
  const pickerRef = useRef<HTMLSelectElement | null>(null)
  // Crossing the breakpoint moves the row to another parent, which unmounts the menu that had focus. React
  // detaches the old ref while the old node is still in the page: if it held focus, the new menu takes it.
  const pickerHadFocus = useRef(false)
  const pickerNode = useCallback((node: HTMLSelectElement | null) => {
    if (node === null) {
      pickerHadFocus.current = document.activeElement === pickerRef.current
      return
    }
    pickerRef.current = node
    if (pickerHadFocus.current) {
      pickerHadFocus.current = false
      node.focus()
    }
  }, [])
  const editorHintId = useId()
  const readOnlyReasonId = useId()
  // A move pressed from Move that did not happen returns focus to the picker once it is enabled again.
  const [refocusPicker, setRefocusPicker] = useState(false)
  // The state ("saved" or "queued") whose save ended a failed state: only that one is announced.
  const failedBeforeRef = useRef(false)
  const [announceSaved, setAnnounceSaved] = useState<SaveState | null>(null)
  // Announcements start empty, so text the editor opens with is read out once it fills in.
  const [announcing, setAnnouncing] = useState(false)
  // Why the server refused this text, while it is unsaved (#1113 D1).
  const [refusal, setRefusal] = useState<NoteRefusal | null>(
    held && isNoteRefusal(held.failed) ? held.failed : null,
  )
  // The last save sent nothing: this page let go of this text (a Discard here or in another tab, or
  // newer text another tab kept for the note), and the server does not hold it. An edit saves it.
  const [letGo, setLetGo] = useState(false)
  // The text the store last found let go of, sent nothing for, with the server not holding it: saving
  // that same text again (hiding the tab, closing the editor) has nothing to do.
  const notSentRef = useRef<Draft | null>(null)
  const [copy, setCopy] = useState<'idle' | 'running' | NoteCopyFailure>(held?.copy ?? 'idle')
  // A copy started from the failed-save notice, which never offers Show newer version: no one else changed the note.
  const [copyFromFailedSave, setCopyFromFailedSave] = useState(false)
  const [newer, setNewer] = useState<NewerView>({ kind: 'closed' })
  // The note's own notebook is gone or was found deleted: it holds no newer version this account can use.
  const notebookUnusable = notebookGone || refusal === 'notebook-deleted' || copy === 'notebook-deleted'
  // This account can no longer edit the note's notebook, as the list shows or a refused save or copy found.
  const notebookRefusesText = notebookReadOnly || refusal === 'read-only' || copy === 'read-only'
  // The copy cannot go into the note's own notebook, which is gone, was found deleted or no longer
  // takes this account's writes: the user chooses another one, which may be shared with other
  // people. Nothing is preselected, and the note's own notebook is never offered.
  const needsCopyTarget = notebookUnusable || notebookRefusesText
  // An earlier copy of this text may be in another notebook, one the user picked before a
  // reload: the user picks again, that notebook or none.
  const picksCopyTarget = needsCopyTarget || copy === 'elsewhere'
  const [copyTarget, setCopyTarget] = useState('')
  const chosenCopyTarget = copyTargets.some((notebook) => notebook.id === copyTarget) ? copyTarget : ''
  // With no notebook that can take the copy, the notice says how to get one rather than
  // pointing at an empty menu.
  const unavailableKey = copyTargets.length === 0 ? 'notebookUnavailableNoTarget' : 'notebookUnavailable'
  const readOnlyKey = copyTargets.length === 0 ? 'notebookReadOnlyNoTarget' : 'notebookReadOnly'
  // Where an earlier copy of this text may already be, when the copy was refused for that.
  const notebookLists = useNotebookStore((s) => s.lists)
  const earlierCopyNotebook = copy === 'elsewhere' ? notebookLists.find((notebook) => notebook.id === getNoteCopyNotebook(note.id)) : undefined
  // Moves on when the draft is typed back to the saved text with no save running, or when a
  // save that was not accepted ends with it there, so a refreshed note is adopted then.
  const [cleanGen, setCleanGen] = useState(0)
  // A move recreates the note in the other notebook, which needs a connection. The reason is
  // offered only where the picker would otherwise work; read-only, one-notebook and moving pickers keep their own state.
  const isOnline = useSyncStore((s) => s.isOnline)
  const tabOnly = useTabOnlySession()
  const moveNeedsConnection = !isOnline && canWrite && notebooks.length >= 2 && !moving && !moveRunning && copy !== 'running'
  // Latest typed values, and the last values the store accepted. While they
  // differ the draft is unsaved and a refresh of this note must not clobber it.
  const draftRef = useRef<Draft>(held?.draft ?? { title: note.title, content: note.content })
  const savedRef = useRef<Draft>(held ? { title: held.base.title, content: held.base.content } : { title: note.title, content: note.content })
  // The editing lineage (#744): the text drafts are typed on, with the revision it
  // was read at. Only this lineage's own accepted saves advance it; adopting a
  // refreshed note starts a new lineage.
  const lineageRef = useRef<{ base: SealedEditingBase }>({
    base: held?.base ?? { title: note.title, content: note.content, revision: note.revision },
  })
  const unmountedRef = useRef(false)
  // This editor closed with a save still running; the note opens read-only until it ends.
  const closingRef = useRef(false)
  // A copy of this text is running; the store holds the text meanwhile, and nothing saves.
  const copyingRef = useRef(held?.copy === 'running')
  // The text now lives in its copy: this editor saves and holds nothing more.
  const handedOffRef = useRef(false)
  // The server refused this text: it waits for an edit, and only the read-only retry sends it unedited.
  const refusedRef = useRef(held !== undefined && isNoteRefusal(held.failed))
  // A Save as a copy of this text may already be on the server: only an edit sends it to this note.
  const [openedOnLandedCopy] = useState(() => held?.copy !== undefined && held.copy !== 'running' && noteCopyMayHaveLanded(note.id))
  const copyLandedRef = useRef(openedOnLandedCopy)
  const newerRequestRef = useRef<object | null>(null)
  // Moves on whenever the editor enters or leaves a clean period, and on adoption.
  const periodGenRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const inFlightRef = useRef(0)
  // The last draft handed to the save chain while saves run; null when it is idle.
  const queuedRef = useRef<Draft | null>(null)
  // The draft last sent once more after its save was refused for an obligation released since; it is sent so once.
  const obligationResentRef = useRef<Draft | null>(null)
  // The editor's flush, for a settle that sends its draft once more (set below, once flush exists).
  const resendRef = useRef<() => void>(() => {})

  // Text reopened from its held record has only its base's digest: it never counts as typed back.
  const isDirty = () => (
    lineageRef.current.base.digestOnly !== undefined
    || draftRef.current.title !== savedRef.current.title || draftRef.current.content !== savedRef.current.content
  )

  // A hide, a close, a note switch or the debounce timer sends no text that waits for an edit
  // (refusedRef, copyLandedRef); `resend` is the read-only retry's, for refused text alone.
  const flush = useCallback((options?: { resend?: boolean }) => {
    // A visibility flush skips refused text. Keep its scheduled discard check alive.
    if (!unmountedRef.current && refusedRef.current && !options?.resend) return
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!isCurrentAccountEpoch(accountEpoch)) return
    if (copyingRef.current || handedOffRef.current) return
    if (copyLandedRef.current || (refusedRef.current && options?.resend !== true)) return
    const draft = draftRef.current
    const matches = (other: Draft) => draft.title === other.title && draft.content === other.content
    // Text typed back to the saved version while other text is queued still needs its own save.
    // Reopened text with a digest-only base is never clean (isDirty).
    if (!isDirty() && (!queuedRef.current || matches(queuedRef.current))) return
    if (notSentRef.current === draft) return
    // Captured now, before the chain: the text, the lineage it was typed on and any obligation.
    const lineage = lineageRef.current
    const obligation = getNoteObligation(note.id)
    // Held text this save waits behind another to send is not sent once the page lets go of it or releases it.
    const heldNow = getHeldNoteDraft(note.id)?.draft
    const heldWhenCaptured = heldNow !== undefined && matches(heldNow)
    let refusedWith: NoteRefusal | undefined
    // The store sent nothing: this page let go of exactly this text (a Discard, or newer text another tab kept).
    let notSent = false
    // And it read the server, which does not hold that text; false when nothing could be read.
    let notSentChecked = false
    let retryDiscardCheck = false
    queuedRef.current = draft
    inFlightRef.current += 1
    setSaveState('saving')
    const settle = (saved: boolean, queued = false) => {
      inFlightRef.current -= 1
      if (inFlightRef.current > 0) return
      queuedRef.current = null
      // Refused as unproved only for the obligation it captured, which a take-in of the note's held
      // record has released since (adoptReopenedHeldNotes): it failed, and is sent once more without it.
      const owedReleased = !saved && refusedWith === 'unproved' && obligation !== undefined
        && getNoteObligation(note.id) !== obligation && obligationResentRef.current !== draft
      if (owedReleased) refusedWith = undefined
      if (saved) {
        refusedRef.current = false
        copyLandedRef.current = false
      } else if (draftRef.current === draft) {
        // Refused text waits for an edit; text that failed otherwise is sent again as before. Text a
        // checked not-sent result let go of waits as notSentRef says; an unchecked one changes nothing.
        if (!notSent) refusedRef.current = refusedWith !== undefined
        else if (notSentChecked) refusedRef.current = false
      }
      // While a copy runs, or once it has the text, the store's record is the copy's.
      if (isCurrentAccountEpoch(accountEpoch) && !copyingRef.current && !handedOffRef.current) {
        // The text of a failed save outlives this editor; an accepted one needs no holding.
        if (saved) {
          releaseHeldNoteDraft(note.id)
        } else if (isDirty() && !(notSent && draftRef.current === draft)) {
          // Text the store sent nothing for is still held here, as it was let go of: holding it
          // again would put it back in a record.
          // A failed copy's reason stays with the text: its unconfirmed attempt is still kept.
          const earlierCopy = getHeldNoteDraft(note.id)?.copy
          holdNoteDraft(note.id, {
            draft: draftRef.current,
            base: lineageRef.current.base,
            failed: refusedWith ?? 'error',
            copy: earlierCopy === 'running' ? undefined : earlierCopy,
            // Its record can still be written there if a delete or sync removes the row meanwhile.
            notebookId: note.notebookId,
          })
        }
      }
      if (closingRef.current) {
        closingRef.current = false
        endClosingNoteSave(note.id)
      }
      noteEditorStateChanged()
      if (unmountedRef.current) return
      // A draft typed back to the saved text while this save ran leaves nothing unsaved or refused.
      const clean = !isDirty()
      setSaveState(saved ? (clean ? (queued ? 'queued' : 'saved') : 'pending') : clean ? 'clean' : 'failed')
      if (saved) {
        setRefusal(null)
        setLetGo(false)
        setCopy((state) => (state === 'running' ? state : 'idle'))
        newerRequestRef.current = null
        setNewer({ kind: 'closed' })
      } else if (notSent && !clean) {
        // The text's own reason replaces any refusal: the notebook takes writes again. Unchecked (the
        // notebook took no writes, or the read failed), or with newer typing on screen, the editor
        // stays as it was, and the next save checks again.
        if (retryDiscardCheck && draftRef.current === draft && !timerRef.current) {
          timerRef.current = setTimeout(() => flush({ resend: true }), 5000)
        }
        if (notSentChecked && draftRef.current === draft) {
          setRefusal(null)
          setLetGo(true)
          notSentRef.current = draft
        }
      } else if (refusedWith && !clean) {
        setRefusal(refusedWith)
        setLetGo(false)
        // Refused again after an edit: the notebook takes no writes after all.
        setWaitsForEdit(false)
      }
      // After a save that was not accepted (refused or failed) the row may be newer than the
      // base; the adoption effect checks it again. Not after an accepted one: a row a sync read
      // before that save landed may be older.
      if (clean && !saved) setCleanGen((gen) => gen + 1)
      if (owedReleased && !clean && draftRef.current === draft) {
        obligationResentRef.current = draft
        resendRef.current()
      }
    }
    // Serialize saves so two flushes never race on the same Etebase item.
    saveChainRef.current = saveChainRef.current
      .then(async () => {
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        let savedRevision: string | null = null
        let queued = false
        const saved = await updateNote(note.id, draft, {
          base: lineage.base,
          obligation,
          heldWhenCaptured,
          onSaved: (etag) => { savedRevision = etag },
          onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
          onQueued: () => { queued = true },
          onNotSent: (checked, retry) => {
            retryDiscardCheck = retry === 'retry'
            notSent = true
            notSentChecked = checked
          },
        })
        if (saved && isCurrentAccountEpoch(accountEpoch)) {
          // An accepted save advances only its own lineage; a queued one has no known revision.
          lineage.base = { ...draft, revision: savedRevision }
          if (lineageRef.current === lineage) savedRef.current = draft
        }
        return saved ? (queued ? 'queued' : 'saved') : false
      })
      .then((outcome) => settle(outcome !== false, outcome === 'queued'))
      .catch(() => settle(false))
  }, [accountEpoch, note.id, updateNote])

  useEffect(() => {
    resendRef.current = () => flush()
  }, [flush])

  const schedule = useCallback((patch: Partial<Draft>) => {
    const wasDirty = isDirty()
    const before = draftRef.current
    draftRef.current = { ...draftRef.current, ...patch }
    // An edit of text the store sent nothing for is the user's own: its save goes out as usual.
    if (draftRef.current.title !== before.title || draftRef.current.content !== before.content) {
      setLetGo(false)
      notSentRef.current = null
      refusedRef.current = false
      copyLandedRef.current = false
    }
    if (wasDirty !== isDirty()) {
      periodGenRef.current += 1
      // T2: a note leaving its clean period reads its custody afresh.
      if (!wasDirty) void observeNoteCustody(note.id)
    }
    // Typing back to the saved text leaves nothing to hold or refuse; a newer
    // version the row already shows is adopted as any refresh would be.
    if (!isDirty()) {
      releaseHeldNoteDraft(note.id)
      setRefusal(null)
      setCopy((state) => (state === 'running' ? state : 'idle'))
      if (wasDirty) {
        newerRequestRef.current = null
        setNewer({ kind: 'closed' })
        // While a save runs the record may be that save's own text. An end that was not
        // accepted checks the row again; after an accepted one this draft is unsaved and saves.
        if (inFlightRef.current === 0) setCleanGen((gen) => gen + 1)
      }
    }
    setMoveFailed(false)
    if (inFlightRef.current === 0) {
      setSaveState(isDirty() ? 'pending' : 'clean')
    }
    noteEditorStateChanged()
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(flush, SAVE_DEBOUNCE_MS)
  }, [flush, note.id])

  // Releases the note's obligation only with the chain idle, a fresh live proof of
  // this lineage's base, and the same clean period and obligation throughout.
  const releaseIfProved = useCallback(async () => {
    const obligation = getNoteObligation(note.id)
    if (!obligation) return
    await saveChainRef.current
    const periodGen = periodGenRef.current
    const lineage = lineageRef.current
    if (inFlightRef.current > 0 || isDirty()) return
    if (!await proveNoteBase(note.id, lineage.base) || !isCurrentAccountEpoch(accountEpoch)) return
    if (periodGenRef.current !== periodGen || lineageRef.current !== lineage || inFlightRef.current > 0 || isDirty()) return
    releaseNoteObligation(note.id, obligation)
  }, [accountEpoch, note.id])

  // Adopt refreshed store values (sync from another device) unless a draft is unsaved or a
  // save is running. Until the save ends the store can hold that save's own record, and text
  // typed back to the saved version would look clean and take it; the end of a save that
  // was not accepted checks the row again (cleanGen).
  // A different revision is a different base even when the text is the same.
  // A layout effect: its updates render synchronously, and React runs the editor's effects at
  // the end of that commit, so the new base, the page's text and the editor's document change in
  // one browser task and no key lands on the older text in between. As a passive effect the text
  // followed a task later; a deferred copy of the note between the store and here would do the same.
  useLayoutEffect(() => {
    if (isDirty() || inFlightRef.current > 0) return
    const base = lineageRef.current.base
    if (base.title === note.title && base.content === note.content && base.revision === note.revision) return
    lineageRef.current = { base: { title: note.title, content: note.content, revision: note.revision } }
    periodGenRef.current += 1
    setTitle(note.title)
    // A tick waiting for the editor belongs to the old body, not the synced one.
    if (base.content !== note.content) setPreviewEdit(null)
    setContent(note.content)
    draftRef.current = { title: note.title, content: note.content }
    savedRef.current = draftRef.current
    setRefusal(null)
    // A server row with the queued text means the server has it; other text means this text is not what it has.
    // A blank title comes back as "Untitled" (noteFromEtebaseItem in packages/core).
    const sameTitle = note.title === base.title || (!base.title.trim() && note.title === 'Untitled')
    const serverHasQueued = note.revision !== null && sameTitle && note.content === base.content
    setSaveState((state) => (state === 'queued' ? (serverHasQueued ? 'saved' : 'clean') : state))
    void releaseIfProved()
  }, [note.title, note.content, note.revision, releaseIfProved, cleanGen])

  // The newer-version view shows one revision: once the note moves past both it and
  // this editor's base, the view closes rather than show an outdated version.
  useEffect(() => {
    const revision = note.revision
    if (!revision || revision === lineageRef.current.base.revision) return
    setNewer((view) => (view.kind === 'shown' && view.revision !== revision ? { kind: 'closed' } : view))
  }, [note.revision])

  // Text carried to a new copy, or held after an error that was not a refusal, saves
  // again once it opens; refused text waits for an edit or Save as a copy. So does text a Save as a
  // copy may already have put on the server (copyLandedRef, which keeps its notice); a copy that failed
  // before anything of it could be sent (offline, the note limit) leaves nothing there, as on a hide.
  useEffect(() => {
    if (!held || isNoteRefusal(held.failed) || held.copy === 'running') return
    if (held.copy) {
      if (noteCopyMayHaveLanded(note.id)) return
      setCopy('idle')
    }
    schedule({})
  }, [held, note.id, schedule])

  // Text refused because this account could no longer edit the note's notebook saves again while
  // the list shows the notebook writable and the browser is online: once when an editor opens on
  // it, and once each time the list, having shown it read-only, shows it writable again. The save
  // proves its base as any save does, and one into a notebook still read-only on the server is
  // refused before any write, so a list that is behind never loops it.
  const retryReadOnlyRef = useRef(held?.failed === 'read-only')
  const listedReadOnlyRef = useRef(false)
  // Text refused as read-only that is not sent on its own although the notebook can be edited again.
  const [waitsForEdit, setWaitsForEdit] = useState(false)
  useEffect(() => {
    if (notebookReadOnly) {
      listedReadOnlyRef.current = true
      setWaitsForEdit(false)
      return
    }
    if (!canWrite || !isOnline || refusal !== 'read-only' || copy === 'running') return
    if (!retryReadOnlyRef.current && !listedReadOnlyRef.current) return
    // A copy of this text may already be on the server: only an edit or a copy saves it then. A copy
    // that failed before anything of it could be sent (offline, the note limit, a notebook that takes
    // no copy) leaves nothing on the server, and the text saves.
    if (noteCopyMayHaveLanded(note.id)) {
      setWaitsForEdit(true)
      return
    }
    retryReadOnlyRef.current = false
    listedReadOnlyRef.current = false
    copyLandedRef.current = false
    if (copy !== 'idle') setCopy('idle')
    // The reason stays shown until the save ends: an accepted save clears it, a refused one keeps it.
    flush({ resend: true })
  }, [notebookReadOnly, canWrite, isOnline, refusal, copy, note.id, flush])

  // The note moved on (another tab may have saved this same text): text the store found nothing to
  // send for is checked once more, and from then on at each save, as before it was found.
  const seenRevisionRef = useRef(note.revision)
  useEffect(() => {
    if (seenRevisionRef.current === note.revision) return
    seenRevisionRef.current = note.revision
    if (notSentRef.current === null || notSentRef.current !== draftRef.current) return
    notSentRef.current = null
    flush()
  }, [note.revision, flush])

  // The latest callback, so following a copy does not restart on every render.
  const onCopiedRef = useRef(onCopied)
  useEffect(() => {
    onCopiedRef.current = onCopied
  }, [onCopied])

  const followCopy = useCallback(async (running: Promise<NoteCopyResult>) => {
    const result = await running
    if (result.kind === 'stale' || !isCurrentAccountEpoch(accountEpoch)) return
    copyingRef.current = false
    if (result.kind === 'copied') {
      // The text now lives in the copy; closing this editor saves nothing more.
      handedOffRef.current = true
      draftRef.current = savedRef.current
      noteEditorStateChanged()
      if (!unmountedRef.current) onCopiedRef.current(result.id)
      return
    }
    // A copy that may be on the server, this one or an earlier one, keeps the text from being sent unedited.
    if (noteCopyMayHaveLanded(note.id)) copyLandedRef.current = true
    if (!unmountedRef.current) setCopy(result.reason)
  }, [accountEpoch, note.id])

  // An editor opened while its note's copy runs follows that copy.
  useEffect(() => {
    if (held?.copy !== 'running') return
    const running = getNoteCopyInFlight(note.id)
    if (running) {
      void followCopy(running)
    } else {
      copyingRef.current = false
      if (noteCopyMayHaveLanded(note.id)) copyLandedRef.current = true
      setCopy('unconfirmed')
    }
  }, [held, followCopy, note.id])

  // One copy per click at most: the flag, and the store's own in-flight copy.
  const handleSaveCopy = () => {
    if (copyingRef.current || handedOffRef.current || !isCurrentAccountEpoch(accountEpoch)) return
    if (picksCopyTarget && !chosenCopyTarget) return
    // A save still running may be accepted; its result decides whether a copy is needed.
    if (inFlightRef.current > 0) return
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    copyingRef.current = true
    if (refusal === null && !letGo && copy === 'idle' && !notebookUnusable) setCopyFromFailedSave(true)
    setCopy('running')
    const running = saveNoteCopy(note.id, {
      copyLocale,
      draft: draftRef.current,
      base: lineageRef.current.base,
      failed: refusal ?? 'error',
      notebookId: note.notebookId,
    }, picksCopyTarget ? chosenCopyTarget : undefined)
    onCopyStarted(running)
    void followCopy(running)
  }

  const toggleNewer = async () => {
    if (newer.kind !== 'closed') {
      newerRequestRef.current = null
      setNewer({ kind: 'closed' })
      return
    }
    const request = {}
    newerRequestRef.current = request
    setNewer({ kind: 'loading' })
    const read = await readNewerNoteVersion(note.id)
    if (newerRequestRef.current !== request || unmountedRef.current || !isCurrentAccountEpoch(accountEpoch)) return
    if (read.kind !== 'note') {
      setNewer({ kind: 'message', reason: read.kind })
    } else if (read.revision && read.revision === lineageRef.current.base.revision) {
      // A refusal that proved nothing: the server has exactly the text this one started from.
      setNewer({ kind: 'message', reason: 'same' })
    } else {
      setNewer({ kind: 'shown', title: read.title, content: read.content, revision: read.revision })
    }
  }

  // T2: a note opened while custody is outstanding is obliged.
  useEffect(() => {
    void observeNoteCustody(note.id)
  }, [note.id])

  useEffect(() => {
    unmountedRef.current = false
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      unmountedRef.current = true
      flush()
      // Until this last save ends, the note opens read-only, so no new editor starts on
      // text the save may still roll back (#1113 D1). Decided a microtask later: a Strict
      // Mode replay remounts this same editor synchronously, and must not count as closing.
      queueMicrotask(() => {
        if (!unmountedRef.current || inFlightRef.current === 0 || closingRef.current) return
        // An account reset in between leaves nothing of this account to wait for.
        if (!isCurrentAccountEpoch(accountEpoch)) return
        closingRef.current = true
        beginClosingNoteSave(note.id)
      })
    }
  }, [accountEpoch, flush, note.id])

  // Declared after the flush effect, so an unmount captures and flushes its draft
  // before this registration goes; it removes only its own registration.
  useEffect(() => registerNoteEditor(note.id, {
    periodGen: () => periodGenRef.current,
    isClean: () => !isDirty(),
    chainIdle: () => inFlightRef.current === 0,
    base: () => lineageRef.current.base,
    draft: () => draftRef.current,
    rebase: (from, to) => {
      if (lineageRef.current.base !== from) return false
      // In place: a save running from this lineage was typed on that same text, so once it is
      // accepted it still moves the lineage on.
      lineageRef.current.base = to
      return true
    },
    flushAndWait: async () => {
      flush()
      await saveChainRef.current
    },
  }), [flush, note.id])

  // While open, this editor says itself when a save of its note is queued on this device, so the
  // shared toast skips those edits. The claim ends when the editor closes; the save the closing
  // starts queues only after an await, so it gets the toast again.
  useEffect(() => quietOfflineToastFor('notes', note.id), [note.id])

  // A note opened again on its queued record (this tab only) says the edit waits once the queue
  // confirms it; until then, and when it no longer waits, the label claims nothing.
  useEffect(() => {
    if (!openedOnQueued && !cleanGen) return
    if (!isQueuedNoteRecord(note)) return
    let current = true
    void hasWaitingNoteCustody(note.id, savedRef.current).then((waiting) => {
      const row = useNoteStore.getState().notes.find((n) => n.id === note.id)
      if (!current || !waiting || !row || !isQueuedNoteRecord(row) || isDirty() || inFlightRef.current > 0) return
      setSaveState((state) => (state === 'clean' ? 'queued' : state))
    })
    return () => { current = false }
  }, [openedOnQueued, note.id, cleanGen])

  // A queued edit that replay holds, or that is discarded, no longer waits to sync: the label then
  // claims nothing. One the server accepts turns Saved when its row comes in (the adoption above).
  useEffect(() => {
    if (saveState !== 'queued') return
    return watchQueuedNoteEdit(note.id, savedRef.current, () => setSaveState((state) => (state === 'queued' ? 'clean' : state)))
  }, [saveState, note.id])

  // A new note arrives with a default title; select it so typing replaces it.
  // On iOS a held field may have typed text (title-focus-hold.ts): that is the title then.
  useEffect(() => {
    // A field held for a note made after this one keeps the focus: that note opens next.
    const takesFocus = autoFocusTitle && !laterTitleHeld(titleHold)
    if (takesFocus) titleRef.current?.focus()
    // Read after the focus: leaving the held field commits an input method's word into it.
    const typed = titleHold?.take()
    if (typed?.title) {
      // Another device can have changed the note since it was created. The title was not typed over that
      // version, so its save is refused as any other edit of an older one is. The same title needs no save.
      if (titleHeldFor && titleHeldFor.revision !== note.revision && typed.title !== note.title) {
        lineageRef.current = { base: { title: titleHeldFor.title, content: titleHeldFor.content, revision: titleHeldFor.revision } }
      }
      setTitle(typed.title)
      schedule({ title: typed.title })
    } else if (takesFocus) titleRef.current?.select()
    // Enter typed last goes on to the text, as in the title.
    if (takesFocus && typed?.enter) setBodyFocusRequest((count) => count + 1)
    // Not on a new `schedule`, which would take the focus back to the title.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocusTitle, titleHost, titleHold])

  // After a move the note opens under its new id with focus where the move was made, unless
  // the user has put focus somewhere else while the move ran.
  useEffect(() => {
    if (!autoFocusPicker) return
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    pickerRef.current?.focus()
  }, [autoFocusPicker])

  const pickerDisabled = !canWrite || moving || moveRunning || copy === 'running' || notebooks.length < 2 || !isOnline
  const editorReadOnly = !canWrite || moving || moveRunning || copy === 'running'
  // A tick transfers the parse verdict to the next body. Keep the current preview
  // mounted while the editor applies it, or the loading box resets scroll and focus.
  const previewBody = useMemo(() => (
    <PreviewBody
      content={content}
      onToggleTask={editorReadOnly ? undefined : (next) => {
        previewEditId.current += 1
        setPreviewEdit({ id: previewEditId.current, value: next })
      }}
    />
  ), [PreviewBody, content, editorReadOnly])
  // A move that did not happen keeps this editor, so focus goes back to the picker once the
  // move has ended, unless the user has put it somewhere else meanwhile. A picker that cannot
  // take focus (offline) hands it to the title.
  useEffect(() => {
    if (!refocusPicker || moving || moveRunning) return
    setRefocusPicker(false)
    const active = document.activeElement
    if (active !== null && active !== document.body && active !== pickerRef.current) return
    if (pickerDisabled) titleRef.current?.focus()
    else pickerRef.current?.focus()
  }, [refocusPicker, moving, moveRunning, pickerDisabled])

  // Only failure, a copy and the save that ends a failure (saved, or queued on this device) are
  // announced; typing, saving and an ordinary save are shown but not read out (WCAG 4.1.3 without the noise).
  useEffect(() => {
    if (saveState === 'failed') {
      failedBeforeRef.current = true
      setAnnounceSaved(null)
    } else if (saveState === 'saved' || saveState === 'queued') {
      // Read out only when this ends a failure, not when a queued save later turns Saved: the
      // announcement below is bound to the state it was set for, so not even one render says Saved.
      setAnnounceSaved(failedBeforeRef.current ? saveState : null)
      failedBeforeRef.current = false
    } else {
      if (saveState === 'clean') failedBeforeRef.current = false
      setAnnounceSaved(null)
    }
  }, [saveState])

  useEffect(() => {
    setAnnouncing(true)
  }, [])

  // A move recreates the note as a new item in the target notebook, so any
  // pending draft is saved under the current item first.
  const handleMove = async (notebookId: string) => {
    if (notebookId === note.notebookId) return
    setMoving(true)
    setMoveFailed(false)
    try {
      flush()
      await saveChainRef.current
      if (!(await onMove(notebookId)) && !unmountedRef.current) {
        setMoveFailed(true)
        setRefocusPicker(true)
      }
    } finally {
      setMoving(false)
    }
  }

  // A choice that is the note's own notebook, or no longer offered, is no choice.
  const pendingTarget = moveTarget !== null && moveTarget !== note.notebookId && notebooks.some((notebook) => notebook.id === moveTarget)
    ? moveTarget
    : null

  const confirmMove = () => {
    if (pendingTarget === null || pickerDisabled) return
    setMoveTarget(null)
    // Move is about to go away; focus waits on the picker for the result.
    pickerRef.current?.focus()
    void handleMove(pendingTarget)
  }

  // Where a queued save's text is and why it waits; a label for it never says a bare Saved.
  const queuedLabel = tabOnly
    ? t(isOnline ? 'saveStateQueuedOnlineTab' : 'saveStateQueuedOfflineTab')
    : t(isOnline ? 'saveStateQueuedOnline' : 'saveStateQueuedOffline')

  const saveAnnouncement = !announcing
    ? ''
    : moveFailed
      ? t('moveFailed')
      : saveState === 'failed'
        ? t('saveStateFailed')
        : saveState === 'copied'
          ? t('saveStateCopied')
          : saveState === 'saved' && announceSaved === 'saved'
            ? t('saveStateSaved')
            : saveState === 'queued' && announceSaved === 'queued'
              ? queuedLabel
              : ''

  const currentNotebook = notebooks.find((notebook) => notebook.id === note.notebookId)
  // Text that could not be saved because the note's notebook left this account's list: the
  // editor is read-only, and Save as a copy puts the text in another notebook.
  const unsavedInGoneNotebook = notebookGone && saveState === 'failed'
  // The same for text in a notebook the list shows read-only for this account, such as text
  // reopened after a reload: Save as a copy puts it in a notebook the account can still edit.
  const unsavedInReadOnlyNotebook = notebookReadOnly && saveState === 'failed'
  const showsReportLink = saveState === 'failed' && !moveFailed && refusal === null && !letGo && !notebookGone && !notebookReadOnly
  // Move and the report link each need room beside the picker: the row and the group around the picker wrap for them.
  const wrapsPickerRow = pendingTarget !== null || showsReportLink
  // A WebKit tab can delete the browser storage that holds this text after seven days of Safari use.
  const storageCap = useWebKitStorageCap()
  const storageWarning = storageCap && saveState === 'failed'
  const [offlineDetails, setOfflineDetails] = useState(false)
  // Only fold routine progress into the disclosure. Failures and copy results need their own message.
  const compactOffline = !isOnline && !moveFailed && saveState !== 'failed' && saveState !== 'copied'
  const editing = saveState === 'pending' || saveState === 'saving'
  // The line says why the note is read-only, once. A refused or held text in a notebook that became
  // read-only has its own notice, a notebook that is gone has its own, and a move or a copy shows its
  // own status text meanwhile.
  const readOnlyReasonShown = readOnlyReason !== null && !unsavedInReadOnlyNotebook && refusal !== 'read-only'
    && copy !== 'read-only' && !notebookUnusable && !moving && !moveRunning && copy !== 'running'

  // A toggle keeps its label; aria-pressed and the pressed style carry the state. Below the breakpoint it
  // is drawn in the page's bar, as an icon, so it stays in reach while the note scrolls; it is one button
  // either way, never a hidden copy.
  const previewInBar = !!(onePane?.phone && onePane.previewHost)
  // Crossing the breakpoint moves the button to another parent, which unmounts the one that had focus.
  // React detaches the old ref while the old node is still in the page: if it held focus, the new button takes it.
  const previewNode = useRef<HTMLButtonElement | null>(null)
  const previewHadFocus = useRef(false)
  const previewRef = useCallback((node: HTMLButtonElement | null) => {
    if (node === null) {
      previewHadFocus.current = document.activeElement === previewNode.current
      return
    }
    previewNode.current = node
    if (previewHadFocus.current) {
      previewHadFocus.current = false
      node.focus()
    }
  }, [])
  const moveRef = useFocusAcrossRemount<HTMLButtonElement>()
  const reportRef = useFocusAcrossRemount<HTMLSpanElement>((node) => node.querySelector('a'))
  const previewButton = (
    <button
      ref={previewRef}
      type="button"
      onClick={() => setPreview((value) => !value)}
      aria-pressed={preview}
      aria-label={t('preview')}
      data-hover-text={preview ? t('returnToEditor') : t('previewMarkdown')}
      className={`${NOTE_CONTROL} rounded-lg px-2 text-sm text-[rgb(var(--foreground))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] ${
        preview
          ? 'bg-emerald-500/10'
          : 'hover:bg-[rgb(var(--surface))]'
      }`}
    >
      <Eye className="h-4 w-4" />
    </button>
  )

  // The note's one menu of actions. Below the breakpoint it sits in the bar beside Preview, as one button.
  const linksT = useTranslations('NoteContactLinks')
  const actionsDisabled = moving || moveRunning || copy === 'running'
  const allLinks = usePrivateLinksEnabled()
  const linkAction = useNoteContactLinkAction(note.id, actionsDisabled)
  const [linkOpen, setLinkOpen] = useState(false)
  // A plan that turns Free takes the dialog down for good: it must not open again when Premium returns.
  useEffect(() => {
    if (linkAction.premium) setLinkOpen(false)
  }, [linkAction.premium])
  // Linking is a web-app feature: the Android bundle's stub of NoteContactLinks renders nothing, so the item is left out there.
  const collections = useTranslations('Collections')
  const phoneMenu = usePhoneLayout() && typeof document !== 'undefined' && document.getElementById('phone-note-actions')
  const actions: NoteAction[] = [
    ...(phoneMenu ? [{
      id: 'manage-notebooks',
      label: collections('manageNotebooks'),
      icon: <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />,
      onSelect: () => openCollectionMenu('notes'),
    }] : []),
    ...(notebooks.length > 1 && canWrite ? [{
      id: 'move-note',
      label: t('moveNote'),
      icon: <Folder className="h-4 w-4 shrink-0" aria-hidden="true" />,
      disabled: pickerDisabled,
      description: moveNeedsConnection ? t('moveOffline') : undefined,
      onSelect: () => {
        if (showMove) {
          pickerRef.current?.focus()
        } else {
          pickerHadFocus.current = true
          setShowMove(true)
        }
      },
    }] : []),
    ...(isAndroidBundle || allLinks ? [] : [{
      id: 'link-contacts',
      // The Premium item goes to the plans, or nowhere: the ellipsis is for the item that opens the dialog.
      label: linksT(linkAction.premium ? 'linkContacts' : 'linkContactsItem'),
      icon: <Users className="h-4 w-4 shrink-0" aria-hidden="true" />,
      onSelect: () => setLinkOpen(true),
      ...(linkAction.premium ? {
        tag: linksT('premiumTag'),
        ...(linkAction.permanentlyOff
          ? { disabled: true, unavailable: true, description: linksT('premiumLine') }
          : { href: '/settings/subscription' }),
      } : { disabled: linkAction.disabled }),
    }]),
    ...(onDelete ? [{
      id: 'delete-note',
      label: t('deleteNoteItem'),
      icon: <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />,
      onSelect: onDelete,
      danger: true,
      separatorBefore: true,
    }] : []),
  ]
  const hasActions = actions.some((action) => !action.unavailable)
  // As for Preview, a resize moves the menu and unmounts the button. The menu is the button's
  // parent, so focus on the button or on an open item goes to the new button.
  const actionsHadFocus = useRef(false)
  const actionsButtonRef = useCallback((node: HTMLButtonElement | null) => {
    if (node === null) actionsHadFocus.current = !!actionsRef.current?.parentElement?.contains(document.activeElement)
    actionsRef.current = node
    if (node && actionsHadFocus.current) {
      actionsHadFocus.current = false
      node.focus()
    }
  }, [actionsRef])
  const actionsMenu = hasActions ? (
    <NoteActionsMenu actions={actions} label={t('noteActions')} disabled={actionsDisabled} buttonRef={actionsButtonRef} />
  ) : null
  const actionsInBar = previewInBar

  // When moving, the picker shares a row with the save state, Preview and the note's menu. Wraps when the column is narrow, so the
  // buttons drop below the picker instead of overlapping it. On a phone it stays on one line, unless Move or the
  // report link is shown: then it wraps, as it does from md up.
  const notebookRow = (
    <div className={`flex ${rowHost && !showMove && !wrapsPickerRow ? 'flex-nowrap' : 'flex-wrap'} items-center gap-x-2 gap-y-1 ${wrapsPickerRow ? '' : (onePane?.pickerRow ?? '')}`}>
      <div
        // The longer queued label goes under the picker when the row has no room beside it.
        className={`flex min-w-0 flex-1 basis-24 items-center gap-x-2 gap-y-1 ${saveState === 'queued' || wrapsPickerRow ? 'flex-wrap' : ''}`}
        // Focus leaving the picker and Move drops the choice. A blur with no new focus
        // (a click on a button that takes no focus, as in Safari) keeps it, so Move still works.
        onBlur={(event) => {
          const next = event.relatedTarget
          if (next instanceof Node && !event.currentTarget.contains(next)) {
            setMoveTarget(null)
            if (!pickerDisabled) setShowMove(false)
          }
        }}
      >
        {showMove && <>
          <label className="flex min-w-0 items-center gap-1.5">
            <span className="sr-only">{t('notebookLabel')}</span>
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: currentNotebook?.color ?? 'rgb(var(--muted))' }}
              aria-hidden="true"
            />
            <select
              ref={pickerNode}
              value={pendingTarget ?? note.notebookId ?? ''}
              onChange={(e) => setMoveTarget(e.target.value === note.notebookId ? null : e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMoveTarget(null)
                  setShowMove(false)
                  actionsRef.current?.focus()
                }
              }}
              disabled={pickerDisabled}
              aria-describedby={moveNeedsConnection ? offlineNoticeId : undefined}
              title={moveNeedsConnection ? t('moveOffline') : undefined}
              className={`min-w-0 max-w-[11rem] ${onePane?.picker ?? ''} ${NOTE_CONTROL_HEIGHT} rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-2 pr-6 text-xs ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] disabled:opacity-60`}
            >
              {notebooks.map((notebook) => (
                <option key={notebook.id} value={notebook.id}>{notebook.name}</option>
              ))}
            </select>
          </label>
          {pendingTarget !== null && (
            <button
              ref={moveRef}
              type="button"
              onClick={confirmMove}
              disabled={pickerDisabled}
              className={MOVE_BUTTON_CLASS}
            >
              {t('moveNote')}
            </button>
          )}
        </>}
        {/* Shown, not announced: the announcer below reads out only what needs attention. */}
        <span
          data-testid="note-save-state"
          className={`${compactOffline ? 'sr-only' : 'min-h-4 min-w-min break-words text-xs'} ${moveFailed || saveState === 'failed' ? 'text-[rgb(var(--danger-text))]' : 'text-[rgb(var(--muted))]'}`}
        >
          {moveFailed ? t('moveFailed') : saveState === 'queued' ? queuedLabel : saveState === 'clean' ? '' : t(SAVE_STATE_KEY[saveState])}
        </span>
        {compactOffline && (
          <button
            type="button"
            data-note-offline=""
            aria-expanded={offlineDetails}
            aria-controls={offlineNoticeId}
            onClick={() => setOfflineDetails(!offlineDetails)}
            className="-my-1 flex min-w-0 items-center gap-1 py-1 text-left text-xs text-amber-800 dark:text-amber-300"
          >
            {storageCap && <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>
              {editing && <>{t(SAVE_STATE_KEY[saveState])} · </>}
              {tabOnly ? t('offlineKeepOpen') : saveState === 'queued' ? t('savedOfflineHere') : !editing && t('offlineShort')}
              {' '}{offlineHint}
            </span>
            <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${offlineDetails ? 'rotate-180' : ''}`} />
          </button>
        )}
        {/* A refused save (changed elsewhere, or its notebook is gone) has its own notice. */}
        {showsReportLink && (
          <span ref={reportRef} className="contents">
            <ReportFailureLink code="note_save_failed" newTab />
          </span>
        )}
        <span className="sr-only" aria-live="polite" aria-atomic="true" data-testid="note-save-announcement">
          {saveAnnouncement}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {!previewInBar && previewButton}
        {!previewInBar && actionsMenu}
        {onePane && <div className={onePane.newNoteSlot}>{onePane.newNote}</div>}
      </div>
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* The title is drawn in the page's bar, with Back beside it on smaller screens. A
          read-only note dims its title only, not Back. */}
      {titleHost && createPortal(
        <NoteTitleField
            fieldRef={titleRef}
            dim={!canWrite}
            value={title}
            onValueChange={(value) => {
              // Typing in the title ends an Enter the editor has not acted on yet (its code may still be loading).
              setBodyFocusRequest(0)
              setTitle(value)
              schedule({ title: value })
            }}
            placeholder={t('titlePlaceholder')}
            label={t('titleLabel')}
            describedBy={readOnlyReasonShown ? readOnlyReasonId : undefined}
            readOnly={!canWrite || moving || moveRunning || copy === 'running'}
            // Coming back to the title (focus, or a tap while it keeps focus) ends an Enter the editor has not acted on yet, so the text does not take focus from it later.
            onReturn={() => setBodyFocusRequest(0)}
            onEnter={editorReadOnly || preview ? undefined : () => setBodyFocusRequest((count) => count + 1)}
          />,
        titleHost,
      )}
      {previewInBar && onePane?.previewHost && createPortal(previewButton, onePane.previewHost)}
      {actionsInBar && phoneMenu && createPortal(actionsMenu, phoneMenu)}
      {actionsInBar && onePane?.previewHost && createPortal((phoneMenu ? null : actionsMenu) ?? <span data-actions-off="" hidden />, onePane.previewHost)}
      {/* On a computer the row is drawn above the bar, in the page's slot (rowHost); on a phone it follows the bar here.
          Moving it across the breakpoint remounts it and keeps the text. */}
      {rowHost ? createPortal(notebookRow, rowHost) : notebookRow}
      <PrivateLinks kind="notes" id={note.id} collection={note.notebookId} disabled={actionsDisabled}>
        <NoteContactLinkList noteId={note.id} disabled={actionsDisabled} />
      </PrivateLinks>
      {!allLinks && linkOpen && !actionsDisabled && !linkAction.premium && (
        <NoteContactPicker noteId={note.id} restoreFocusTo={actionsFocus} onClose={() => setLinkOpen(false)} />
      )}
      {/* A state, not a warning: read when the title or text is focused, not announced. */}
      {readOnlyReasonShown && (
        <p id={readOnlyReasonId} data-testid="note-read-only-reason" className="flex items-start gap-1.5 text-xs text-[rgb(var(--muted))]">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {readOnlyReason === 'shared-read-only' && t('notebookSharedReadOnly')}
            {readOnlyReason === 'account' && t('noteReadOnlyAccount')}
            {(readOnlyReason === 'free-notebook' || readOnlyReason === 'free-note') && t.rich(
              readOnlyReason === 'free-notebook' ? 'noteReadOnlyFreeNotebook' : 'noteReadOnlyFreeNote',
              {
                settings: (chunks) => (
                  <Link
                    href={freePlanSettingsHref()}
                    className="font-medium text-[rgb(var(--primary-text))] underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
                  >
                    {chunks}
                  </Link>
                ),
              },
            )}
          </span>
        </p>
      )}
      {/* Always rendered, so screen readers announce the notice when it appears. */}
      <div aria-live="polite" data-testid="note-notice">
      {(refusal || letGo || copy !== 'idle' || unsavedInGoneNotebook || unsavedInReadOnlyNotebook || storageWarning) && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[rgb(var(--foreground))]">
          <div className="space-y-1">
            {refusal && <p>{t(refusal === 'notebook-deleted' ? unavailableKey : refusal === 'read-only' ? (waitsForEdit ? 'textWaitsForEdit' : readOnlyKey) : REFUSAL_KEY[refusal])}</p>}
            {letGo && <p>{t('textLetGo')}</p>}
            {unsavedInGoneNotebook && refusal !== 'notebook-deleted' && <p>{t(unavailableKey)}</p>}
            {unsavedInReadOnlyNotebook && refusal !== 'read-only' && <p>{t(readOnlyKey)}</p>}
            {copy !== 'idle' && copy !== 'running' && (
              copy === 'elsewhere' && earlierCopyNotebook
                ? <p>{t.rich(COPY_FAILURE_KEY[copy], { notebook: () => <span className="font-medium" translate="no">{earlierCopyNotebook.name}</span> })}</p>
                : <p>{t(COPY_FAILURE_KEY[copy === 'elsewhere' ? 'unconfirmed' : copy])}</p>
            )}
            {storageWarning && <p>{t('storageWarningNotSaved')}</p>}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {picksCopyTarget && (
              <label className="flex min-w-0 items-center gap-1.5">
                <span aria-hidden="true">{t('copyTargetLabel')}</span>
                <select
                  aria-label={t('copyTargetLabel')}
                  value={chosenCopyTarget}
                  onChange={(e) => setCopyTarget(e.target.value)}
                  disabled={copy === 'running' || copyTargets.length === 0}
                  className={`min-w-0 max-w-[11rem] rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-1 pl-2 pr-6 text-xs ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] disabled:opacity-60`}
                >
                  <option value="">{t('copyTargetPlaceholder')}</option>
                  {/* translate="no": a browser's page translation would send the notebook names to its service. */}
                  {copyTargets.map((notebook) => (
                    <option key={notebook.id} value={notebook.id} translate="no">{notebook.name}</option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              onClick={handleSaveCopy}
              disabled={!canCopy || (picksCopyTarget && !chosenCopyTarget) || copy === 'running' || saveState === 'saving' || moving || moveRunning}
              className={NOTICE_BUTTON_CLASS}
            >
              {copy === 'running' ? t('savingCopy') : t('saveAsCopy')}
            </button>
            {/* A notebook that is gone holds no newer version this account can use, and text refused only
                because the notebook no longer takes this account's writes has none to show. */}
            {!notebookUnusable && refusal !== 'read-only' && (refusal !== null || letGo || (copy !== 'idle' && !copyFromFailedSave)) && (
              <button
                type="button"
                onClick={() => void toggleNewer()}
                aria-expanded={newer.kind !== 'closed'}
                className={NOTICE_BUTTON_CLASS}
              >
                {newer.kind === 'closed' ? t('showNewerVersion') : t('hideNewerVersion')}
              </button>
            )}
          </div>
        </div>
      )}
      </div>
      {newer.kind !== 'closed' && (
        <section
          aria-label={t('newerVersionTitle')}
          translate="no"
          className="max-h-64 shrink-0 overflow-y-auto rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))]"
        >
          <p className="text-xs font-medium text-[rgb(var(--muted))]">{t('newerVersionTitle')}</p>
          {newer.kind === 'loading' && <p className="mt-1 text-xs text-[rgb(var(--muted))]">{t('newerVersionLoading')}</p>}
          {newer.kind === 'message' && <p className="mt-1 text-xs">{t(NEWER_MESSAGE_KEY[newer.reason])}</p>}
          {newer.kind === 'shown' && (
            <>
              <p className="mt-1 font-semibold">{newer.title.trim() || t('untitled')}</p>
              {/* Plain text, exactly as stored, so it compares line by line with the draft. */}
              <div className="mt-1 whitespace-pre-wrap break-words">{newer.content}</div>
            </>
          )}
        </section>
      )}
      {preview && (
        // translate="no": a browser's page translation would send the note text to its service.
        <div className={PREVIEW_CLASS} data-testid="note-preview" translate="no" role="region" aria-label={t('preview')}>
          {/* From md up the text keeps to about 73 characters a line, left-aligned like the title; the
              scrolling box stays full width. Tables and code blocks scroll inside this column. */}
          <div className="md:max-w-[36em] break-words">
            {previewBody}
          </div>
        </div>
      )}
      {/* Keep the editor mounted while previewing to preserve the cursor and undo history. */}
      <div className={preview ? 'hidden' : 'flex min-h-[16rem] flex-1 flex-col gap-1 [[data-note-fit=on]_&]:min-h-[6rem]'}>
        <MarkdownEditor
          value={content}
          editRequest={previewEdit}
          onChange={(next) => {
            setRefusedInput(null)
            // The editor has applied the tick (or the person typed past it):
            // no preview edit is waiting any more.
            setPreviewEdit(null)
            setContent(next)
            schedule({ content: next })
          }}
          onRefusedInput={(kind) => setRefusedInput((last) => ({ kind, count: (last?.count ?? 0) + 1 }))}
          placeholder={t('bodyPlaceholder')}
          ariaLabel={t('bodyLabel')}
          readOnly={editorReadOnly}
          focusRequest={bodyFocusRequest}
          className={preview
            ? 'hidden'
            : `min-h-0 flex-1 overflow-hidden ${!canWrite ? 'opacity-60' : ''}`}
          ariaDescribedBy={editorReadOnly ? (readOnlyReasonShown ? readOnlyReasonId : undefined) : editorHintId}
        />
        {/* Always rendered, so screen readers announce the notice when it appears; empty, it takes back the gap. */}
        <div aria-live="polite" data-testid="note-input-notice" className="empty:-mt-1">
          {refusedInput && (
            <p key={refusedInput.count} className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[rgb(var(--foreground))]">
              {t(refusedInput.kind === 'file' ? 'inputRefusedFile' : 'inputRefusedNoText')}
            </p>
          )}
        </div>
        {!editorReadOnly && (
          <p id={editorHintId} className="sr-only">
            {t('editorKeyboardHint')}{' '}{t('editorKeyboardHintNvda')}
          </p>
        )}
      </div>
    </div>
  )
}

export default function NotesPage() {
  const t = useTranslations('Notes')
  const androidNotes = useTranslations('AndroidNotes')
  const enabled = useNotesEnabled()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const initializing = useDomainInitializing('notes')
  const unsynced = useAndroidUnsyncedNotes()
  useEffect(() => {
    if (!enabled) discardLinkedItem('notes')
  }, [enabled])
  // A home screen widget asked for a note or a new one. It waits until Notes is ready here.
  const [requestedNote, setRequestedNote] = useState<{ notebook: string | null } | null>(null)
  useEffect(() => {
    if (!isAndroidBundle || !enabled || !fingerprint) return
    const open = () => {
      const target = takeNoteTarget()
      if (!target) return
      if ('note' in target) requestLinkedItem('notes', target.note, fingerprint)
      else setRequestedNote(target)
    }
    open()
    window.addEventListener(NOTE_TARGET_EVENT, open)
    return () => window.removeEventListener(NOTE_TARGET_EVENT, open)
  }, [enabled, fingerprint])
  const requestedNoteTaken = useCallback(() => setRequestedNote(null), [])
  // Outside the Android app Notes is shown for every signed-in account, so the page keeps its
  // loading state while the account is not known yet. A start that ends without an account
  // shows the page, like the other lists.
  if (!enabled && !isAndroidBundle && initializing) return <NotesListSkeleton />
  if (!enabled && isAndroidBundle) {
    return (
      <section className="mx-auto max-w-lg space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-6">
        <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-sm text-[rgb(var(--muted))]">{androidNotes(unsynced ? 'sendingFirst' : 'nativeOwns')}</p>
        <Link href={androidNotesSettingsHref} className="inline-block text-sm text-[rgb(var(--primary-text))] underline">{unsynced ? androidNotes('unsyncedNotes') : t('openNotesSettings')}</Link>
      </section>
    )
  }
  return <NotesPageBody key={fingerprint} fingerprint={fingerprint} requestedNote={requestedNote} onRequestedNoteTaken={requestedNoteTaken} />
}

function NotesListSkeleton() {
  return (
    <div className="space-y-2">
      {[1, 2, 3, 4].map((i) => (
        <div key={i} className="h-12 rounded-lg skeleton-shimmer" />
      ))}
    </div>
  )
}

function NotesPageBody({ fingerprint, requestedNote, onRequestedNoteTaken }: {
  fingerprint: string | null; requestedNote: { notebook: string | null } | null; onRequestedNoteTaken: () => void
}) {
  const t = useTranslations('Notes')
  const androidNotes = useTranslations('AndroidNotes')
  const unsynced = useAndroidUnsyncedNotes()
  const linksT = useTranslations('NoteContactLinks')
  const collectionsT = useTranslations('Collections')
  const canWrite = useAuthStore((s) => s.canWrite())
  const notes = useNoteStore((s) => s.notes)
  // Cached notes paint while the domain is still unknown; they replace the skeleton.
  const initializing = useDomainInitializing('notes')
  const isLoading = initializing && notes.length === 0
  const createNote = useNoteStore((s) => s.createNote)
  const deleteNote = useNoteStore((s) => s.deleteNote)
  const canWriteNote = useNoteStore((s) => s.canWriteNote)
  const isOnline = useSyncStore((s) => s.isOnline)
  const tabOnly = useTabOnlySession()
  const webKitStorageCap = useWebKitStorageCap()
  const notebooks = useNotebookStore((s) => s.lists)
  const activeListId = useNotebookStore((s) => s.activeListId)
  const moveNote = useNoteStore((s) => s.moveNote)
  const closingNoteIds = useNoteStore((s) => s.closingNoteIds)
  const heldTextReopen = useNoteStore((s) => s.heldTextReopen)
  const heldTextReopenGen = useNoteStore((s) => s.heldTextReopenGen)
  const heldTextReopenedNotes = useNoteStore((s) => s.heldTextReopenedNotes)
  // A session end keeps this account's changes (#1267): no typing after it read the text it keeps.
  const editingPaused = useNoteStore((s) => s.editingPaused)
  const hasAccount = useEtebaseStore((s) => s.account !== null)
  const isSidebarExpanded = useSidebarStore((s) => s.isExpanded)
  const setSidebarExpanded = useSidebarStore((s) => s.setExpanded)
  const layout = LAYOUT[isSidebarExpanded ? 'lg' : 'md']
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const timeFormat = useTimeFormat()
  const locale = useLocale()
  // Notes whose move is running. A move deletes the note it started from, so an
  // editor opened on such a note stays read-only until the move ends (#849).
  const [movingNoteIds, setMovingNoteIds] = useState<ReadonlySet<string>>(new Set())
  // The note just created here; its title gets focus so typing can start at once.
  const [newNoteId, setNewNoteId] = useState<string | null>(null)
  // iOS (title-focus-hold.ts): the field holding the keyboard during a create, handed to the new
  // note's editor, or given up when the create made no note.
  const [titleHold, setTitleHold] = useState<{ note: StoredNote; hold: TitleHold; accountEpoch: number } | null>(null)
  const [failedHold, setFailedHold] = useState<TitleHold | null>(null)
  const heldCreate = useRef<{ created: Promise<StoredNote>; hold: TitleHold; accountEpoch: number } | null>(null)
  // The copy just made here by Save as a copy; its editor says so.
  const [copiedNoteId, setCopiedNoteId] = useState<string | null>(null)
  // The note just moved here; its editor focuses the notebook picker.
  const [focusPickerNoteId, setFocusPickerNoteId] = useState<string | null>(null)
  // Where focus goes once the page has rendered the result of Back, a keyboard open or a delete.
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null)
  // The row that holds the list's one Tab stop, once the user has moved within the list.
  const [activeRowId, setActiveRowId] = useState<string | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const newNoteRef = useRef<HTMLButtonElement>(null)
  const noteNewNoteRef = useRef<HTMLButtonElement>(null)
  // With the sidebar expanded, the floating button becomes a split button before we leave one pane.
  const headerCreateRef = useFocusAcrossRemount<HTMLButtonElement>(undefined, newNoteRef)
  const rowCreateRef = useFocusAcrossRemount<HTMLButtonElement>(undefined, noteNewNoteRef)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  useCollectionMenu('notes', () => setCollectionSheetOpen(true))
  const isPhone = usePhoneLayout()
  /** The note the delete question is about; `row` when its list row asked, so the note need not be open. */
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; row?: true } | null>(null)
  const [query, setQuery] = useState('')
  useEffect(() => { if (isPhone) setQuery('') }, [isPhone])
  // The notebooks the list is narrowed to, chosen in the sidebar or the phone picker; empty is all.
  const narrowedListIds = useNotebookStore((s) => s.narrowedListIds)
  const toggleNarrowed = useNotebookStore((s) => s.toggleNarrowed)
  const addToNarrowing = useNotebookStore((s) => s.addToNarrowing)
  const clearNarrowing = useNotebookStore((s) => s.clearNarrowing)
  // A selection lasts for this visit to Notes.
  // The selection lives in the store, which outlives this page. A create that finishes after the
  // visit ended must not add to a later visit's selection.
  const inThisVisit = useRef(true)
  useEffect(() => {
    inThisVisit.current = true
    return () => {
      inThisVisit.current = false
      clearNarrowing()
    }
  }, [clearNarrowing])
  const [filterPickerOpen, setFilterPickerOpen] = useState(false)

  // Hidden notebooks filter the list, newest edits first.
  const visibleNotes = useMemo(() => {
    const hidden = new Set(notebooks.filter((notebook) => !notebook.visible).map((notebook) => notebook.id))
    return notes
      .filter((note) => !note.notebookId || !hidden.has(note.notebookId))
      .sort((a, b) => (b.updated_at.getTime() || 0) - (a.updated_at.getTime() || 0))
  }, [notes, notebooks])

  // The order the sidebar and every notebook picker list them in.
  const orderedNotebooks = useMemo(() => sortNotebooksForDisplay(notebooks, activeListId), [notebooks, activeListId])
  const visibleNotebooks = useMemo(() => orderedNotebooks.filter((notebook) => notebook.visible), [orderedNotebooks])
  const notebookById = useMemo(() => new Map(notebooks.map((notebook) => [notebook.id, notebook])), [notebooks])
  // The selection as the list shows it. The store drops a notebook that is hidden or gone.
  const selectedNotebooks = useMemo(
    () => visibleNotebooks.filter((notebook) => narrowedListIds.includes(notebook.id)),
    [visibleNotebooks, narrowedListIds],
  )
  // Rows name their notebook only while the list mixes several.
  const showNotebookOnRows = (selectedNotebooks.length || visibleNotebooks.length) > 1

  // The selection narrows first; search then runs over already-decrypted
  // notes, so nothing about the query leaves the browser.
  const listedNotes = useMemo(() => {
    const ids = new Set(selectedNotebooks.map((notebook) => notebook.id))
    const inNotebook = ids.size > 0
      ? visibleNotes.filter((note) => note.notebookId !== undefined && ids.has(note.notebookId))
      : visibleNotes
    // Accents, case and Unicode form are folded the same way on both sides.
    const needle = foldForSearch(query.trim())
    if (!needle) return inNotebook
    return inNotebook.filter((note) => noteMatchesFoldedQuery(note, needle))
  }, [visibleNotes, selectedNotebooks, query])

  const navigableNotes = useMemo(() => visibleNotes.filter((note) => (
    note.notebookId && notebookById.get(note.notebookId)?.visible
  )), [visibleNotes, notebookById])
  const showUnavailableNote = useCallback(() => showErrorToast(linksT('openNoteFailed')), [linksT])
  const [selectedId, setSelectedId] = useLinkedItemSelection('notes', fingerprint, navigableNotes, initializing, showUnavailableNote)
  const selectedNote = visibleNotes.find((note) => note.id === selectedId) ?? null
  // While the note's closing save or a held-text reopen runs, the bar has no editor under it and the
  // heading row stays, so its New note button and its focus target stay in view.
  const noteReplacesHeading = selectedNote
    ? !(closingNoteIds?.includes(selectedNote.id) || heldTextReopen === 'running')
    : false
  const deleteNoteShown = deleteTarget?.row ? visibleNotes.find((note) => note.id === deleteTarget.id)
    : deleteTarget && deleteTarget.id === selectedNote?.id ? selectedNote : undefined
  useEffect(() => {
    if (deleteTarget && !deleteNoteShown) setDeleteTarget(null)
  }, [deleteTarget, deleteNoteShown])
  const canEditSelected = selectedNote !== null && canWriteNote(selectedNote) && !editingPaused
  // A note listed while its notebook is not: deleted elsewhere or no longer shared, kept
  // because it holds text that was not saved (#744).
  const notesLoaded = useEtebaseStore((s) => s.domainLoadState.notes === 'loaded')
  const selectedNotebookGone = notesLoaded && selectedNote?.notebookId !== undefined && !notebookById.has(selectedNote.notebookId)
  // A note listed in a notebook this account may only read: its owner made it read-only.
  // Not a list entry built from the offline copy: it lists every notebook at access level 0, which is
  // not the owner's choice (display-only-notebooks.ts). The page renders again as that list is rebuilt.
  const selectedNotebookReadOnly = !notebookListedFromCopy(selectedNote?.notebookId) && selectedNote?.notebookId !== undefined && notebookById.get(selectedNote.notebookId)?.accessLevel === 0
  // Save as a copy goes to the note's own notebook while it is writable. Once that is gone, found
  // deleted or read-only, it goes to a shown, writable notebook the user chooses.
  const copyTargets = useMemo(
    () => orderedNotebooks.filter((notebook) => notebook.id !== selectedNote?.notebookId && notebook.visible && canWriteNotebook(notebook)),
    [orderedNotebooks, selectedNote?.notebookId],
  )
  const canCopySelected = canEditSelected || ((selectedNotebookGone || selectedNotebookReadOnly) && canWrite && copyTargets.length > 0)
  // One create at a time: a second click, or the empty-state action, while one runs would add a second note.
  // The ref closes the gap before the state has rendered; the state turns the buttons off meanwhile.
  const createInFlight = useRef(false)
  const [creating, setCreating] = useState(false)
  const hasOfflineCopy = useEtebaseStore((s) => s.offlineCopy != null)
  const needsConnection = !isOnline && !hasOfflineCopy
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const selection = useFreeSelection()
  const canDeleteNote = (note: StoredNote) => !editingPaused && (canWriteNote(note) || (free && canWrite && !!note.notebookId
    && !!selection.usage?.ownedCollections.includes(note.notebookId)
    && canWriteNotebook(notebookById.get(note.notebookId))))
  const canDeleteSelected = selectedNote !== null && canDeleteNote(selectedNote)
  // The toolbar and each notebook row can target different notebooks.
  const usage = selection.epoch === getAccountEpoch() ? selection.usage : null
  const acceptsNewNote = useCallback((book: Notebook) =>
    (canWriteNotebook(book) || (hasOfflineCopy && book.offlineCreate === true))
      && !(free && collectionPaused(book.id, usage)), [free, hasOfflineCopy, usage])
  // The choices of the split button's list.
  const writableNotebooks = useMemo(() => visibleNotebooks.filter(acceptsNewNote), [visibleNotebooks, acceptsNewNote])
  // Within the selected notebooks, phones prefer the open note's notebook.
  // Keep the starred notebook as a fallback if the open one is read-only.
  const newNoteTarget = useMemo(() => {
    const current = isPhone && selectedNote?.notebookId
    return newNoteNotebook(writableNotebooks, current || activeListId, {
      filterIds: narrowedListIds,
      openNotebookId: current ? activeListId : selectedNote?.notebookId,
    })
  }, [writableNotebooks, activeListId, isPhone, narrowedListIds, selectedNote?.notebookId])
  const full = free && ownNotes(notes, usage).length >= FREE_NOTES
  const atLimitFor = useCallback((id: string) => full && !usage?.incomingCollections.includes(id), [full, usage])
  const atNoteLimit = !!newNoteTarget && atLimitFor(newNoteTarget.id)
  // The choice of the up to 10 Free notes arrives with the preferences, after the usage.
  const preferencesLoaded = usePreferencesSyncStore((state) => state.isInitialized)
  // Why the open note is read-only, from what this page knows; null while any of it is still unknown.
  const selectedNotebook = selectedNote?.notebookId !== undefined ? notebookById.get(selectedNote.notebookId) : undefined
  const readOnlyReason = selectedNote === null || canEditSelected ? null : noteReadOnlyReason({
    notebookKnown: selectedNotebook !== undefined,
    // A level 0 the offline copy listed is not the owner's choice (display-only-notebooks.ts): unknown, so no reason.
    accessLevel: notebookListedFromCopy(selectedNote.notebookId) ? undefined : selectedNotebook?.accessLevel,
    accountCanWrite: canWrite,
    appCanWrite: androidDomainCanWrite('notes'),
    editingPaused,
    hostedFree: free,
    freeUsageLoaded: usage !== null,
    notebookPaused: collectionPaused(selectedNote.notebookId, usage),
    notebookIncoming: usage?.incomingCollections.includes(selectedNote.notebookId ?? '') ?? false,
    noteEditableOnFree: unlistedNoteIds.has(selectedNote.id) || editableNotes(notes, selection).includes(selectedNote.id),
    noteChoiceLoaded: (usage !== null && selection.notes !== null) || preferencesLoaded,
  })
  const canStartNote = canWrite && !needsConnection && !isLoading && !creating
  const canCreateNote = canStartNote && newNoteTarget !== undefined && !atNoteLimit
  const offlineNoticeId = useId()
  // The last place left when the control that held focus is gone or turned off.
  const focusHeading = useCallback(() => headingRef.current?.focus(), [])
  // Offline is all that keeps New note off: the empty states then say so instead of inviting a note.
  const createNeedsConnection = needsConnection && canWrite &&
    (newNoteTarget !== undefined || visibleNotebooks.some(book => book.offlineCreate))
  // The picker offers every shown writable notebook, plus the note's own so it always shows.
  const pickerNotebooks = useMemo(
    () => orderedNotebooks.filter((notebook) => notebook.id === selectedNote?.notebookId || (notebook.visible && canWriteNotebook(notebook))),
    [orderedNotebooks, selectedNote?.notebookId],
  )

  // A note whose move is running keeps its selection when the store swaps in the
  // copy, so handleMove can still follow it to the copy's id.
  useEffect(() => {
    if (selectedId && !movingNoteIds.has(selectedId) && !visibleNotes.some((note) => note.id === selectedId)) setSelectedId(null)
  }, [selectedId, setSelectedId, movingNoteIds, visibleNotes])

  // Text whose save was refused before a reload comes back from its sealed record (#1113 D1).
  useEffect(() => {
    if (hasAccount) void reopenHeldNoteText()
  }, [hasAccount])

  // The picker goes while notes load, and must not come back by itself. Its button goes too,
  // so the heading takes the focus.
  useEffect(() => {
    if (!isLoading || !filterPickerOpen) return
    setFilterPickerOpen(false)
    focusHeading()
  }, [isLoading, filterPickerOpen, focusHeading])
  const showAllNotebooks = useCallback(() => {
    clearNarrowing()
    // The label and its button go with the selection.
    focusHeading()
  }, [clearNarrowing, focusHeading])
  const closeCollectionSheet = useCallback(() => setCollectionSheetOpen(false), [])

  const handleCreate = useCallback(async (rowNotebookId?: string, fromList = false) => {
    const notebookId = rowNotebookId ?? newNoteTarget?.id
    if (!notebookId || !canStartNote || atLimitFor(notebookId) || createInFlight.current) return
    createInFlight.current = true
    const fromHeader = rowNotebookId === undefined || fromList
    // Keep an active editor or color picker open. A submitted name stays visible but is
    // read-only, so a new note can still open over it once the user leaves the form.
    const isPanelInUse = () => document.querySelector('[data-notebook-panel] [aria-modal="true"]') !== null
      || !!document.activeElement?.closest('[data-notebook-panel] [data-new-collection]')
      || Array.from(document.querySelectorAll<HTMLInputElement>('[data-notebook-panel] input[type="text"]'))
        .some((field) => field === document.activeElement || (!fromHeader && !field.readOnly && field.value !== ''))
    // Before the first await: iOS opens the keyboard only for a focus made in the tap.
    const hold = isPanelInUse() ? null : holdTitleFocus(t('titleLabel'))
    const accountEpoch = getAccountEpoch()
    setCreating(true)
    // A note in a hidden notebook is not listed, and would be deselected at once.
    const showRowNotebook = () => {
      const { lists, toggleVisibility } = useNotebookStore.getState()
      if (lists.some((list) => list.id === rowNotebookId && !list.visible)) toggleVisibility(rowNotebookId!)
    }
    try {
      const creation = createNote({ notebookId })
      heldCreate.current = hold && { created: creation, hold, accountEpoch }
      const created = await creation
      const panelInUse = isPanelInUse()
      if (rowNotebookId) {
        showRowNotebook()
        // On a phone the notebooks sheet covers the editor.
        if (!panelInUse) setCollectionSheetOpen(false)
      }
      // A note outside the selection would not be listed, so its notebook joins it.
      if (inThisVisit.current) addToNarrowing(notebookId)
      setQuery('')
      setCopiedNoteId(null)
      setNewNoteId(panelInUse ? null : created.id)
      // Also with the panel in use: the editor then takes the typed text and leaves the focus.
      if (hold) setTitleHold({ note: created, hold, accountEpoch })
      setSelectedId(created.id)
    } catch (err) {
      setFailedHold(hold)
      // Nothing was added locally. A reason the store can name is worded here; any other
      // rejection (subscription, notebook access, account change) is reported nowhere else either, as before.
      if (err instanceof NoteNotCreatedError) {
        // A queued create is not a failure, so it is a warning, not an error.
        const message = t(NOT_CREATED_KEY[err.reason])
        if (err.reason === 'queued') {
          // The note is added on reconnect, and must be listed then.
          if (rowNotebookId) showRowNotebook()
          if (inThisVisit.current) addToNarrowing(notebookId)
          showWarningToast(message)
        } else showErrorToast(message)
      }
    } finally {
      createInFlight.current = false
      setCreating(false)
    }
  }, [addToNarrowing, atLimitFor, canStartNote, createNote, newNoteTarget, setSelectedId, t])

  // Like a tap on New note, once the notebooks are known. While that button is off, the page says why.
  useEffect(() => {
    if (!requestedNote || initializing || !notesLoaded || notebooks.length === 0) return
    onRequestedNoteTaken()
    const chosen = notebooks.find((notebook) => notebook.id === requestedNote.notebook)
    // A stale widget destination must never fall back to another, possibly shared, notebook.
    if (requestedNote.notebook !== null && (!chosen || !acceptsNewNote(chosen))) {
      showErrorToast(t('widgetNotebookUnavailable'))
      return
    }
    void handleCreate(chosen?.id)
  }, [requestedNote, initializing, notesLoaded, onRequestedNoteTaken, notebooks, handleCreate, acceptsNewNote, t])

  // Run once New note is on again, so it can take the focus.
  useEffect(() => {
    failedHold?.drop((isOnePane && selectedNote ? noteNewNoteRef : newNoteRef).current)
    // Only when a create fails.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failedHold])
  // A new note that did not stay open has no editor to take the field over.
  useEffect(() => {
    if (!titleHold || selectedId === titleHold.note.id) return
    const { title } = titleHold.hold.drop(null)
    if (title) void saveTitleWithoutEditor(titleHold.note, title, titleHold.accountEpoch)
  }, [titleHold, selectedId])
  // Nor has one still waiting for its editor (held text is being reopened) when the next note is made.
  // The field goes, and its text still goes to its own note; an editor that took it left nothing here.
  useEffect(() => () => {
    const title = titleHold?.hold.take().title
    if (titleHold && title) void saveTitleWithoutEditor(titleHold.note, title, titleHold.accountEpoch)
  }, [titleHold])
  // Leaving the page before the note opens leaves no field behind, and its text still goes to the note.
  useEffect(() => () => {
    const left = heldCreate.current
    const title = left?.hold.take().title
    if (left && title) void left.created.then((note) => saveTitleWithoutEditor(note, title, left.accountEpoch), () => {})
  }, [])

  useEffect(() => {
    if (!canStartNote) return
    useNotebookNewNoteStore.setState({ createInNotebook: (notebookId) => void handleCreate(notebookId), atLimitFor })
    return () => useNotebookNewNoteStore.setState({ createInNotebook: null, atLimitFor: null })
  }, [atLimitFor, canStartNote, handleCreate])

  // The moved note is a new Etebase item, so the selection follows its new id,
  // unless another note, or none, was opened while the move ran.
  const handleMove = useCallback(async (noteId: string, notebookId: string, focusPicker = true) => {
    setMovingNoteIds((ids) => new Set(ids).add(noteId))
    try {
      const movedId = await moveNote(noteId, notebookId)
      if (movedId) {
        if (focusPicker) setFocusPickerNoteId(movedId)
        setSelectedId((current) => (current === noteId ? movedId : current))
      }
      return movedId !== null
    } finally {
      setMovingNoteIds((ids) => new Set([...ids].filter((id) => id !== noteId)))
    }
  }, [moveNote, setSelectedId])

  // The picker request is used once, when the moved note is selected and loaded, or dropped
  // when another note is open, so a later reopen of the moved note never takes focus.
  useEffect(() => {
    if (focusPickerNoteId === null) return
    if (selectedId !== focusPickerNoteId || selectedNote?.id === focusPickerNoteId) setFocusPickerNoteId(null)
  }, [focusPickerNoteId, selectedId, selectedNote])

  // The copy opens in place of its source, unless another note, or none, was opened meanwhile.
  const handleCopied = useCallback((sourceId: string, copyId: string) => {
    setNewNoteId(null)
    setCopiedNoteId(copyId)
    setSelectedId((current) => (current === sourceId ? copyId : current))
  }, [setSelectedId])

  // A copy outside the selection would not be listed, so its notebook joins it, as for a new note:
  // also when its editor closed while the copy ran.
  const handleCopyStarted = useCallback((running: Promise<NoteCopyResult>) => {
    void running.then((result) => {
      if (result.kind === 'copied' && inThisVisit.current) addToNarrowing(result.notebookId)
    }, () => {})
  }, [addToNarrowing])

  // Stable, so a re-render of the page leaves the memoized rows alone (they get this one function).
  const openNote = useCallback((noteId: string) => {
    setNewNoteId(null)
    setCopiedNoteId(null)
    setFocusPickerNoteId(null)
    setSelectedId(noteId)
  }, [setSelectedId])
  const handleRowSelect = useCallback((noteId: string, event: ReactMouseEvent<HTMLButtonElement>) => {
    openNote(noteId)
    // A keyboard open (detail 0) moves focus to the title when the list
    // hides; a pointer open leaves focus alone, so a tap raises no keyboard.
    if (event.detail === 0) setFocusRequest({ kind: 'title-if-hidden', rowId: noteId })
  }, [openNote])

  // A row's menu. Read when it opens, through a ref, so the rows keep the one function they are given.
  const rowActionsRef = useRef<(noteId: string) => ItemAction[]>(() => [])
  rowActionsRef.current = (noteId) => {
    const note = visibleNotes.find((entry) => entry.id === noteId)
    // While a move, or the save of a note just closed, runs, the note takes nothing else.
    if (!note || movingNoteIds.has(noteId) || closingNoteIds?.includes(noteId) || heldTextReopen === 'running') return []
    const editable = canWriteNote(note) && !editingPaused
    return [
      ...(editable ? [{
        id: 'edit' as const,
        onSelect: () => {
          // To edit, so the title takes the cursor where the list goes away.
          setFocusRequest({ kind: 'title-if-hidden', rowId: noteId })
          openNote(noteId)
        },
      }, {
        id: 'move' as const,
        choices: isOnline ? orderedNotebooks.filter((notebook) => notebook.id !== note.notebookId && notebook.visible
          && canWriteNotebook(notebook) && !(free && collectionPaused(notebook.id, usage))) : [],
        onChoose: (notebookId: string) => void moveFromRow(noteId, notebookId),
      }] : []),
      ...(canDeleteNote(note) ? [{ id: 'delete' as const, onSelect: () => setDeleteTarget({ id: noteId, row: true }) }] : []),
    ]
  }
  const rowActions = useCallback((noteId: string) => rowActionsRef.current(noteId), [])
  const moveFromRow = async (noteId: string, notebookId: string) => {
    const shown = useToastStore.getState().toasts
    if (await handleMove(noteId, notebookId, false)) return
    // The store says why it refused in most cases; only its silent ones need this.
    if (!useToastStore.getState().toasts.some((toast) => !shown.includes(toast))) showErrorToast(t('moveFailed'))
  }

  // The list is one Tab stop: the row last moved to, else the open note, else the first row.
  const tabStopRowId = listedNotes.some((note) => note.id === activeRowId)
    ? activeRowId
    : listedNotes.some((note) => note.id === selectedId)
      ? selectedId
      : listedNotes[0]?.id ?? null

  const listedRows = () => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-note-id]') ?? [])
  const rowFor = (id: string) => listedRows().find((row) => row.dataset.noteId === id)

  // Up and Down move one row, Home and End to the ends; nothing opens until Enter or Space.
  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    // Modified keys (Alt+Home, Ctrl+End) keep their browser meaning.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    // The Enter that pressed Back gives focus to the row and may still be held; it must not open the note again.
    if (event.key === 'Enter' && event.repeat) event.preventDefault()
    const rows = listedRows()
    const index = rows.findIndex((row) => row === document.activeElement)
    if (index === -1) return
    const target = event.key === 'ArrowDown' ? rows[Math.min(index + 1, rows.length - 1)]
      : event.key === 'ArrowUp' ? rows[Math.max(index - 1, 0)]
        : event.key === 'Home' ? rows[0]
          : event.key === 'End' ? rows[rows.length - 1]
            : undefined
    if (!target) return
    event.preventDefault()
    target.focus()
  }

  // Resolved after the render that carries the change, so the element to focus exists and is shown.
  useEffect(() => {
    if (!focusRequest) return
    const fallback = () => {
      if (canCreateNote && newNoteRef.current) newNoteRef.current.focus()
      else headingRef.current?.focus()
    }
    if (focusRequest.kind === 'row') {
      const row = rowFor(focusRequest.id) ?? listedRows().find((candidate) => candidate.tabIndex === 0)
      if (row) row.focus()
      else fallback()
    } else if (focusRequest.kind === 'title-if-hidden') {
      const row = rowFor(focusRequest.rowId)
      // The open note hides the list on a narrow layout, which would leave focus on nothing.
      if (!row || row.getClientRects().length === 0) {
        const title = document.querySelector<HTMLTextAreaElement>('textarea[data-note-title]')
        if (selectedNote?.id === focusRequest.rowId && (!focusRequest.waiting || document.activeElement === headingRef.current)) {
          if (title) title.focus()
          else if (closingNoteIds?.includes(selectedNote.id) || heldTextReopen === 'running') {
            if (!focusRequest.waiting) {
              headingRef.current?.focus()
              setFocusRequest({ ...focusRequest, waiting: true })
            }
            return
          }
        }
      }
    } else {
      // Until the store drops the deleted note, its editor is still here, even when a search
      // or a filter has taken its row out of the list. A finished delete that left it there
      // kept it (typed in meanwhile), and the request ends with focus untouched.
      if (visibleNotes.some((note) => note.id === focusRequest.deletedId)) {
        if (focusRequest.settled) setFocusRequest(null)
        return
      }
      // Only focus the delete left on nothing moves; focus the user has put somewhere stays.
      const active = document.activeElement
      if (active === null || active === document.body) {
        const next = focusRequest.candidates.map(rowFor).find((row) => row !== undefined)
        if (next) next.focus()
        else fallback()
      }
    }
    setFocusRequest(null)
    // rowFor and listedRows read the DOM this render produced; they need no dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, listedNotes, visibleNotes, canCreateNote, selectedNote, closingNoteIds, heldTextReopen])

  const handleDelete = (note: Note) => {
    setDeleteTarget(null)
    const index = listedNotes.findIndex((listed) => listed.id === note.id)
    // The next row, else the previous; a note a search or filter has hidden has neither, so the
    // first row the list shows.
    const neighbors = index === -1 ? [listedNotes[0]?.id] : [listedNotes[index + 1]?.id, listedNotes[index - 1]?.id]
    const candidates = neighbors.filter((id): id is string => id !== undefined)
    const request: FocusRequest = { kind: 'after-delete', deletedId: note.id, candidates }
    setFocusRequest(request)
    // A delete that fails leaves the note, and the dialog has already returned focus to Delete.
    // One that succeeds has dropped the note from the store before it resolves; if the note
    // is still shown at the next render, the delete kept it.
    void deleteNote(note.id).then(
      (deleted) => setFocusRequest((current) => (
        current !== request ? current : deleted ? { ...request, settled: true } : null
      )),
      (error: unknown) => {
        setFocusRequest((current) => (current === request ? null : current))
        throw error
      },
    )
  }

  // Where the open note's title is drawn: inside the bar below, by a portal from the editor.
  const [titleHost] = useState(() => {
    if (typeof document === 'undefined') return null
    const host = document.createElement('div')
    // The title is drawn here by portals, outside the wrappers that carry translate="no", and the
    // attribute follows the DOM, not the React tree: a browser's page translation would send it.
    host.setAttribute('translate', 'no')
    return host
  })
  // Where the Preview toggle is drawn below the breakpoint: at the right end of the bar, by a portal from the editor.
  const [previewHost] = useState(() => {
    if (typeof document === 'undefined') return null
    const host = document.createElement('div')
    host.className = 'flex items-center gap-1'
    return host
  })
  // Where the open note's notebook row is drawn on a computer, above the bar, by a portal from the editor.
  const [rowHost] = useState(() => {
    if (typeof document === 'undefined') return null
    const host = document.createElement('div')
    // An empty host (the closing view has no row) takes no space.
    host.className = 'min-w-0 max-w-[50%] empty:hidden'
    return host
  })
  // The height the row had the last time it was drawn, kept for the closing view (see ClosingNoteView). Zero until a row has been seen.
  const [rowHeight, setRowHeight] = useState(0)
  useEffect(() => {
    if (!rowHost || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      // Rounded up, so a fractional row (large text, zoom) never leaves the spacer short.
      const height = rowHost.childElementCount > 0 ? Math.ceil(rowHost.getBoundingClientRect().height) : 0
      if (height > 0) setRowHeight(height)
    })
    observer.observe(rowHost)
    return () => observer.disconnect()
  }, [rowHost])
  // The "..." button, wherever it is drawn: the dialogs it opens return focus to it.
  const actionsRef = useRef<HTMLButtonElement | null>(null)
  // A resize can replace the button while a dialog is open, so it is looked up when the dialog closes.
  const [actionsFocus] = useState(() => ({ focus: () => actionsRef.current?.focus() }))
  // Below the breakpoint New note moves into the note's row, as a second button rather than
  // a hidden copy, so wider screens have one.
  const listPane = usePaneResize({
    pane: 'notes', label: t('title'), defaultWidth: 320, minWidth: 208, maxWidth: 520, reserve: 340,
  })
  const isOnePane = useMatchMedia(isSidebarExpanded ? ONE_PANE_QUERY.lg : ONE_PANE_QUERY.md)
  useNoteAboveKeyboard(isOnePane && !!selectedNote)
  const closeNote = () => {
    // Back returns focus to the note's row, which this hides on a narrow layout.
    if (selectedNote) setFocusRequest({ kind: 'row', id: selectedNote.id })
    setSelectedId(null)
  }
  usePhoneOverlayBack(isOnePane && !!selectedNote, closeNote)
  useAndroidOverlayBack(!!deleteNoteShown, () => setDeleteTarget(null))
  const backRef = useRef<HTMLButtonElement>(null)
  // The heading is hidden while a note is open on a phone, so the New note in the note's row
  // hands focus to Back, which is in the bar on the same screen, when it cannot keep it.
  const focusBack = useCallback(() => backRef.current?.focus(), [])
  // Back hides when the screen widens and the list comes back beside the note, so the open note's row takes its
  // focus. Chromium can take the focus away before this effect runs; the blur then finds Back already hidden.
  const backHidWithFocus = useRef(false)
  useLayoutEffect(() => {
    const hid = backHidWithFocus.current
    backHidWithFocus.current = false
    if (isOnePane || !selectedNote) return
    const active = document.activeElement
    if (active === backRef.current || (hid && (active === null || active === document.body))) {
      setFocusRequest({ kind: 'row', id: selectedNote.id })
    }
    // Only when the layout changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnePane])
  const headingButtonHadFocus = useRef(false)
  const desktopTitleRef = useRef<HTMLDivElement>(null)
  const headingRowRef = useRef<HTMLDivElement>(null)
  // The heading row's buttons hide when a closing save ends and the editor takes over. A button
  // that had focus would drop it to the page, so Back, in the bar on the same screen, takes it. The
  // heading itself is left alone: a focus request that waited on it moves to the title.
  useLayoutEffect(() => {
    const lostFocus = headingButtonHadFocus.current
    headingButtonHadFocus.current = false
    if (!noteReplacesHeading || !isOnePane) return
    const row = headingRowRef.current
    const active = document.activeElement
    if ((lostFocus && active === document.body) ||
        (row && active && row !== active && active !== headingRef.current && row.contains(active))) backRef.current?.focus()
  }, [noteReplacesHeading, isOnePane])
  // The notebook sheet puts focus back on the button that opened it. When that button has hidden
  // meanwhile the browser cannot focus it, and focus would stay on the page.
  const sheetWasOpen = useRef(false)
  useEffect(() => {
    const wasOpen = sheetWasOpen.current
    sheetWasOpen.current = collectionSheetOpen
    if (!wasOpen || collectionSheetOpen || !isOnePane || !noteReplacesHeading) return
    const active = document.activeElement
    if (active === null || active === document.body) backRef.current?.focus()
  }, [collectionSheetOpen, isOnePane, noteReplacesHeading])
  // The row's New note is drawn one pane at a time. A resize that removes it while it, or its
  // notebook list, holds focus drops that to the page, so the header's New note takes it. The
  // flag lives for one commit: only a removal in this render can set it.
  const phoneNewNoteHeldFocus = useRef(false)
  const reportPhoneNewNote = useCallback((hadFocus: boolean) => { phoneNewNoteHeldFocus.current = hadFocus }, [])
  useLayoutEffect(() => {
    const held = phoneNewNoteHeldFocus.current
    phoneNewNoteHeldFocus.current = false
    if (!held || isOnePane) return
    const active = document.activeElement
    if (active === null || active === document.body) newNoteRef.current?.focus()
  })
  // The header's New note is hidden while a note replaces the heading on one pane. A list that closes
  // then cannot give its button focus, so Back, in the bar on the same screen, takes it, as when the
  // layout effect above moves focus off the heading row.
  const focusHeaderNewNoteLost = useCallback(() => {
    if (noteReplacesHeading && isOnePane) backRef.current?.focus()
    else focusHeading()
  }, [noteReplacesHeading, isOnePane, focusHeading])
  const renderNewNoteButton = (mainRef: Ref<HTMLButtonElement>, onFocusLost: () => void = focusHeading, compact = false) => (
    <NewNoteButton
      mainRef={mainRef}
      floating={isPhone}
      canCreate={canCreateNote}
      atLimitFor={atLimitFor}
      loading={isLoading}
      canWrite={canWrite}
      needsConnection={needsConnection}
      creating={creating}
      target={newNoteTarget}
      notebooks={writableNotebooks}
      defaultId={activeListId}
      offlineNoticeId={offlineNoticeId}
      onCreate={() => void handleCreate()}
      onCreateIn={(notebookId) => void handleCreate(notebookId, true)}
      onFocusLost={onFocusLost}
      compact={compact}
    />
  )

  const onePane: OnePaneBar | undefined = selectedNote ? {
    back: (
      <button
        ref={backRef}
        type="button"
        onBlur={(event) => { backHidWithFocus.current = event.currentTarget.getClientRects().length === 0 }}
        onClick={closeNote}
        aria-label={t('backToNotes')}
        className={`${NOTE_CONTROL} rounded-md text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2`}
      >
        <ArrowLeft className="h-5 w-5" />
      </button>
    ),
    backSlot: layout.backButton,
    backTop: layout.backTop,
    bar: layout.bar,
    titleRow: layout.titleRow,
    inset: layout.inset,
    previewInset: layout.previewInset,
    previewSlot: layout.previewSlot,
    phone: isOnePane,
    previewHost,
    pickerRow: layout.pickerRow,
    picker: layout.picker,
    newNoteSlot: layout.newNoteSlot,
    newNote: isOnePane ? <FocusReporter onUnmount={reportPhoneNewNote}>{renderNewNoteButton(rowCreateRef, focusBack, true)}</FocusReporter> : null,
  } : undefined

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {fingerprint && <FirstNotebookSetup fingerprint={fingerprint} />}
      {/* Always rendered, so screen readers announce the banner when it appears. While empty it
          takes back the gap it would add above the header. */}
      <div aria-live="polite" data-testid="offline-live-region" data-note-offline-details="" className="empty:-mb-3">
        {!isOnline && (
          <div
            className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span><span id={offlineNoticeId}>{t(hasOfflineCopy ? 'offlineWithCopy' : tabOnly ? 'offlineMessageTab' : 'offlineMessage')}</span>
              {webKitStorageCap && ` ${t('storageWarningOffline')}`}
            </span>
          </div>
        )}
      </div>

      {/* The title gives way first, its label going under it; the buttons wrap only when even that
          leaves no room. Spacing is tighter on phones, where Back and both parts share the row. */}
      <div ref={headingRowRef} className={`flex flex-wrap items-center justify-between gap-x-1 gap-y-2 md:gap-x-3 ${noteReplacesHeading ? layout.headingRowOpen : ''}`}>
        <div className="sr-only">
          {/* The header already shows the page name. The heading takes focus only
              from code, as the last place left when a row or button is gone. */}
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-[rgb(var(--foreground))]">
            {t('title')}
          </h2>
        </div>
        <div className={`ml-auto flex w-full min-w-0 items-center justify-end gap-1 md:gap-2 ${noteReplacesHeading ? layout.headingButtons : ''}`}>
          {!isPhone && !isAndroidBundle && !isLoading && visibleNotes.length > 0 && !(isOnePane && selectedNote) && <div
            className="relative order-[-2] mr-auto min-w-0"
            style={{ width: isOnePane ? "100%" : listPane.width - 8 }}>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchLabel')}
              spellCheck={false}
              // Not in React's attribute types yet.
              {...{ writingsuggestions: 'false' }}
              autoComplete="off"
              data-gramm="false"
              className={`w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-2 pl-9 pr-3 text-sm ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:border-transparent focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]`}
            />
          </div>}
          {selectedNote && <NoteRowSlot host={rowHost} />}
          {/* Notebooks are managed in the sidebar; while it is collapsed this reveals it.
              Hidden below md with a variant, because the size class also sets display
              and would override a plain `hidden`. */}
          {!isSidebarExpanded && (
            <button
              type="button"
              onClick={() => setSidebarExpanded(true)}
              aria-label={collectionsT('manageNotebooks')}
              className={`${NOTE_CONTROL} max-md:hidden rounded-md text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2`}
            >
              {isPhone || isAndroidBundle ? <Layers className="h-5 w-5" /> : <Folder className="h-5 w-5" />}
            </button>
          )}
          {(!isPhone || !noteReplacesHeading) && (
            <FocusReporter onUnmount={held => { headingButtonHadFocus.current = held }}>
              {renderNewNoteButton(headerCreateRef, focusHeaderNewNoteLost)}
            </FocusReporter>
          )}
          {/* Keep the title after the toolbar actions in keyboard order. Enter moves into the body. */}
          {selectedNote && <div ref={desktopTitleRef} className="relative order-[-1] ml-4 min-w-0 flex-1 empty:hidden" />}
        </div>
      </div>

      {unsynced && !noteReplacesHeading && (
        <Link href={androidNotesSettingsHref} className="mb-2 inline-flex min-h-11 items-center text-sm text-[rgb(var(--primary-text))] underline">{androidNotes('unsyncedNotes')}</Link>
      )}
      {atNoteLimit && <PremiumPrompt>{t('noteLimitPrompt')}</PremiumPrompt>}
      <div className="flex min-h-0 flex-1 gap-4">
        <div style={isOnePane ? undefined : { width: listPane.width }} className={`relative w-full shrink-0 ${layout.list} ${selectedNote ? layout.listWhileOpen : 'flex'} min-h-0 flex-col`}>
          {!isOnePane && listPane.handle}
          {/* Above every loaded state while notebooks are selected, so there is always a way back. */}
          {!isLoading && (selectedNotebooks.length > 0 || visibleNotebooks.length > 1 || filterPickerOpen) && (
            <>
              {selectedNotebooks.length > 0 && (
                <NotebookFilterLabel notebooks={selectedNotebooks} onClear={showAllNotebooks} />
              )}
              <NotebookFilterPicker
                notebooks={visibleNotebooks}
                selected={selectedNotebooks}
                defaultId={activeListId}
                open={filterPickerOpen}
                onOpenChange={setFilterPickerOpen}
                onToggle={toggleNarrowed}
                onClear={clearNarrowing}
                onFocusLost={focusHeading}
              />
            </>
          )}
          {isLoading ? (
            <NotesListSkeleton />
          ) : visibleNotes.length === 0 ? (
            <NotesEmptyState
              title={notes.length > 0 ? t('noVisibleNotes') : t('noNotesYet')}
              description={notes.length > 0 ? t('noVisibleNotesDescription') : createNeedsConnection ? t('emptyOfflineDescription') : t('emptyDescription')}
              actionLabel={t('newNote')}
              onAddNote={!isPhone && canCreateNote ? () => void handleCreate() : undefined}
            />
          ) : (
            <>
              {listedNotes.length === 0 ? (
                query.trim() ? (
                  <NotesEmptyState
                    title={t('noSearchResults')}
                    description={t('noSearchResultsDescription')}
                    actionLabel={t('newNote')}
                  />
                ) : (
                  // Nothing listed without a search: the selected notebooks hold no note.
                  <NotesEmptyState
                    title={selectedNotebooks.length === 1
                      ? t('noNotesInNotebook', { name: selectedNotebooks[0]!.name })
                      : t('noNotesInSelected')}
                    description={createNeedsConnection ? t('emptyOfflineDescription')
                      // New note names no notebook without a subscription, or with none that can take a note.
                      : !canWrite ? ''
                      : !newNoteTarget ? t('noWritableNotebook')
                      // "Here" only when the one selected notebook can take a note.
                      : selectedNotebooks.length === 1 && acceptsNewNote(selectedNotebooks[0])
                        ? t('noNotesInNotebookDescription')
                        : isPhone ? t('newNoteInNotebook', { name: newNoteTarget.name }) : t('noNotesInSelectedDescription')}
                    actionLabel={t('newNote')}
                    onAddNote={!isPhone && canCreateNote ? () => void handleCreate() : undefined}
                  />
                )
              ) : (
                <div className="min-h-0 flex-1">
                  <PullToRefresh>
                    {/* role="list" keeps the list semantics that list-style: none drops in Safari. */}
                    {/* A grid with a gap, not space-y: space-y is a sibling rule, so a row added at the top made the
                        browser restyle every row after it, which cost about 200 ms at 5,000 rows with content-visibility. */}
                    <ul ref={listRef} role="list" className="grid grid-cols-1 gap-1.5 max-md:pb-20" onKeyDown={handleListKeyDown}>
                      {listedNotes.map((note) => (
                        // content-visibility: auto skips style, layout and paint for rows outside the
                        // scroll area, while every row stays in the DOM, so the arrow, Home and End keys,
                        // focus and find-in-page reach them. A row that gets focus or a find match is shown
                        // first. The size is one row (3.75rem), remembered per row once it has been shown.
                        // Safari 18 to 25 cannot find text in a skipped row (webkit.org/b/283846), so rows are
                        // skipped only where anchor-name is supported (Safari 26, Chrome 125, Firefox 147).
                        // An older browser draws every row.
                        <li key={note.id} className="supports-[anchor-name:--a]:[content-visibility:auto] [contain-intrinsic-size:auto_3.75rem]">
                          <NoteRow
                            note={note}
                            notebook={showNotebookOnRows && note.notebookId ? notebookById.get(note.notebookId) : undefined}
                            selected={note.id === selectedId}
                            dateLabel={formatNoteDate(note.updated_at, dateFormat, timeFormat, locale)}
                            tabStop={note.id === tabStopRowId}
                            onFocus={setActiveRowId}
                            onSelect={handleRowSelect}
                            actions={rowActions}
                          />
                        </li>
                      ))}
                    </ul>
                  </PullToRefresh>
                </div>
              )}
            </>
          )}
        </div>

        <div className={`min-w-0 flex-1 max-md:pb-20 [[data-note-fit=on]_&]:pb-0 ${selectedNote ? 'flex' : layout.detailWhileClosed} min-h-0 flex-col gap-2`}>
          {/* The bar belongs to the page, so Back keeps focus when the editor is replaced. */}
          {onePane && <NoteBar onePane={onePane} titleHost={titleHost} desktopTitleRef={desktopTitleRef} />}
          {selectedNote && closingNoteIds?.includes(selectedNote.id) ? (
            <ClosingNoteView note={selectedNote} titleHost={titleHost} rowHost={isOnePane ? null : rowHost} rowHeight={rowHeight} />
          ) : selectedNote && heldTextReopen === 'running' ? (
            <ClosingNoteView note={selectedNote} status="reopeningHeldText" titleHost={titleHost} rowHost={isOnePane ? null : rowHost} rowHeight={rowHeight} />
          ) : selectedNote ? (
            <NoteEditor
              key={`${selectedNote.id}:${heldTextReopenGen}:${heldTextReopenedNotes?.[selectedNote.id] ?? 0}`}
              note={selectedNote}
              canWrite={canEditSelected}
              readOnlyReason={readOnlyReason}
              canCopy={canCopySelected}
              notebookGone={selectedNotebookGone}
              notebookReadOnly={selectedNotebookReadOnly}
              copyTargets={canWrite ? copyTargets : []}
              moveRunning={movingNoteIds.has(selectedNote.id)}
              notebooks={pickerNotebooks}
              offlineNoticeId={offlineNoticeId}
              offlineHint={t(hasOfflineCopy ? 'offlineMoveHint' : 'offlineCreateHint')}
              onePane={onePane}
              titleHost={titleHost}
              rowHost={isOnePane ? null : rowHost}
              autoFocusTitle={selectedNote.id === newNoteId}
              titleHold={titleHold?.note.id === selectedNote.id ? titleHold.hold : undefined}
              titleHeldFor={titleHold?.note.id === selectedNote.id ? titleHold.note : undefined}
              autoFocusPicker={selectedNote.id === focusPickerNoteId}
              copied={selectedNote.id === copiedNoteId}
              actionsRef={actionsRef}
              actionsFocus={actionsFocus}
              onDelete={canDeleteSelected ? () => setDeleteTarget({ id: selectedNote.id }) : undefined}
              onMove={(notebookId) => handleMove(selectedNote.id, notebookId)}
              onCopied={(copyId) => handleCopied(selectedNote.id, copyId)}
              onCopyStarted={handleCopyStarted}
            />
          ) : (
            <div className={`hidden flex-1 items-center justify-center text-sm text-[rgb(var(--muted))] ${layout.placeholder}`}>
              {t('selectNote')}
            </div>
          )}
        </div>
      </div>

      {/* In the body so it paints above the bottom nav. */}
      {deleteTarget && deleteNoteShown && typeof document !== 'undefined' && createPortal(
        <ConfirmDialog
          title={t('deleteConfirmTitle')}
          message={t('deleteConfirmMessage', { title: deleteNoteShown.title.trim() || t('untitled') })}
          confirmLabel={t('deleteNote')}
          cancelLabel={t('cancel')}
          // The message names the note: keep it out of a browser's page translation.
          messageTranslate="no"
          onConfirm={() => handleDelete(deleteNoteShown)}
          onCancel={() => setDeleteTarget(null)}
          // A row's question gives focus back to the row.
          restoreFocusTo={deleteTarget.row ? undefined : actionsFocus}
        />,
        document.body,
      )}

      {/* Outside the list column: beside an open note a narrow screen hides that column, and a
          hidden live region says nothing. */}
      <NotebookFilterStatus notebooks={selectedNotebooks} pickerOpen={filterPickerOpen} />

      {/* A choice of what the list shows closes the sheet; the sheet file is shared and unchanged. */}
      <NotebookSheetCloseContext.Provider value={closeCollectionSheet}>
        <MobileCollectionSheet
          type="notes"
          open={collectionSheetOpen}
          onClose={closeCollectionSheet}
        />
      </NotebookSheetCloseContext.Provider>
    </div>
  )
}
