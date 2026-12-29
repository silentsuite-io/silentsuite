import 'temporal-polyfill/global'
import type { CalendarEvent } from '@silentsuite/core'

/**
 * Public holidays as a local, read-only layer.
 *
 * Dates are computed on this device from the rules below. Nothing is fetched,
 * nothing is synced, and no holiday ever becomes a stored event: the grid
 * draws these next to the user's own events and every edit path ignores
 * them. Only dates with a fixed Gregorian rule are shown. Holidays without
 * such a rule are left out for now rather than guessed, since a calculated
 * date can mislead. They can return if a license compatible published
 * dataset with announced dates is adopted.
 */
export const PUBLIC_HOLIDAY_CALENDAR_ID = 'public-holidays'

export const HOLIDAY_COUNTRIES = [
  { code: 'AU', name: 'Australia' },
  { code: 'AT', name: 'Austria' },
  { code: 'BD', name: 'Bangladesh' },
  { code: 'BE', name: 'Belgium' },
  { code: 'CA', name: 'Canada' },
  { code: 'CZ', name: 'Czechia' },
  { code: 'DK', name: 'Denmark' },
  { code: 'FI', name: 'Finland' },
  { code: 'FR', name: 'France' },
  { code: 'DE', name: 'Germany' },
  { code: 'GR', name: 'Greece' },
  { code: 'HU', name: 'Hungary' },
  { code: 'IN', name: 'India' },
  { code: 'IE', name: 'Ireland' },
  { code: 'IT', name: 'Italy' },
  { code: 'JP', name: 'Japan' },
  { code: 'NL', name: 'Netherlands' },
  { code: 'NZ', name: 'New Zealand' },
  { code: 'NO', name: 'Norway' },
  { code: 'PL', name: 'Poland' },
  { code: 'PT', name: 'Portugal' },
  { code: 'ES', name: 'Spain' },
  { code: 'SE', name: 'Sweden' },
  { code: 'CH', name: 'Switzerland' },
  { code: 'GB', name: 'United Kingdom (England and Wales)' },
  { code: 'US', name: 'United States' },
] as const

export type HolidayCountry = (typeof HOLIDAY_COUNTRIES)[number]['code']

export function isHolidayCountry(value: unknown): value is HolidayCountry {
  return typeof value === 'string' && HOLIDAY_COUNTRIES.some((country) => country.code === value)
}

export interface PublicHoliday {
  /** ISO calendar date, yyyy-mm-dd. */
  date: string
  name: string
}

type PlainDate = Temporal.PlainDate

function plain(year: number, month: number, day: number): PlainDate {
  return Temporal.PlainDate.from({ year, month, day })
}

function fixed(year: number, month: number, day: number, name: string): [PlainDate, string] {
  return [plain(year, month, day), name]
}

/** Gregorian computus: Easter Sunday for a year. */
function easterSunday(year: number): PlainDate {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return plain(year, month, day)
}

function easterOffset(year: number, days: number, name: string): [PlainDate, string] {
  return [easterSunday(year).add({ days }), name]
}

/** The nth weekday of a month; weekday uses Temporal numbering, Monday 1 to Sunday 7. */
function nthWeekday(year: number, month: number, weekday: number, n: number, name: string): [PlainDate, string] {
  const first = plain(year, month, 1)
  const shift = (weekday - first.dayOfWeek + 7) % 7
  return [first.add({ days: shift + (n - 1) * 7 }), name]
}

function lastWeekday(year: number, month: number, weekday: number, name: string): [PlainDate, string] {
  const last = plain(year, month, 1).add({ months: 1 }).subtract({ days: 1 })
  const shift = (last.dayOfWeek - weekday + 7) % 7
  return [last.subtract({ days: shift }), name]
}

/** First given weekday on or after a date, for rules like Midsummer. */
function weekdayOnOrAfter(year: number, month: number, day: number, weekday: number, name: string): [PlainDate, string] {
  const date = plain(year, month, day)
  return [date.add({ days: (weekday - date.dayOfWeek + 7) % 7 }), name]
}

