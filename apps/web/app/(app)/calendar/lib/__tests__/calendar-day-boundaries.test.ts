import { describe, expect, it } from 'vitest'
import {
  formatDayBoundary,
  getCompactMoreEventsLabel,
  getMonthDensity,
  getMonthEventsPerDay,
  MONTH_COMPACT_CHIP_PITCH_PX,
  MONTH_COMPACT_FIRST_ROW_BASE_PX,
  MONTH_REGULAR_CHIP_PITCH_PX,
  MONTH_REGULAR_FIRST_ROW_BASE_PX,
  MONTH_ROW_SAFETY_MARGIN_PX,
  getMonthWeekCount,
  syncCompactMoreEventsLabel,
  getScheduleXWeekLayout,
  hourToScheduleXTimePoint,
  toScheduleXDayBoundariesExternal,
  toScheduleXDayBoundariesInternal,
} from '../calendar-day-boundaries'

describe('calendar day boundaries', () => {
  it('formats external Schedule-X config as HH:00 strings', () => {
    expect(formatDayBoundary(0)).toBe('00:00')
    expect(formatDayBoundary(6)).toBe('06:00')
    expect(formatDayBoundary(24)).toBe('24:00')
    expect(toScheduleXDayBoundariesExternal(7, 23)).toEqual({ start: '07:00', end: '23:00' })
  })

  it('formats live Schedule-X signal updates as internal numeric time points', () => {
    expect(hourToScheduleXTimePoint(0)).toBe(0)
    expect(hourToScheduleXTimePoint(6)).toBe(600)
    expect(hourToScheduleXTimePoint(24)).toBe(2400)
    expect(toScheduleXDayBoundariesInternal(7, 23)).toEqual({ start: 700, end: 2300 })
  })

  it('keeps hour rows within a readable adaptive density range', () => {
    expect(getScheduleXWeekLayout(8, 22, 900)).toEqual({ startHour: 8, endHour: 22, gridHeight: 900 })
    expect(getScheduleXWeekLayout(8, 22, 1600)).toEqual({ startHour: 1, endHour: 24, gridHeight: 1600 })
    expect(getScheduleXWeekLayout(9, 10, 900)).toEqual({ startHour: 3, endHour: 16, gridHeight: 900 })
    expect(getScheduleXWeekLayout(8, 22, 500)).toEqual({ startHour: 8, endHour: 22, gridHeight: 672 })
  })

  it('counts the week rows a month grid needs', () => {
    // August 2026 starts on a Saturday: six rows from a Monday start.
    expect(getMonthWeekCount(new Date(2026, 7, 15), 1)).toBe(6)
    expect(getMonthWeekCount(new Date(2026, 7, 15), 7)).toBe(6)
    // September 2026 starts on a Tuesday: five rows.
    expect(getMonthWeekCount(new Date(2026, 8, 15), 1)).toBe(5)
    // February 2027 starts on a Monday with 28 days: four rows.
    expect(getMonthWeekCount(new Date(2027, 1, 15), 1)).toBe(4)
    expect(getMonthWeekCount(new Date(2027, 1, 15), 7)).toBe(5)
  })

  it('fits month chips to the week-row height', () => {
    // A 1280x720 laptop leaves roughly 580px for the grid: six rows of
    // about 97px fit three compact chips, five rows keep four.
    expect(getMonthEventsPerDay(582, 6)).toBe(3)
    expect(getMonthEventsPerDay(582, 5)).toBe(4)
    expect(getMonthEventsPerDay(582, 4)).toBe(4)
    // Shorter panes step down instead of clipping the last chip.
    expect(getMonthEventsPerDay(502, 6)).toBe(2)
    expect(getMonthEventsPerDay(462, 6)).toBe(2)
    expect(getMonthEventsPerDay(662, 6)).toBe(3)
    expect(getMonthEventsPerDay(702, 6)).toBe(4)
    expect(getMonthEventsPerDay(900, 6)).toBe(4)
    expect(getMonthEventsPerDay(0, 6)).toBe(4)
    expect(getMonthEventsPerDay(708, 6, 3)).toBe(3)
    expect(getMonthEventsPerDay(0, 6, 3)).toBe(3)
  })

  it('keeps compact density until the first row clears the weekday names', () => {
    // September 2026 has five rows; at 1280x960 the pane leaves roughly
    // 770px, about 154px per row. Regular density there spilled the fourth
    // chip into the next row because the first row also carries the weekday
    // names, so compact must still apply.
    expect(getMonthDensity(770, 5)).toBe('compact')
    expect(getMonthDensity(822, 5)).toBe('compact')
    // A 1280x720 laptop with a six-week month stays compact, and a tall
    // pane switches to regular density with room to spare.
    expect(getMonthDensity(582, 6)).toBe('compact')
    expect(getMonthDensity(942, 5)).toBeUndefined()
    expect(getMonthDensity(0, 5)).toBeUndefined()
  })

  it('compacts the visible more-events label to the count', () => {
    // English and German full labels both shrink to the same compact form;
    // the full wording stays in the button aria-label.
    expect(getCompactMoreEventsLabel('+ 4 more')).toBe('+4')
    expect(getCompactMoreEventsLabel('+ 4 weitere')).toBe('+4')
    expect(getCompactMoreEventsLabel('+12 more')).toBe('+12')
    expect(getCompactMoreEventsLabel('+4')).toBe('+4')
    expect(getCompactMoreEventsLabel('more')).toBeNull()
    // Localized digits stay as rendered instead of failing to compact.
    expect(getCompactMoreEventsLabel('+ ৪ আরও')).toBe('+৪')
    expect(getCompactMoreEventsLabel('+ ٤ أخرى')).toBe('+٤')
    expect(getCompactMoreEventsLabel('+ 1,000 more')).toBe('+1,000')
  })

  it('never spills chips at any pane height, week count, or density', () => {
    // Sweep every realistic pane height and month shape. Sidebar open or
    // closed and language only change cell width, handled by the compact
    // label; height is what decides density and chip count. The invariant:
    // first-row content for the chosen density and chip count fits the row.
    for (const weekCount of [4, 5, 6]) {
      for (let paneHeight = 320; paneHeight <= 1400; paneHeight += 7) {
        const rowHeight = paneHeight / weekCount
        const chips = getMonthEventsPerDay(paneHeight, weekCount)
        const density = getMonthDensity(paneHeight, weekCount)
        const content =
          density === 'compact'
            ? MONTH_COMPACT_FIRST_ROW_BASE_PX + chips * MONTH_COMPACT_CHIP_PITCH_PX
            : MONTH_REGULAR_FIRST_ROW_BASE_PX + chips * MONTH_REGULAR_CHIP_PITCH_PX
        if (chips >= 2) expect(content + MONTH_ROW_SAFETY_MARGIN_PX).toBeLessThanOrEqual(rowHeight)
        // Four chips are only promised when they fit; fewer chips must be
        // because one more genuinely would not fit compact content.
        if (chips < 4) {
          const oneMore =
            MONTH_COMPACT_FIRST_ROW_BASE_PX + (chips + 1) * MONTH_COMPACT_CHIP_PITCH_PX
          expect(oneMore + MONTH_ROW_SAFETY_MARGIN_PX).toBeGreaterThan(rowHeight)
        }
      }
    }
  })

  it('compacts every language and count to a date-safe width', () => {
    for (const label of ['+ 1 more', '+ 4 more', '+ 4 weitere', '+ 9 more', '+ 12 weitere']) {
      const compact = getCompactMoreEventsLabel(label)
      expect(compact).toMatch(/^\+\d+$/)
      // At the measured 0.68rem semibold size each character is about 7px
      // and the pill padding adds 14px, so even a two-digit count stays
      // narrower than the narrowest sidebar-open desktop cell (67px at
      // 768px wide) minus the date label.
      expect(compact!.length * 7 + 14).toBeLessThan(67 - 16)
    }
  })

  it('scales chip and density thresholds with the root font size', () => {
    // At double root font the same pane must show fewer, taller chips and
    // stay compact longer, so large text cannot spill at a threshold.
    expect(getMonthEventsPerDay(702, 6, 4, 2)).toBe(1)
    expect(getMonthEventsPerDay(900, 6, 4, 2)).toBe(2)
    // At least one event stays visible even when it needs a taller row.
    expect(getMonthEventsPerDay(362, 6, 4, 2)).toBe(1)
    expect(getMonthEventsPerDay(300, 6, 4, 1.5)).toBe(1)
    expect(getMonthEventsPerDay(1404, 6, 4, 2)).toBe(4)
    expect(getMonthDensity(942, 5, 2)).toBe('compact')
    expect(getMonthDensity(1884, 5, 2)).toBeUndefined()
    for (const scale of [0.75, 1, 1.25, 1.5, 2, 2.5]) {
      for (const weekCount of [4, 5, 6]) {
        for (let paneHeight = 320; paneHeight <= 2400; paneHeight += 11) {
          const rowHeight = paneHeight / weekCount
          const chips = getMonthEventsPerDay(paneHeight, weekCount, 4, scale)
          const density = getMonthDensity(paneHeight, weekCount, scale)
          const content =
            (density === 'compact'
              ? MONTH_COMPACT_FIRST_ROW_BASE_PX + chips * MONTH_COMPACT_CHIP_PITCH_PX
              : MONTH_REGULAR_FIRST_ROW_BASE_PX + chips * MONTH_REGULAR_CHIP_PITCH_PX) * scale
          expect(chips).toBeGreaterThanOrEqual(1)
          // Two or more chips must fit the pane share. A single chip may
          // exceed it at large text; the font-scaled row minimum in
          // globals.css then grows the row and the month scrolls.
          if (chips >= 2) expect(content + MONTH_ROW_SAFETY_MARGIN_PX).toBeLessThanOrEqual(rowHeight)
        }
      }
    }
  })

  it('updates the compact count without replacing the text node', () => {
    const button = document.createElement('button')
    button.setAttribute('aria-label', 'Show 4 more events')
    button.textContent = '+ 4 more'
    const textNode = button.firstChild
    syncCompactMoreEventsLabel(button)
    expect(button.textContent).toBe('+4')
    expect(button.getAttribute('title')).toBe('Show 4 more events')
    expect(button.firstChild).toBe(textNode)
    // Schedule-X later writes the new count into the same text node and
    // updates aria-label, as when a seventh event is added or a resize
    // changes how many chips fit. The visible count must follow.
    textNode!.nodeValue = '+ 5 more'
    button.setAttribute('aria-label', 'Show 5 more events')
    syncCompactMoreEventsLabel(button)
    expect(button.textContent).toBe('+5')
    expect(button.getAttribute('title')).toBe('Show 5 more events')
    expect(button.firstChild).toBe(textNode)
  })

  it.each([
    ['+ 2 events', 'Link to 0 more events on 5 August 2026', 'Link to 2 more events on 5 August 2026'],
    ['+ 2 Ereignisse', 'Link zu -1 weiteren Terminen am 5. August 2026', 'Link zu 2 weiteren Terminen am 5. August 2026'],
    ['+ 2 eventi', 'Link a 0 eventi in più il 5 agosto 2026', 'Link a 2 eventi in più il 5 agosto 2026'],
  ])('counts hidden events across gaps in multi-day rows: %s', (text, label, expected) => {
    const button = document.createElement('button')
    button.textContent = text
    button.setAttribute('aria-label', label)
    syncCompactMoreEventsLabel(button)
    expect(button.textContent).toBe('+2')
    expect(button.getAttribute('aria-label')).toBe(expected)
    expect(button.getAttribute('title')).toBe(expected)
  })

  it('expands outward to include required timed-event hours without shrinking preferences', () => {
    expect(getScheduleXWeekLayout(7, 23, 0, { startHour: 2, endHour: 3 })).toEqual({
      startHour: 2,
      endHour: 23,
      gridHeight: 1344,
    })
    expect(getScheduleXWeekLayout(7, 23, 0, { startHour: 0, endHour: 24 })).toEqual({
      startHour: 0,
      endHour: 24,
      gridHeight: 1536,
    })
  })
})
