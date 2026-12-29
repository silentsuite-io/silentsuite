export interface ScheduleXDayBoundariesExternal {
  start: string
  end: string
}

export interface ScheduleXDayBoundariesInternal {
  start: number
  end: number
}

export interface ScheduleXWeekLayout {
  startHour: number
  endHour: number
  gridHeight: number
}

export interface RequiredTimedHourBounds {
  startHour: number
  endHour: number
}

const DEFAULT_WEEK_HOUR_HEIGHT = 64
const MIN_WEEK_HOUR_HEIGHT = 48
const MAX_WEEK_HOUR_HEIGHT = 72
const MIN_WEEK_VISIBLE_HOURS = 12
const HOURS_PER_DAY = 24

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function expandDayWindow(startHour: number, endHour: number, targetHours: number): { startHour: number; endHour: number } {
  const visibleHours = Math.max(1, endHour - startHour)
  const extraHours = Math.max(0, targetHours - visibleHours)
  let start = startHour - Math.floor(extraHours / 2)
  let end = endHour + Math.ceil(extraHours / 2)

  if (start < 0) {
    end = Math.min(HOURS_PER_DAY, end - start)
    start = 0
  }

  if (end > HOURS_PER_DAY) {
    start = Math.max(0, start - (end - HOURS_PER_DAY))
    end = HOURS_PER_DAY
  }

  return { startHour: start, endHour: end }
}