/** Last given weekday on or before a date, for rules like Victoria Day. */
function weekdayOnOrBefore(year: number, month: number, day: number, weekday: number, name: string): [PlainDate, string] {
  const date = plain(year, month, day)
  return [date.subtract({ days: (date.dayOfWeek - weekday + 7) % 7 }), name]
}

/** Orthodox Easter Sunday, Julian computus shifted to the Gregorian calendar. */
function orthodoxEasterOffset(year: number, days: number, name: string): [PlainDate, string] {
  const a = year % 4
  const b = year % 7
  const c = year % 19
  const d = (19 * c + 15) % 30
  const e = (2 * a + 4 * b - d + 34) % 7
  const month = Math.floor((d + e + 114) / 31)
  const day = ((d + e + 114) % 31) + 1
  // Julian to Gregorian shift is 13 days for 1900 to 2099.
  return [plain(year, month, day).add({ days: 13 + days }), name]
}

/** Ireland: first Monday in February, or 1 February itself when that is a Friday. */
function stBrigidsDay(year: number): [PlainDate, string] {
  const feb1 = plain(year, 2, 1)
  if (feb1.dayOfWeek === 5) return [feb1, "St Brigid's Day"]
  return nthWeekday(year, 2, 1, 1, "St Brigid's Day")
}

/** Netherlands: 27 April, or 26 April when 27 April is a Sunday. */
function kingsDay(year: number): [PlainDate, string] {
  const apr27 = plain(year, 4, 27)
  return [apr27.dayOfWeek === 7 ? apr27.subtract({ days: 1 }) : apr27, "King's Day"]
}

/**
 * Japan equinox days follow the astronomical equinox in Japan time, so the
 * March date is not always the 20th (2027 it is the 21st). These are the
 * standard approximations for 1980 to 2099.
 */
function japanEquinox(year: number, season: 'vernal' | 'autumnal'): [PlainDate, string] {
  const base = season === 'vernal' ? 20.8431 : 23.2488
  const day = Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4))
  return season === 'vernal'
    ? [plain(year, 3, day), 'Vernal Equinox Day']
    : [plain(year, 9, day), 'Autumnal Equinox Day']
}

/**
 * Weekend substitute days. Some countries move the day off to a weekday when
 * a fixed-date holiday falls on a weekend. The actual date stays listed and
 * the substitute is added beside it, named as a substitute, so neither day
 * is invented and the weekday off is not hidden. Countries without a
 * statutory substitute (most of Europe, Bangladesh, India) get none.
 */
function substituteAfterWeekend(
  year: number,
  month: number,
  day: number,
  name: string,
  taken: Set<string>,
): [PlainDate, string][] {
  const date = plain(year, month, day)
  if (date.dayOfWeek < 6) return []
  // The substitute is the following Monday, or Tuesday when that Monday is
  // already taken, as when Christmas and Boxing Day share a weekend.
  let substitute = date.add({ days: date.dayOfWeek === 6 ? 2 : 1 })
  while (taken.has(substitute.toString()) || substitute.dayOfWeek >= 6) {
    substitute = substitute.add({ days: 1 })
  }
  taken.add(substitute.toString())
  return substitute.year === year ? [[substitute, `${name} (substitute day)`]] : []
}

/**
 * Mondayisation: either weekend day moves to the following Monday, or the
 * next free weekday when that Monday is already a holiday. New Zealand uses
 * it for Waitangi Day and ANZAC Day, Australia for its fixed-date holidays.
 */
function mondayised(
  year: number,
  month: number,
  day: number,
  name: string,
  taken: Set<string> = new Set(),
): [PlainDate, string][] {
  const date = plain(year, month, day)
  if (date.dayOfWeek < 6) return []
  let substitute = date.add({ days: date.dayOfWeek === 6 ? 2 : 1 })
  while (taken.has(substitute.toString()) || substitute.dayOfWeek >= 6) {
    substitute = substitute.add({ days: 1 })
  }
  taken.add(substitute.toString())
  return substitute.year === year ? [[substitute, `${name} (substitute day)`]] : []
}

