export type CalendarColors = { calendarColors?: (string | null)[] }

export function normalizeCalendarColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value.toUpperCase() : null
}

// An all-null list still consents to later changes. Never send it for an ineligible share.
export function checkCalendarColors(colors: CalendarColors['calendarColors'], eligible: boolean[]) {
  if (colors === undefined) return
  if (colors.length !== eligible.length || !eligible.includes(true)
    || colors.some((color, i) => color !== null && (!eligible[i] || normalizeCalendarColor(color) !== color))) {
    throw new Error('Invalid calendar colors')
  }
}
