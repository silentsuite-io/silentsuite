import type { CalendarEvent } from '@silentsuite/core'

export const PUBLIC_HOLIDAY_CALENDAR_ID = 'public-holidays'

export const regions: Record<string, Record<string, string>> = {
  AT: {}, IT: {},
  DE: {
    BW: 'Baden-Württemberg', BY: 'Bayern', BE: 'Berlin', BB: 'Brandenburg', HB: 'Bremen',
    HH: 'Hamburg', HE: 'Hessen', MV: 'Mecklenburg-Vorpommern', NI: 'Niedersachsen',
    NW: 'Nordrhein-Westfalen', RP: 'Rheinland-Pfalz', SL: 'Saarland', SN: 'Sachsen',
    ST: 'Sachsen-Anhalt', SH: 'Schleswig-Holstein', TH: 'Thüringen',
  },
  FR: { AM: 'Alsace-Moselle', MET: 'France métropolitaine' },
  CH: { GE: 'Genève', ZH: 'Zürich' },
  US: { HI: 'Hawaiʻi', WA: 'Washington' },
  CA: { AB: 'Alberta', BC: 'British Columbia' },
  GB: { EW: 'England and Wales', NI: 'Northern Ireland', SCT: 'Scotland' },
  AU: { QLD: 'Queensland' },
}

export const tables = {
  AT: () => import('./holidays/AT.json'),
  IT: () => import('./holidays/IT.json'),
  DE: () => import('./holidays/DE.json'),
  FR: () => import('./holidays/FR.json'),
  CH: () => import('./holidays/CH.json'),
  US: () => import('./holidays/US.json'),
  CA: () => import('./holidays/CA.json'),
  GB: () => import('./holidays/GB.json'),
  AU: () => import('./holidays/AU.json'),
}

export type HolidayCountry = keyof typeof tables

export function isHolidayCountry(value: unknown): value is HolidayCountry {
  return typeof value === 'string' && Object.hasOwn(tables, value)
}

export function validRegion(country: HolidayCountry, region: unknown): region is string {
  return typeof region === 'string' && Object.hasOwn(regions[country], region)
}

export interface PublicHoliday {
  date: string
  name: string
}

export function selectHolidays(rows: (PublicHoliday & { regions: string })[], country: HolidayCountry, region: string | null) {
  if (Object.keys(regions[country]).length && !validRegion(country, region)) return []
  return rows.filter(row => !row.regions || (region && row.regions.split(' ').includes(region)))
}

export function localDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`
}

// These objects are only passed to the view, never to the event store.
export function holidayGridEvents(rows: PublicHoliday[], fromYear: number, toYear: number): CalendarEvent[] {
  return rows.flatMap(holiday => {
    const [y, m, d] = holiday.date.split('-').map(Number)
    if (y < fromYear || y > toYear) return []
    const id = `holiday:${holiday.date}:${holiday.name}`
    return [{
      id,
      uid: id,
      title: holiday.name,
      description: '',
      location: '',
      startDate: new Date(y, m - 1, d),
      endDate: new Date(y, m - 1, d + 1),
      allDay: true,
      recurrenceRule: null,
      exceptions: [],
      alarms: [],
      calendarId: PUBLIC_HOLIDAY_CALENDAR_ID,
      created: new Date(y, m - 1, d),
      updated: new Date(y, m - 1, d),
    }]
  })
}
export function isPublicHolidayCalendar(calendarId: string | null | undefined): boolean {
  return calendarId === PUBLIC_HOLIDAY_CALENDAR_ID
}