/**
 * United States federal observance: a Saturday holiday is observed the
 * Friday before, a Sunday holiday the Monday after. The Friday for a
 * Saturday 1 January belongs to the previous Gregorian year, so it is
 * emitted by that year's list, not this one.
 */
function usObserved(year: number): [PlainDate, string][] {
  const fixedDates: [number, number, string][] = [
    [1, 1, "New Year's Day"],
    [6, 19, 'Juneteenth'],
    [7, 4, 'Independence Day'],
    [11, 11, 'Veterans Day'],
    [12, 25, 'Christmas Day'],
  ]
  const found: [PlainDate, string][] = []
  for (const candidateYear of [year, year + 1]) {
    for (const [month, day, name] of fixedDates) {
      const date = plain(candidateYear, month, day)
      if (date.dayOfWeek === 6) {
        const observed = date.subtract({ days: 1 })
        if (observed.year === year) found.push([observed, `${name} (observed)`])
      } else if (date.dayOfWeek === 7) {
        const observed = date.add({ days: 1 })
        if (observed.year === year) found.push([observed, `${name} (observed)`])
      }
    }
  }
  return found
}

/**
 * Japan: a holiday on a Sunday creates a substitute holiday on the nearest
 * following day that is not itself a holiday, and a weekday sandwiched
 * between two holidays becomes a Citizens' Holiday.
 */
function japanExtraHolidays(base: [PlainDate, string][]): [PlainDate, string][] {
  const taken = new Set(base.map(([date]) => date.toString()))
  const extra: [PlainDate, string][] = []
  for (const [date, name] of base) {
    if (date.dayOfWeek !== 7) continue
    let substitute = date.add({ days: 1 })
    while (taken.has(substitute.toString())) substitute = substitute.add({ days: 1 })
    taken.add(substitute.toString())
    extra.push([substitute, `${name} (substitute day)`])
  }
  for (const [date] of base) {
    const sandwiched = date.add({ days: 1 })
    if (sandwiched.dayOfWeek === 7 || taken.has(sandwiched.toString())) continue
    if (taken.has(sandwiched.add({ days: 1 }).toString())) {
      taken.add(sandwiched.toString())
      extra.push([sandwiched, "Citizens' Holiday"])
    }
  }
  return extra
}

/**
 * Matariki dates are set in law (Te Kāhui o Matariki Public Holiday Act
 * 2022, Schedule 1) as a Friday each year from 2022 to 2052, following the
 * Tangaroa period. There is no simple rule to compute, so the
 * statutory dates are listed; outside that range none is shown rather than
 * guessing a date that has not been set.
 */
const MATARIKI_DATES: Record<number, [number, number]> = {
  2022: [6, 24], 2023: [7, 14], 2024: [6, 28], 2025: [6, 20], 2026: [7, 10],
  2027: [6, 25], 2028: [7, 14], 2029: [7, 6], 2030: [6, 21], 2031: [7, 11],
  2032: [7, 2], 2033: [6, 24], 2034: [7, 7], 2035: [6, 29], 2036: [7, 18],
  2037: [7, 10], 2038: [6, 25], 2039: [7, 15], 2040: [7, 6], 2041: [7, 19],
  2042: [7, 11], 2043: [7, 3], 2044: [6, 24], 2045: [7, 7], 2046: [6, 29],
  2047: [7, 19], 2048: [7, 3], 2049: [6, 25], 2050: [7, 15], 2051: [6, 30],
  2052: [6, 21],
}

function matariki(year: number): [PlainDate, string][] {
  const date = MATARIKI_DATES[year]
  return date ? [fixed(year, date[0], date[1], 'Matariki')] : []
}