export function formatDayBoundary(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

export function hourToScheduleXTimePoint(hour: number): number {
  return hour * 100
}

export function toScheduleXDayBoundariesExternal(
  startHour: number,
  endHour: number,
): ScheduleXDayBoundariesExternal {
  return {
    start: formatDayBoundary(startHour),
    end: formatDayBoundary(endHour),
  }
}

export function toScheduleXDayBoundariesInternal(
  startHour: number,
  endHour: number,
): ScheduleXDayBoundariesInternal {
  return {
    start: hourToScheduleXTimePoint(startHour),
    end: hourToScheduleXTimePoint(endHour),
  }
}

/**
 * Week rows a month grid needs for the given first day of week
 * (Schedule-X numbering: Monday = 1, Sunday = 7). August 2026 needs six
 * rows from a Monday start; February 2027 needs four.
 */
export function getMonthWeekCount(date: Date, firstDayOfWeek = 1): number {
  const year = date.getFullYear()
  const month = date.getMonth()
  const firstWeekday = new Date(year, month, 1).getDay() // 0 = Sunday
  const firstDay = firstDayOfWeek === 7 ? 0 : 1
  const leadingDays = (firstWeekday - firstDay + 7) % 7
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  return Math.ceil((leadingDays + daysInMonth) / 7)
}

/**
 * Month chips shown per day, from the height each week row actually gets.
 * A six-week month on a 1280x720 laptop leaves roughly 580px for the grid,
 * about 97px per row: three compact chips fit under the date header, four
 * would clip. Five- and four-week months get taller rows in the same pane
 * and keep four. The "+n more" affordance overlays the cell corner, so it
 * never needs a row of its own. An unmeasured pane keeps four.
 */
/**
 * First-row content heights, measured in the browser from globals.css.
 * The first week row is the tallest case because it carries the weekday
 * names above the date. Compact: 2px padding, 27px header, then chips on
 * a 19px pitch. Regular: 6px padding, 49px header, chips on a 26px pitch.
 * Every density and chip-count decision below is derived from these, so
 * the invariant holds at any pane height: the chips shown always fit
 * inside their row, with margin, instead of spilling into the next row.
 */
export const MONTH_COMPACT_FIRST_ROW_BASE_PX = 31
export const MONTH_COMPACT_CHIP_PITCH_PX = 19
export const MONTH_REGULAR_FIRST_ROW_BASE_PX = 61
export const MONTH_REGULAR_CHIP_PITCH_PX = 26
/** Margin kept below the last chip so font rendering differences cannot spill. */
export const MONTH_ROW_SAFETY_MARGIN_PX = 8

export function getMonthEventsPerDay(availableHeight = 0, weekCount = 6, maxEvents = 4, fontScale = 1): number {
  if (availableHeight <= 0 || weekCount <= 0) return maxEvents
  const rowHeight = availableHeight / weekCount
  // Compact density applies whenever rows are short, so chip count follows
  // compact content: n chips need base + n pitches + the safety margin, at
  // every count. The margin also covers the taller today header in the
  // first row, so no busy day can spill at a threshold height.
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1
  const fits = [4, 3, 2, 1].find(
    (n) =>
      rowHeight >=
      (MONTH_COMPACT_FIRST_ROW_BASE_PX + n * MONTH_COMPACT_CHIP_PITCH_PX) * scale +
        MONTH_ROW_SAFETY_MARGIN_PX,
  )
  // Always keep one event visible. When even one chip is taller than the
  // pane share, globals.css gives compact rows a font-scaled minimum
  // height and the month scrolls instead of hiding every event.
  return Math.min(Math.max(fits ?? 1, 1), maxEvents)
}

/**
 * Month density from the height each week row gets. The first row also
 * carries the weekday names above the date, so regular density needs room
 * for those plus four full-size chips: measured in the browser, that
 * first-row content is about 153px tall, and switching out of compact at
 * a 153px row left no margin, so the fourth chip spilled into the next
 * row (September 1, 2026 at 1280x960). Compact density keeps the smaller
 * header and chips until the row clears that content with room to spare.
 */
export function getMonthDensity(availableHeight = 0, weekCount = 6, fontScale = 1): 'compact' | undefined {
  if (availableHeight <= 0 || weekCount <= 0) return undefined
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1
  const regularFourChipRow =
    (MONTH_REGULAR_FIRST_ROW_BASE_PX + 4 * MONTH_REGULAR_CHIP_PITCH_PX) * scale +
    MONTH_ROW_SAFETY_MARGIN_PX
  return availableHeight / weekCount < regularFourChipRow ? 'compact' : undefined
}

/**
 * Compact visual label for the month "+n more" button. Schedule-X renders
 * the full translation ("+ 4 more", "+ 4 weitere"), which is wide enough
 * to cover the date when the sidebar narrows the cells. The button keeps
 * its full aria-label for screen readers; only the visible text shrinks.
 * Returns null when there is no count to compact.
 */
interface CompactMoreEventsButton {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  childNodes: ArrayLike<{ nodeType: number; nodeValue: string | null }>
  textContent: string | null
}

// Schedule-X counts occupied slots below the cutoff for the button text.
// Its aria-label subtracts the cutoff from the total, undercounting when
// overlapping multi-day events leave empty slots above the cutoff.
export function syncCompactMoreEventsLabel(button: CompactMoreEventsButton): void {
  const compact = getCompactMoreEventsLabel(button.textContent || '')
  if (!compact) return
  const label = button.getAttribute('aria-label')
  if (label) {
    // All supported translations (en, de, it) put the count before the date.
    const corrected = label.replace(/-?\p{Nd}+/u, compact.slice(1))
    if (label !== corrected) button.setAttribute('aria-label', corrected)
    if (button.getAttribute('title') !== corrected) button.setAttribute('title', corrected)
  }
  // Preserve the text node that Schedule-X updates on edits and resizes.
  const textNode = Array.from(button.childNodes).find((node) => node.nodeType === 3)
  if (textNode) {
    if (textNode.nodeValue !== compact) textNode.nodeValue = compact
  } else if (button.textContent !== compact) {
    button.textContent = compact
  }
}

export function getCompactMoreEventsLabel(text: string): string | null {
  // Localized counts use localized digits (Bengali, Arabic-Indic, and so
  // on), sometimes with grouping separators. Keep the digits as rendered.
  const match = text.match(/\p{Nd}(?:[\p{Nd},.\u00a0\u202f']*\p{Nd})?/u)
  return match ? `+${match[0]}` : null
}

export function getScheduleXWeekLayout(
  startHour: number,
  endHour: number,
  availableHeight = 0,
  requiredBounds?: RequiredTimedHourBounds,
): ScheduleXWeekLayout {
  const preferredStart = clamp(Math.floor(startHour), 0, HOURS_PER_DAY - 1)
  const preferredEnd = clamp(Math.ceil(endHour), preferredStart + 1, HOURS_PER_DAY)
  const requiredStart = Number.isFinite(requiredBounds?.startHour)
    ? clamp(Math.floor(requiredBounds!.startHour), 0, HOURS_PER_DAY - 1)
    : preferredStart
  const requiredEnd = Number.isFinite(requiredBounds?.endHour)
    ? clamp(Math.ceil(requiredBounds!.endHour), requiredStart + 1, HOURS_PER_DAY)
    : preferredEnd
  const effectiveStart = Math.min(preferredStart, requiredStart)
  const effectiveEnd = Math.max(preferredEnd, requiredEnd)
  const preferredHours = effectiveEnd - effectiveStart
  const hoursNeededForHeight = availableHeight > 0 ? Math.ceil(availableHeight / MAX_WEEK_HOUR_HEIGHT) : 0
  const targetHours = Math.min(
    HOURS_PER_DAY,
    Math.max(preferredHours, MIN_WEEK_VISIBLE_HOURS, hoursNeededForHeight),
  )
  const { startHour: expandedStart, endHour: expandedEnd } = expandDayWindow(effectiveStart, effectiveEnd, targetHours)
  const visibleHours = expandedEnd - expandedStart

  const idealHourHeight = availableHeight > 0 ? availableHeight / visibleHours : DEFAULT_WEEK_HOUR_HEIGHT
  const hourHeight = clamp(idealHourHeight, MIN_WEEK_HOUR_HEIGHT, MAX_WEEK_HOUR_HEIGHT)

  return {
    startHour: expandedStart,
    endHour: expandedEnd,
    gridHeight: Math.round(hourHeight * visibleHours),
  }
}
