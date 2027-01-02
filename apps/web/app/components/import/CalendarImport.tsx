'use client'

import { GuidePicker, useGuidePicker } from './GuidePicker'
import { isIOSStore } from '@/app/lib/ios-store'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useCallback, useEffect, useMemo, useId, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, ExternalLink, Loader2 } from 'lucide-react'
import { resolveTimeZone, parseVCalendar, parseICalDateValue } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { qualifyCalendarFile, calendarMatches, copyEvent, replaceEvent } from './calendar-matches'
import { useImportChoice } from './use-import-choice'
import type { VEvent } from '@silentsuite/core/utils/ical-parser'
import FileDropZone from './FileDropZone'
import { CollectionColorPicker } from '../CollectionColorPicker'
import ImportListSelector from './ImportListSelector'
import { MAX_IMPORT_FILE_MB, readImportText } from './read-import-text'
import GoogleImportButton from './GoogleImportButton'
import MicrosoftImportButton from './MicrosoftImportButton'
import { assignImportUids, calendarImportIdentity } from './import-identity'
import { vEventToImportEvent } from './import-mappers'
import type { GoogleCalendarImport } from '@/app/lib/google-import/importer'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { endOfWeek } from '@/app/lib/date'
import { resolveUserTimezone } from '@/app/lib/tz'
import { floatingFromDisplay } from '@/app/(app)/calendar/lib/calendar-grid-events'
import { canWriteCollection } from '@/app/lib/collection-access'
import { isConnectedId } from '@/app/lib/connected-calendar-id'
import { selectManagedBirthdayCalendarIds, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { DEFAULT_CALENDAR_COLORS, useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useManagedBirthdayCalendarIds } from '@/app/lib/birthday-calendar/session'
import { useLocale, useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { currentUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { shownCalendars, useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import type { ImportIncompleteError } from '@/app/lib/import-outcome'
import { type ImportFacts, importOutcome, startImportReport } from '@/app/lib/import-report'

function isImportIncomplete(err: unknown): err is ImportIncompleteError {
  return err instanceof Error && err.name === 'ImportIncompleteError'
}

/**
 * Only acknowledged events count as imported; an unconfirmed one may still exist remotely.
 * A calendar whose creation failed may also exist remotely, so it is never called absent.
 */
function incompleteImportMessage(f: Forms, saved: number, unsaved: number, uncertain: boolean, unconfirmedCalendar: string | null, refusal?: ImportFacts['calendarRefusal']): string {
  if (refusal && refusal !== 'uncertain') return f(refusal === 'plan' ? 'eventsPlanLimit' : 'eventsRefused', { saved, unsaved, total: saved + unsaved })
  const message = f(uncertain ? 'eventsUncertain' : saved === 0 ? 'eventsNone' : 'eventsPartial', { saved, unsaved, total: saved + unsaved })
  return unconfirmedCalendar ? `${message} ${f('calendarUnconfirmed', { name: unconfirmedCalendar })}` : message
}

/** The calendar opens on today. Go to the first imported event if all of them are later than this week. */
function showFirstEvent(events: VEvent[]) {
  const { firstDayOfWeek, defaultTimezone } = usePreferencesStore.getState()
  const timeZone = resolveUserTimezone(defaultTimezone)
  const first = events.map(event => vEventToImportEvent(event, '')).map(event => event.allDay
    ? event.startDate : floatingFromDisplay(event.startDate, timeZone)).reduce((a, b) => b < a ? b : a)
  if (first > endOfWeek(new Date(), firstDayOfWeek)) useCalendarStore.getState().setCurrentDate(first)
}

type Forms = ReturnType<typeof useTranslations<'ImportForms'>>

interface CalendarImportProps {
  onImportComplete: (count: number) => void
  onDestination?: (id: string) => void
  heading?: string
  guided?: boolean
  source?: 'file' | 'account'
}

interface CalendarImportGroup {
  id: string
  fileName: string
  name: string
  color: string
  events: VEvent[]
  /** The calendar already created for this file, reused by a retry instead of creating another. */
  calendarId?: string
  /** The provider this calendar was read from, rather than a file. */
  provider?: ImportProviderLabel
}

type ImportProviderLabel = 'Google' | 'Microsoft'

type ImportMode = 'single' | 'separate'

const PLATFORM_INSTRUCTIONS = [
  {
    name: 'Google Calendar',
    steps: 'google',
    link: 'https://calendar.google.com/calendar/u/0/r/settings/export?pli=1',
  },
  {
    name: 'Apple Calendar',
    steps: 'apple',
    link: undefined,
  },
  {
    name: 'Outlook',
    steps: 'outlook',
    link: undefined,
  },
  {
    name: 'other',
    steps: 'otherCalendar',
    link: undefined,
  },
] as const

function formatEventPreviewDate(f: Forms, locale: string, dtstart: string, tzid?: string): string {
  if (!dtstart) return ''
  // All-day: YYYYMMDD
  if (/^\d{8}$/.test(dtstart)) {
    const y = dtstart.slice(0, 4)
    const m = dtstart.slice(4, 6)
    const d = dtstart.slice(6, 8)
    return `${y}-${m}-${d}`
  }
  // Timed: convert via parseICalDateValue so TZID is honoured
  try {
    const { date } = parseICalDateValue(dtstart, tzid)
    if (!Number.isFinite(date.getTime())) return dtstart
    const zone = tzid ? resolveTimeZone(tzid) : undefined
    return date.toLocaleString(locale === 'en' ? undefined : locale, {
      ...(tzid && !zone ? { timeZone: 'UTC' } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }) + (tzid && !zone ? f('zoneApproximation') : '')
  } catch {
    return dtstart
  }
}

function stripIcsExtension(fileName: string, fallback: string): string {
  return fileName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || fallback
}

function unescapeICalText(value: string): string {
  return value
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim()
}

function inferCalendarName(fileName: string, text: string, fallback: string): string {
  const unfolded = text.replace(/\r?\n[ \t]/g, '')
  const match = unfolded.match(/^X-WR-CALNAME(?:;[^:]*)?:(.+)$/im)
  const name = match?.[1] ? unescapeICalText(match[1]) : stripIcsExtension(fileName, fallback)
  return name || stripIcsExtension(fileName, fallback)
}

export default function CalendarImport({ guided = false, ...props }: CalendarImportProps) {
  return guided ? <GuidePicker><GuidedImport {...props} /></GuidePicker> : <ImportForm {...props} />
}

function ownedTarget(calendar: { id: string; accessLevel?: number }) {
  return calendar.accessLevel === 1 && !!calendar.id && calendar.id !== 'default' && calendar.id !== 'all'
    && !isConnectedId(calendar.id)
}

function stillOwned(id: string) {
  const state = useEtebaseStore.getState()
  const managed = selectManagedBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), state.accountFingerprint)
  return !managed.includes(id) && shownCalendars().some(calendar => calendar.id === id && ownedTarget(calendar))
    && state.collections.calendar.some(collection => collection.uid === id && collection.accessLevel === 1)
}

// Free may also show writable shared calendars. Only use the owner's confirmed editable one.
export function guideDestination() {
  const account = useAuthStore.getState()
  if (!account.user || !account.canWrite()) return null
  if (isSelfHosted || account.user?.id === 'self-hosted') return undefined
  if (account.subscriptionStatus === 'billing_unavailable') return null
  if (account.hostedPlan === 'premium' || (account.hostedPlan == null && account.legacyPlanConfirmed)) return undefined
  const usage = currentUsage()
  if (account.hostedPlan !== 'free' || !usage || usage.storagePercent === null) return null
  const eligible = shownCalendars().filter(calendar => ownedTarget(calendar)
    && usage.ownedCollections.includes(calendar.id) && usage.editableCollections.includes(calendar.id)
    && !usage.incomingCollections.includes(calendar.id))
  return eligible.length === 1 ? eligible[0]!.id : null
}

function GuidedImport(props: CalendarImportProps) {
  const t = useTranslations('GuideChoice')
  const calendars = useShownCalendars()
  const owner = useAuthStore(s => s.user?.id)
  useAuthStore(s => s.hostedPlan)
  useAuthStore(s => s.legacyPlanConfirmed)
  useAuthStore(s => s.subscriptionStatus)
  useAuthStore(s => s.canWrite())
  useFreeSelection(s => s.usage)
  const destination = guideDestination()
  if (destination === null) return <p role="status">{t('unavailable')}</p>
  return <ImportForm {...props} guided t={t} key={JSON.stringify([getAccountEpoch(), owner, destination])}
    owner={owner} fixedId={destination}
    destinationName={calendars.find(calendar => calendar.id === destination)?.name} />
}

function ImportForm({ source, onImportComplete, onDestination, heading, guided, owner, fixedId, destinationName, t }: CalendarImportProps & {
  owner?: string
  t?: ReturnType<typeof useTranslations<'GuideChoice'>>
  fixedId?: string
  destinationName?: string
}) {
  const picker = useGuidePicker()
  const text = useTranslations('GuidePicker')
  const f = useTranslations('ImportForms')
  const errors = useTranslations('ImportErrors')
  const locale = useLocale()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [sources, setSources] = useState<CalendarImportGroup[]>([])
  // A sibling file can use the same event UID in its own new calendar.
  const createdForSelection = useRef(new Set<string>())
  const [only, setOnly] = useState('')
  const choiceName = useId()
  const groups = useMemo(() => fixedId && only && sources.length > 1
    ? sources.filter(source => source.id === only) : sources, [sources, fixedId, only])
  const [requestedMode, setImportMode] = useState<ImportMode>('single')
  const importMode = fixedId ? 'single' : requestedMode
  const [error, setError] = useState<string | null>(null)
  // The message of a save that failed: only that message, not a file or choice problem, offers a report.
  const [failedSave, setFailedSave] = useState<string | null>(null)
  const failSave = useCallback((message: string) => {
    setError(message)
    setFailedSave(message)
  }, [])
  const [todoWarning, setTodoWarning] = useState<string | null>(null)
  const [providerNotice, setProviderNotice] = useState<string | null>(null)
  const { ask, dialog } = useImportChoice('events')
  const [epoch] = useState(getAccountEpoch)
  const [isImporting, setIsImporting] = useState(false)
  const [importedCount, setImportedCount] = useState<number | null>(null)
  const [openAccordion, setOpenAccordion] = useState<string | null>(null)
  const importEvents = useCalendarStore((s) => s.importEvents)
  const listedCalendars = useShownCalendars()
  const managedCalendarIds = useManagedBirthdayCalendarIds()
  // A managed Birthdays calendar is generated from contacts and is never an import target.
  const calendars = useMemo(
    () => listedCalendars.filter((calendar) => !managedCalendarIds.includes(calendar.id)
      && (!guided || (fixedId ? calendar.id === fixedId : ownedTarget(calendar)))),
    [listedCalendars, managedCalendarIds, guided, fixedId],
  )
  const defaultCalendarId = useCalendarListStore((s) => s.defaultCalendarId)
  const [chosenId, setSelectedCalendarId] = useState(defaultCalendarId)
  const selectedCalendarId = fixedId ?? chosenId
  const createCollection = useEtebaseStore((s) => s.createCollection)

  const totalEvents = useMemo(
    () => groups.reduce((sum, group) => sum + group.events.length, 0),
    [groups],
  )
  const previewEvents = useMemo(
    () => groups.flatMap((group) => group.events.map((event) => ({ event, group }))),
    [groups],
  )

  useEffect(() => {
    if (fixedId) return
    if (calendars.length === 0) {
      // No eligible calendar: never keep a managed (or vanished) default selected.
      if (selectedCalendarId !== '') setSelectedCalendarId('')
      return
    }
    // A saved default that is not offered falls back to the first calendar this account can write to.
    const fallbackId = calendars.some((cal) => cal.id === defaultCalendarId)
      ? defaultCalendarId
      : (calendars.find(canWriteCollection) ?? calendars[0]!).id
    if (!calendars.some((cal) => cal.id === selectedCalendarId)) {
      setSelectedCalendarId(fallbackId)
    }
  }, [calendars, defaultCalendarId, selectedCalendarId, fixedId])

  const handleFiles = useCallback(async (files: File[]) => {
    setError(null)
    createdForSelection.current.clear()
    setSources([])
    setImportedCount(null)
    setTodoWarning(null)
    setProviderNotice(null)

    try {
      const parsedGroups: CalendarImportGroup[] = []
      const usedColors = new Set(calendars.map((calendar) => calendar.color))
      let todoCount = 0

      for (const [index, file] of files.entries()) {
        if (file.size > MAX_IMPORT_FILE_MB * 1024 * 1024) {
          setError(f('tooLarge', { size: MAX_IMPORT_FILE_MB }))
          return
        }
        const text = await readImportText(file)
        const parsed = await assignImportUids(parseVCalendar(text, { keepMissingUid: true }).map((event) => ({
          item: event,
          text: calendarImportIdentity(event),
        })))
        const todoMatches = text.match(/BEGIN:VTODO/gi)
        if (todoMatches) todoCount += todoMatches.length
        if (parsed.length === 0) continue

        const color = DEFAULT_CALENDAR_COLORS.find((candidate) => !usedColors.has(candidate))
          ?? DEFAULT_CALENDAR_COLORS[(calendars.length + index) % DEFAULT_CALENDAR_COLORS.length]
          ?? '#10b981'
        usedColors.add(color)
        const name = inferCalendarName(file.name, text, f('importedCalendar'))
        parsedGroups.push({
          id: `${file.name}-${file.lastModified}-${index}`,
          fileName: file.name,
          name,
          color,
          events: guided ? await qualifyCalendarFile(parsed, file.name, name) : parsed,
        })
      }

      if (todoCount > 0) {
        setTodoWarning(f('todos', { count: todoCount }))
      }
      if (parsedGroups.length === 0 && todoCount === 0) {
        setError(f('noEvents'))
        return
      }
      setImportMode(parsedGroups.length > 1 ? 'separate' : 'single')
      setOnly('')
      setSources(parsedGroups)
    } catch {
      setError(f('badFile', { type: '.ics' }))
    }
  }, [calendars, guided, f])

  const handleProviderLoaded = useCallback((provider: ImportProviderLabel, result: GoogleCalendarImport) => {
    setError(null)
    setImportedCount(null)
    setTodoWarning(null)
    const usedColors = new Set(calendars.map((calendar) => calendar.color))
    const loaded: CalendarImportGroup[] = result.calendars.map((source, index) => {
      const color = source.color
        ?? DEFAULT_CALENDAR_COLORS.find((candidate) => !usedColors.has(candidate))
        ?? DEFAULT_CALENDAR_COLORS[(calendars.length + index) % DEFAULT_CALENDAR_COLORS.length]
        ?? '#10b981'
      usedColors.add(color)
      return { id: `${provider.toLowerCase()}-${index}`, fileName: `${provider} Calendar`, name: source.name, color, events: source.units, provider }
    })
    const notes: string[] = []
    if (result.unreadable > 0) notes.push(f('unreadableEntries', { count: result.unreadable, provider }))
    if (loaded.length === 0) notes.unshift(f('nothingNew', { provider }))
    setProviderNotice(notes.length > 0 ? notes.join(' ') : null)
    setImportMode(loaded.length > 1 ? 'separate' : 'single')
    setOnly('')
    createdForSelection.current.clear()
    setSources(loaded)
  }, [calendars, f])

  const updateGroup = useCallback((id: string, updates: Partial<Pick<CalendarImportGroup, 'name' | 'color'>>) => {
    setSources((current) => current.map((group) => group.id === id ? { ...group, ...updates } : group))
  }, [])

  const handleImport = useCallback(async () => {
    const current = () => isCurrentAccountEpoch(epoch) && (!guided || (mounted.current
      && useAuthStore.getState().user?.id === owner && guideDestination() === fixedId))
    const guard = (id: string) => guided ? () => current() && stillOwned(id) : undefined
    let destination: string | undefined
    const complete = (count: number) => {
      if (!current()) return
      if (destination) onDestination?.(destination)
      if (guided) showFirstEvent(groups.flatMap(group => group.events))
      onImportComplete(count)
    }
    if (totalEvents === 0 || !current()) return
    setIsImporting(true)
    setError(null)
    // One report row for the whole action, whatever the number of files and calendars.
    const report = startImportReport('calendar')
    const showSkipped = (skipped: number) => {
      if (skipped > 0) setProviderNotice(f('skippedEvents', { count: skipped }))
    }
    try {
      const single = importMode === 'single' ? selectedCalendarId : undefined
      if (single === '' || (guided && single && !calendars.some(calendar => calendar.id === single))) {
        setError(f('chooseCalendar'))
        return
      }
      const destinations = new Map(calendars.filter(canWriteCollection).map(calendar => [calendar.id, calendar.name]))
      const priorCalendars = [...destinations.keys()].filter(id => !createdForSelection.current.has(id))
      const reconciliation = await calendarMatches(groups, single, priorCalendars, report.facts)
      if (!current()) return
      if (!reconciliation) {
        report.finish('not_saved')
        failSave(errors('reconcileFailed'))
        return
      }
      const { matches, qualified } = reconciliation
      // Separate calendars have no single destination. Name the original
      // calendars before asking permission to replace any events in them.
      const names = new Set<string>()
      if (!single) for (const original of matches.values()) {
        const name = original?.calendarId && destinations.get(original.calendarId)
        if (name) names.add(name)
      }
      const detail = names.size ? text('targets', { names: [...names].join(', ') }) : undefined
      const notice = reconciliation.changed ? t?.('changed', { count: reconciliation.changed }) : undefined
      const choice = matches.size ? await ask(matches.size, detail, notice) : 'skip'
      if (!choice || !current()) return
      const remainingGroups = () => groups.map(group => ({
        ...group, events: group.events.filter(event => !matches.has(event)).map(event => qualified.get(event) ?? event),
      })).filter(group => group.events.length > 0)
      let updated = 0
      if (choice === 'update') {
        const state = useEtebaseStore.getState()
        const seen = new Set<string>()
        for (const [event, original] of matches) {
          const target = single ?? groups.find(group => group.events.includes(event))?.calendarId ?? original?.calendarId
          if (!original || seen.has(original.id) || !target || !destinations.has(target) ||
              state.resolveCollectionUid('calendar', target) !== state.resolveCollectionUid('calendar', original.calendarId)) {
            report.finish('not_saved')
            failSave(f('needOriginals'))
            return
          }
          seen.add(original.id)
        }
        const done = new Set<VEvent>()
        for (const [event, original] of matches) {
          if (!current() || (guided && !stillOwned(original!.calendarId!))) return
          if (!await replaceEvent(event, original!).catch(() => false)) {
            setSources(groups.map(group => ({ ...group, events: group.events.filter(item => !done.has(item)) }))
              .filter(group => group.events.length > 0))
            report.finish(importOutcome(updated, totalEvents - updated, true))
            failSave(incompleteImportMessage(f, updated, totalEvents - updated, true, null))
            return
          }
          done.add(event)
          destination ??= original!.calendarId
          updated++
        }
      }
      if (!current()) return
      const importGroups = choice === 'add' ? groups.map(group => ({
        ...group, events: group.events.map(event => matches.has(event) ? copyEvent(event) : qualified.get(event) ?? event),
      })) : remainingGroups()
      if (choice === 'skip') showSkipped(matches.size)
      if (importGroups.length === 0) {
        report.finish('saved')
        setSources([])
        if (updated) {
          setImportedCount(updated)
          complete(updated)
        } else if (groups.some(group => group.provider)) setProviderNotice(f('allThere'))
        return
      }
      if (updated) setSources(importGroups)
      if (importMode === 'separate') {
        // One calendar per file, even when a retry leaves a single file. Files are imported in
        // order; an uncertain save stops later files. Definite per-event rejections stay
        // listed for retry while the other files continue with their assigned calendars.
        let saved = updated
        let unsaved = 0
        let uncertain = false
        let unconfirmedCalendar: string | null = null
        let genericFailure = false
        const remaining: CalendarImportGroup[] = []
        for (const group of importGroups) {
          if (unconfirmedCalendar || uncertain || genericFailure) {
            remaining.push(group)
            unsaved += group.events.length
            continue
          }
          if (!current()) return
          const calendarName = group.name.trim() || stripIcsExtension(group.fileName, f('importedCalendar'))
          const calendarId = group.calendarId ?? await createCollection('calendar', calendarName, group.color) ?? undefined
          if (!calendarId) {
            // Nothing of this file was sent, but the calendar itself may exist remotely.
            unconfirmedCalendar = calendarName
            remaining.push(group)
            unsaved += group.events.length
            continue
          }
          if (!current()) return
          destination ??= calendarId
          createdForSelection.current.add(calendarId)
          const events = group.events
          try {
            saved += await importEvents(events.map((event) => vEventToImportEvent(event, calendarId)), report.facts, guard(calendarId))
          } catch (err) {
            if (isImportIncomplete(err)) {
              const unsavedPositions = new Set(err.unsaved)
              saved += err.saved
              unsaved += err.unsaved.length
              uncertain = uncertain || err.uncertain
              remaining.push({ ...group, calendarId, events: events.filter((_, position) => unsavedPositions.has(position)) })
            } else {
              genericFailure = true
              unsaved += events.length
              remaining.push({ ...group, calendarId, events })
            }
          }
        }
        // An unexpected error before anything was saved stays unrecorded, as a refused import does.
        if (!genericFailure || saved > 0) report.finish(importOutcome(saved, unsaved, uncertain))
        if (remaining.length === 0) {
          if (saved === 0) {
            setSources([])
            return
          }
          setImportedCount(saved)
          complete(saved)
          return
        }
        setSources(remaining)
        failSave(genericFailure
          ? f('eventsFailed')
          : incompleteImportMessage(f, saved, unsaved, uncertain, unconfirmedCalendar, report.facts.calendarRefusal))
        return
      }

      try {
        const allEvents = importGroups.flatMap(group => group.events)
        const count = updated + await importEvents(allEvents.map((event) => vEventToImportEvent(event, selectedCalendarId)), report.facts, guard(selectedCalendarId))
        report.finish('saved')
        setImportedCount(count)
        destination = selectedCalendarId
        complete(count)
      } catch (err) {
        if (!isImportIncomplete(err)) throw err
        report.finish(importOutcome(updated + err.saved, err.unsaved.length, err.uncertain))
        // Keep only the original events that were not acknowledged, in their own files.
        const unsavedPositions = new Set(err.unsaved)
        let position = 0
        const remaining = importGroups
          .map((group) => ({ ...group, events: group.events.filter(() => unsavedPositions.has(position++)) }))
          .filter((group) => group.events.length > 0)
        setSources(remaining)
        failSave(incompleteImportMessage(f, updated + err.saved, err.unsaved.length, err.uncertain, null, report.facts.calendarRefusal))
      }
    } catch {
      failSave(f('eventsFailed'))
    } finally {
      setIsImporting(false)
    }
  }, [ask, t, calendars, epoch, guided, owner, fixedId, createCollection, groups, importEvents, importMode, onDestination, onImportComplete, selectedCalendarId, totalEvents, failSave, text, f, errors])

  const handleCreateCalendar = useCallback(async (name: string, color: string) => {
    if (guided && (!isCurrentAccountEpoch(epoch) || useAuthStore.getState().user?.id !== owner || guideDestination() !== undefined)) return
    const uid = await createCollection('calendar', name, color)
    if (uid) setSelectedCalendarId(uid)
  }, [createCollection, guided, epoch, owner])

  const handleCancel = useCallback(() => {
    setSources([])
    setError(null)
    setImportedCount(null)
    setProviderNotice(null)
  }, [])

  return (
    <div className="space-y-4">
      {dialog}
      {heading && (
        <h2 className="text-lg font-semibold leading-tight text-[rgb(var(--foreground))]">
          {heading}
        </h2>
      )}
      {/* Platform instructions */}
      {!guided && !isIOSStore && <div className="space-y-1 rounded-lg bg-[rgb(var(--surface))]/50 p-1">
        {PLATFORM_INSTRUCTIONS.map((platform) => (
          <div key={platform.name}>
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(openAccordion === platform.name ? null : platform.name)
              }
              className="flex w-full items-center justify-between rounded-md px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))]/50"
            >
              <span>{platform.name === 'other' ? f('other') : platform.name}</span>
              <ChevronDown
                className={`h-4 w-4 text-[rgb(var(--muted))] transition-transform ${
                  openAccordion === platform.name ? 'rotate-180' : ''
                }`}
              />
            </button>
            {openAccordion === platform.name && (
              <div className="px-3 pb-2">
                <p className="text-xs text-[rgb(var(--muted))]">{f(platform.steps)}</p>
                {platform.link && (
                  <a
                    href={platform.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 inline-flex items-center gap-1 text-xs text-emerald-500 hover:text-emerald-400 transition-colors"
                  >
                    {f('exportPage')}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}
          </div>
        ))}
      </div>}

      {/* A lone file left by a one-per-file retry keeps its own destination, so the selector stays hidden for it. */}
      {fixedId ? (
        <p className="break-words text-sm">{t?.('into', { name: destinationName ?? '' })}</p>
      ) : (importMode === 'single' || groups.length === 0) && (
        <ImportListSelector
          lists={calendars}
          selectedId={selectedCalendarId}
          onSelect={setSelectedCalendarId}
          onCreateNew={handleCreateCalendar}
          kind="calendar"
        />
      )}

      {source !== 'account' && <FileDropZone accept=".ics" onFiles={handleFiles} disabled={isImporting} />}

      {source !== 'file' && !isIOSStore && <GoogleImportButton kind="calendar" disabled={isImporting} onLoaded={(result) => handleProviderLoaded('Google', result)} onError={setError} />}

      {source !== 'file' && !isIOSStore && <MicrosoftImportButton kind="calendar" disabled={isImporting} onLoaded={(result) => handleProviderLoaded('Microsoft', result)} onError={setError} />}

      {providerNotice && (
        <p className="rounded-md bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--muted))]">{providerNotice}</p>
      )}

      {error && (
        <div>
          <p className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>
          {error === failedSave && <ReportFailureLink code="import_failed" newTab />}
        </div>
      )}

      {todoWarning && (
        <p className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-400">{todoWarning}</p>
      )}

      {importedCount !== null && (
        <div className="flex flex-col items-center gap-3 rounded-lg bg-[rgb(var(--success))]/10 p-6">
          <CheckCircle2 className="h-10 w-10 text-[rgb(var(--success-text))]" />
          <p className="text-sm font-medium text-[rgb(var(--success-text))]">
            {text('eventsDone', { count: importedCount })}
          </p>
        </div>
      )}

      {totalEvents > 0 && importedCount === null && (
        <div className="space-y-4">
          <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))]/50 p-3">
            <div>
              <p className="text-sm font-medium text-[rgb(var(--foreground))]">
                {picker ? picker('eventsFound', { count: totalEvents }) : f('foundIn', {
                  count: totalEvents, sources: groups.length,
                  provider: groups[0]?.provider && groups.every((group) => group.provider === groups[0]!.provider)
                    ? groups[0].provider.toLowerCase() : 'file',
                })}
              </p>
              {!guided && <p className="mt-1 text-xs text-[rgb(var(--muted))]">
                {f('reviewDestination')}
              </p>}
            </div>

            {fixedId && sources.length > 1 && (
              <fieldset disabled={isImporting} className="min-w-0 space-y-2 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" name={choiceName} checked={!only} onChange={() => setOnly('')} />
                  {t?.('all')}
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name={choiceName} checked={!!only} onChange={() => setOnly(sources[0]!.id)} />
                  {t?.('one')}
                </label>
                {only && (
                  <select aria-label={t?.('source')} value={only} onChange={event => setOnly(event.target.value)}
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-2">
                    {sources.map((source, index) => (
                      <option key={source.id} value={source.id}>
                        {index + 1}. {source.name}{source.provider ? '' : ' (' + source.fileName + ')'}
                      </option>
                    ))}
                  </select>
                )}
              </fieldset>
            )}

            {!fixedId && groups.length > 1 && (
              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setImportMode('separate')}
                  className={`rounded-lg border px-3 py-2 text-left text-sm transition-colors ${
                    importMode === 'separate'
                      ? 'border-emerald-500 bg-emerald-600/10 text-[rgb(var(--foreground))]'
                      : 'border-[rgb(var(--border))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
                  }`}
                >
                  <span className="block font-medium">{picker ? picker('separate') : f('perFile')}</span>
                  {!guided && <span className="mt-0.5 block text-xs opacity-80">{f('separateHint')}</span>}
                </button>
                <button
                  type="button"
                  onClick={() => setImportMode('single')}
                  className={`rounded-lg border px-3 py-2 text-left text-sm transition-colors ${
                    importMode === 'single'
                      ? 'border-emerald-500 bg-emerald-600/10 text-[rgb(var(--foreground))]'
                      : 'border-[rgb(var(--border))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
                  }`}
                >
                  <span className="block font-medium">{text('single')}</span>
                  {!guided && <span className="mt-0.5 block text-xs opacity-80">{f('singleHint')}</span>}
                </button>
              </div>
            )}

            {importMode === 'separate' && groups.length > 1 ? (
              <div className="space-y-2">
                {groups.map((group) => (
                  <div key={group.id} className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-3">
                    <div className="space-y-2">
                      <div className="space-y-1">
                        <input
                          type="text"
                          value={group.name}
                          onChange={(event) => updateGroup(group.id, { name: event.target.value })}
                          aria-label={text('nameFor', { name: group.fileName })}
                          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <p className="truncate text-xs text-[rgb(var(--muted))]">
                          {group.fileName} {'->'} {text('events', { count: group.events.length })}
                        </p>
                      </div>
                      <CollectionColorPicker
                        value={group.color}
                        onChange={color => updateGroup(group.id, { color })}
                        label={text('colorFor', { name: group.name })}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="max-h-60 space-y-1 overflow-y-auto rounded-lg bg-[rgb(var(--background))]/70 p-2">
                {previewEvents.slice(0, 10).map(({ event, group }, i) => (
                  <div key={`${group.id}-${i}`} className="rounded-md px-3 py-2 text-sm hover:bg-[rgb(var(--surface))]">
                    <p className="text-[rgb(var(--foreground))]">{event.summary || (picker ? picker('noTitle') : f('untitledEvent'))}</p>
                    {event.importError && <p className="text-sm text-red-600 dark:text-red-400">{f('invalidEvent')}</p>}
                    <p className="text-xs text-[rgb(var(--muted))]">
                      {formatEventPreviewDate(f, locale, event.dtstart, event.dtstartParams?.['TZID'])}
                      {groups.length > 1 ? ` - ${guided && group.provider ? group.name : group.fileName}` : ''}
                    </p>
                  </div>
                ))}
                {totalEvents > 10 && (
                  <p className="px-3 py-2 text-xs text-[rgb(var(--muted))]">
                    {text('more', { count: totalEvents - 10 })}
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleImport}
              disabled={isImporting}
              className="inline-flex items-center gap-2 rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[rgb(var(--primary-strong-hover))] disabled:opacity-50"
            >
              {isImporting && <Loader2 className="h-4 w-4 animate-spin" />}
              {isImporting
                ? text('busy')
                : importMode === 'separate' && groups.length > 1
                  ? text('calendars', { count: groups.length })
                  : text('eventsImport', { count: totalEvents })}
            </button>
            <button
              type="button"
              onClick={handleCancel}
              disabled={isImporting}
              className="text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] disabled:opacity-50"
            >
              {text('cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
