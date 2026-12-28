export type CalendarColors = { calendarColors?: (string | null)[] }

export function normalizeCalendarColor(value: unknown): string | null {
  // A CalDAV client can save #RRGGBBAA through the Bridge. Share only RGB.
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(value) ? value.slice(0, 7).toUpperCase() : null
}

// An all-null list still consents to later changes. Never send it for an ineligible share.
export function checkCalendarColors(colors: CalendarColors['calendarColors'], eligible: boolean[]) {
  if (colors === undefined) return
  if (colors.length !== eligible.length || !eligible.includes(true)
    || colors.some((color, i) => color !== null && (!eligible[i] || normalizeCalendarColor(color) !== color))) {
    throw new Error('Invalid calendar colors')
  }
}