function holidaysFor(country: HolidayCountry, year: number): [PlainDate, string][] {
  switch (country) {

    case 'AU': {
      const base: [PlainDate, string][] = [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 26, 'Australia Day'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 4, 25, 'ANZAC Day'),
        nthWeekday(year, 6, 1, 2, "King's Birthday"),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Boxing Day'),
      ]
      const taken = new Set(base.map(([date]) => date.toString()))
      return [
        ...base,
        ...mondayised(year, 1, 1, "New Year's Day", taken),
        ...mondayised(year, 1, 26, 'Australia Day', taken),
        ...mondayised(year, 4, 25, 'ANZAC Day', taken),
        ...mondayised(year, 12, 25, 'Christmas Day', taken),
        ...mondayised(year, 12, 26, 'Boxing Day', taken),
      ]
    }
    case 'AT':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        easterOffset(year, 60, 'Corpus Christi'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 10, 26, 'National Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 12, 8, 'Immaculate Conception'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'BE':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 7, 21, 'National Day'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 11, 11, 'Armistice Day'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'CA': {
      const base: [PlainDate, string][] = [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        weekdayOnOrBefore(year, 5, 24, 1, 'Victoria Day'),
        fixed(year, 7, 1, 'Canada Day'),
        nthWeekday(year, 9, 1, 1, 'Labour Day'),
        fixed(year, 9, 30, 'Truth and Reconciliation Day'),
        nthWeekday(year, 10, 1, 2, 'Thanksgiving'),
        fixed(year, 11, 11, 'Remembrance Day'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Boxing Day'),
      ]
      const taken = new Set(base.map(([date]) => date.toString()))
      return [
        ...base,
        ...mondayised(year, 1, 1, "New Year's Day", taken),
        ...mondayised(year, 7, 1, 'Canada Day', taken),
        ...mondayised(year, 9, 30, 'Truth and Reconciliation Day', taken),
        ...mondayised(year, 11, 11, 'Remembrance Day', taken),
        ...mondayised(year, 12, 25, 'Christmas Day', taken),
        ...mondayised(year, 12, 26, 'Boxing Day', taken),
      ]
    }
    case 'CH':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 2, "Berchtold's Day"),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 8, 1, 'National Day'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'CZ':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 5, 8, 'Liberation Day'),
        fixed(year, 7, 5, 'Saints Cyril and Methodius Day'),
        fixed(year, 7, 6, 'Jan Hus Day'),
        fixed(year, 9, 28, 'Statehood Day'),
        fixed(year, 10, 28, 'Independence Day'),
        fixed(year, 11, 17, 'Freedom and Democracy Day'),
        fixed(year, 12, 24, 'Christmas Eve'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'DK':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -3, 'Maundy Thursday'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 6, 5, 'Constitution Day'),
        fixed(year, 12, 24, 'Christmas Eve'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'FI':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'May Day'),
        easterOffset(year, 39, 'Ascension Day'),
        weekdayOnOrAfter(year, 6, 20, 6, 'Midsummer Day'),
        weekdayOnOrAfter(year, 10, 31, 6, "All Saints' Day"),
        fixed(year, 12, 6, 'Independence Day'),
        fixed(year, 12, 24, 'Christmas Eve'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'GR':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        orthodoxEasterOffset(year, -48, 'Clean Monday'),
        fixed(year, 3, 25, 'Independence Day'),
        orthodoxEasterOffset(year, -2, 'Good Friday'),
        orthodoxEasterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        orthodoxEasterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 10, 28, 'Ohi Day'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'HU':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 3, 15, 'National Day'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 8, 20, "St Stephen's Day"),
        fixed(year, 10, 23, 'Republic Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'IE':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        stBrigidsDay(year),
        fixed(year, 3, 17, "St Patrick's Day"),
        easterOffset(year, 1, 'Easter Monday'),
        nthWeekday(year, 5, 1, 1, 'May bank holiday'),
        nthWeekday(year, 6, 1, 1, 'June bank holiday'),
        nthWeekday(year, 8, 1, 1, 'August bank holiday'),
        lastWeekday(year, 10, 1, 'October bank holiday'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'IN':
      return [
        fixed(year, 1, 26, 'Republic Day'),
        fixed(year, 8, 15, 'Independence Day'),
        fixed(year, 10, 2, 'Gandhi Jayanti'),
        easterOffset(year, -2, 'Good Friday'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'JP': {
      const base: [PlainDate, string][] = [
        fixed(year, 1, 1, "New Year's Day"),
        nthWeekday(year, 1, 1, 2, 'Coming of Age Day'),
        fixed(year, 2, 11, 'National Foundation Day'),
        fixed(year, 2, 23, "Emperor's Birthday"),
        japanEquinox(year, 'vernal'),
        fixed(year, 4, 29, 'Showa Day'),
        fixed(year, 5, 3, 'Constitution Memorial Day'),
        fixed(year, 5, 4, 'Greenery Day'),
        fixed(year, 5, 5, "Children's Day"),
        nthWeekday(year, 7, 1, 3, 'Marine Day'),
        fixed(year, 8, 11, 'Mountain Day'),
        nthWeekday(year, 9, 1, 3, 'Respect for the Aged Day'),
        japanEquinox(year, 'autumnal'),
        nthWeekday(year, 10, 1, 2, 'Sports Day'),
        fixed(year, 11, 3, 'Culture Day'),
        fixed(year, 11, 23, 'Labour Thanksgiving Day'),
      ]
      return [...base, ...japanExtraHolidays(base)]
    }
    case 'NO':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -3, 'Maundy Thursday'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 5, 17, 'Constitution Day'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'NZ': {
      const base: [PlainDate, string][] = [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 2, 'Day after New Year'),
        fixed(year, 2, 6, 'Waitangi Day'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 4, 25, 'ANZAC Day'),
        nthWeekday(year, 6, 1, 1, "King's Birthday"),
        ...matariki(year),
        nthWeekday(year, 10, 1, 4, 'Labour Day'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Boxing Day'),
      ]
      const taken = new Set(base.map(([date]) => date.toString()))
      return [
        ...base,
        ...substituteAfterWeekend(year, 1, 1, "New Year's Day", taken),
        ...substituteAfterWeekend(year, 1, 2, 'Day after New Year', taken),
        ...mondayised(year, 2, 6, 'Waitangi Day', taken),
        ...mondayised(year, 4, 25, 'ANZAC Day', taken),
        ...substituteAfterWeekend(year, 12, 25, 'Christmas Day', taken),
        ...substituteAfterWeekend(year, 12, 26, 'Boxing Day', taken),
      ]
    }
    case 'PL':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 5, 3, 'Constitution Day'),
        easterOffset(year, 60, 'Corpus Christi'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 11, 11, 'Independence Day'),
        ...(year >= 2025 ? [fixed(year, 12, 24, 'Christmas Eve')] : []),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'PT':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        fixed(year, 4, 25, 'Freedom Day'),
        fixed(year, 5, 1, 'Labour Day'),
        easterOffset(year, 60, 'Corpus Christi'),
        fixed(year, 6, 10, 'Portugal Day'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 10, 5, 'Republic Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 12, 1, 'Restoration of Independence'),
        fixed(year, 12, 8, 'Immaculate Conception'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'SE':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'May Day'),
        easterOffset(year, 39, 'Ascension Day'),
        fixed(year, 6, 6, 'National Day'),
        weekdayOnOrAfter(year, 6, 19, 5, "Midsummer Eve"),
        weekdayOnOrAfter(year, 10, 31, 6, "All Saints' Day"),
        fixed(year, 12, 24, 'Christmas Eve'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'BD':
      return [
        fixed(year, 2, 21, 'Language Martyrs Day'),
        fixed(year, 3, 26, 'Independence Day'),
        fixed(year, 4, 14, 'Bengali New Year'),
        fixed(year, 5, 1, 'May Day'),
        fixed(year, 12, 16, 'Victory Day'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'DE':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 10, 3, 'German Unity Day'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'ES':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, -2, 'Good Friday'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 10, 12, 'National Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 12, 6, 'Constitution Day'),
        fixed(year, 12, 8, 'Immaculate Conception'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'FR':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 5, 8, 'Victory Day'),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 7, 14, 'Bastille Day'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 11, 11, 'Armistice Day'),
        fixed(year, 12, 25, 'Christmas Day'),
      ]
    case 'GB': {
      const base: [PlainDate, string][] = [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        nthWeekday(year, 5, 1, 1, 'Early May bank holiday'),
        lastWeekday(year, 5, 1, 'Spring bank holiday'),
        lastWeekday(year, 8, 1, 'Summer bank holiday'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Boxing Day'),
      ]
      const taken = new Set(base.map(([date]) => date.toString()))
      return [
        ...base,
        ...substituteAfterWeekend(year, 1, 1, "New Year's Day", taken),
        ...substituteAfterWeekend(year, 12, 25, 'Christmas Day', taken),
        ...substituteAfterWeekend(year, 12, 26, 'Boxing Day', taken),
      ]
    }
    case 'IT':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        fixed(year, 1, 6, 'Epiphany'),
        easterOffset(year, 1, 'Easter Monday'),
        fixed(year, 4, 25, 'Liberation Day'),
        fixed(year, 5, 1, 'Labour Day'),
        fixed(year, 6, 2, 'Republic Day'),
        fixed(year, 8, 15, 'Assumption Day'),
        fixed(year, 11, 1, "All Saints' Day"),
        fixed(year, 12, 8, 'Immaculate Conception'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, "St Stephen's Day"),
      ]
    case 'NL':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        easterOffset(year, -2, 'Good Friday'),
        easterOffset(year, 1, 'Easter Monday'),
        kingsDay(year),
        easterOffset(year, 39, 'Ascension Day'),
        easterOffset(year, 50, 'Pentecost Monday'),
        fixed(year, 12, 25, 'Christmas Day'),
        fixed(year, 12, 26, 'Second Day of Christmas'),
      ]
    case 'US':
      return [
        fixed(year, 1, 1, "New Year's Day"),
        nthWeekday(year, 1, 1, 3, 'Martin Luther King Jr. Day'),
        nthWeekday(year, 2, 1, 3, "Presidents' Day"),
        lastWeekday(year, 5, 1, 'Memorial Day'),
        fixed(year, 6, 19, 'Juneteenth'),
        fixed(year, 7, 4, 'Independence Day'),
        nthWeekday(year, 9, 1, 1, 'Labor Day'),
        nthWeekday(year, 10, 1, 2, 'Columbus Day'),
        fixed(year, 11, 11, 'Veterans Day'),
        nthWeekday(year, 11, 4, 4, 'Thanksgiving'),
        fixed(year, 12, 25, 'Christmas Day'),
        ...usObserved(year),
      ]
  }
}

export function publicHolidays(country: HolidayCountry, year: number): PublicHoliday[] {
  // A stored preference from another version, or a corrupted one, must
  // never break the grid: unknown countries and wild years show nothing.
  if (!isHolidayCountry(country) || !Number.isInteger(year) || year < 1900 || year > 2200) return []
  return holidaysFor(country, year)
    .map(([date, name]) => ({ date: date.toString(), name }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/** The next holiday on or after an ISO date, for settings and search. */
export function nextPublicHoliday(country: HolidayCountry, fromDate: string): PublicHoliday | null {
  const year = Number(fromDate.slice(0, 4))
  if (!Number.isInteger(year)) return null
  for (const candidateYear of [year, year + 1]) {
    const next = publicHolidays(country, candidateYear).find((holiday) => holiday.date >= fromDate)
    if (next) return next
  }
  return null
}

/**
 * Holiday rows shaped like all-day events for the grid only. The id prefix
 * and calendar id mark them read-only everywhere an edit could start.
 */
export function holidayGridEvents(country: HolidayCountry, fromYear: number, toYear: number): CalendarEvent[] {
  const events: CalendarEvent[] = []
  // Callers pass the visible range, at most two years. The bound keeps a
  // broken range from computing centuries of holidays on every render.
  if (!isHolidayCountry(country) || toYear < fromYear || toYear - fromYear > 5) return events
  for (let year = fromYear; year <= toYear; year += 1) {
    for (const holiday of publicHolidays(country, year)) {
      const [y, m, d] = holiday.date.split('-').map(Number)
      const id = `holiday:${country}:${holiday.date}:${holiday.name}`
      events.push({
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
      })
    }
  }
  return events
}

export function isPublicHolidayCalendar(calendarId: string | null | undefined): boolean {
  return calendarId === PUBLIC_HOLIDAY_CALENDAR_ID
}
