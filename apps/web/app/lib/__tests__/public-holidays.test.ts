import { describe, expect, it } from 'vitest'
import {
  HOLIDAY_COUNTRIES,
  holidayGridEvents,
  isHolidayCountry,
  isPublicHolidayCalendar,
  nextPublicHoliday,
  publicHolidays,
  PUBLIC_HOLIDAY_CALENDAR_ID,
} from '../public-holidays'

describe('public holidays', () => {
  it('computes fixed and Easter based dates for Germany', () => {
    const holidays = publicHolidays('DE', 2027)
    expect(holidays).toContainEqual({ date: '2027-01-01', name: "New Year's Day" })
    // Easter Sunday 2027 is 28 March.
    expect(holidays).toContainEqual({ date: '2027-03-26', name: 'Good Friday' })
    expect(holidays).toContainEqual({ date: '2027-03-29', name: 'Easter Monday' })
    expect(holidays).toContainEqual({ date: '2027-10-03', name: 'German Unity Day' })
  })

  it('computes weekday based dates for the United States', () => {
    const holidays = publicHolidays('US', 2027)
    expect(holidays).toContainEqual({ date: '2027-01-18', name: 'Martin Luther King Jr. Day' })
    expect(holidays).toContainEqual({ date: '2027-11-25', name: 'Thanksgiving' })
  })

  it('only offers countries with predictable national or federal dates', () => {
    for (const code of ['AU', 'BD', 'CH', 'GR', 'IN']) expect(isHolidayCountry(code)).toBe(false)
    expect(HOLIDAY_COUNTRIES).toHaveLength(21)
  })

  it.each([
    [2026, '04-05', '05-24', '06-20'],
    [2027, '03-28', '05-16', '06-26'],
  ] as const)('includes named Sundays and national holidays in %i', (year, easter, pentecost, midsummer) => {
    for (const code of ['DK', 'FI', 'HU', 'NL', 'NO', 'PL', 'SE', 'PT', 'IT'] as const) {
      const days = publicHolidays(code, year)
      expect(days).toContainEqual({ date: year + '-' + easter, name: 'Easter Sunday' })
      if (code !== 'PT' && code !== 'IT') {
        expect(days).toContainEqual({ date: year + '-' + pentecost, name: 'Pentecost Sunday' })
      }
    }
    expect(publicHolidays('NL', year)).toContainEqual({ date: year + '-05-05', name: 'Liberation Day' })
    expect(publicHolidays('SE', year)).toContainEqual({ date: year + '-' + midsummer, name: 'Midsummer Day' })
    expect(publicHolidays('IT', year)).toContainEqual({ date: year + '-10-04', name: 'St Francis of Assisi' })
    expect(publicHolidays('HU', year)).toContainEqual({ date: year + '-12-24', name: 'Christmas Eve' })
    expect(publicHolidays('CA', year)).toHaveLength(10)
    expect(publicHolidays('DK', year)).toHaveLength(10)
    for (const code of ['DK', 'FI', 'SE'] as const) {
      expect(publicHolidays(code, year).some(day => day.name.endsWith(' Eve'))).toBe(false)
    }
  })

  it('does not backdate the 2026 holidays', () => {
    expect(publicHolidays('IT', 2025).some(day => day.date === '2025-10-04')).toBe(false)
    expect(publicHolidays('HU', 2025).some(day => day.date === '2025-12-24')).toBe(false)
  })

  it('keeps every supported country sorted with unique dates per name', () => {
    for (const { code } of HOLIDAY_COUNTRIES) {
      const holidays = publicHolidays(code, 2028)
      expect(holidays.length).toBeGreaterThanOrEqual(4)
      const dates = holidays.map((holiday) => holiday.date)
      expect(dates).toEqual([...dates].sort())
    }
  })

  it('shapes grid events as read-only all-day rows that never look stored', () => {
    const events = holidayGridEvents('DE', 2027, 2027)
    const unity = events.find((event) => event.title === 'German Unity Day')
    expect(unity).toBeDefined()
    expect(unity?.allDay).toBe(true)
    expect(unity?.calendarId).toBe(PUBLIC_HOLIDAY_CALENDAR_ID)
    expect(isPublicHolidayCalendar(unity?.calendarId)).toBe(true)
    expect(unity?.id.startsWith('holiday:DE:2027-10-03')).toBe(true)
    expect(unity?.alarms).toEqual([])
    expect(unity?.recurrenceRule).toBeNull()
    // All-day end is the next local day, the iCal exclusive convention.
    expect(unity?.endDate.getDate()).toBe(4)
  })

  it('computes many years past and future from rules, not a hardcoded year list', () => {
    // Arnob's requirement: holidays must not stop after one or two years.
    // Sweep two decades around today for every supported country.
    for (const { code } of HOLIDAY_COUNTRIES) {
      for (let year = 2020; year <= 2040; year += 1) {
        const holidays = publicHolidays(code, year)
        expect(holidays.length, `${code} ${year}`).toBeGreaterThanOrEqual(4)
        const seen = new Set<string>()
        for (const holiday of holidays) {
          // Every date lands inside the requested year and is a real date.
          expect(holiday.date.startsWith(`${year}-`), `${code} ${holiday.date}`).toBe(true)
          const parsed = new Date(`${holiday.date}T00:00:00Z`)
          expect(Number.isNaN(parsed.getTime())).toBe(false)
          expect(parsed.toISOString().slice(0, 10)).toBe(holiday.date)
          const key = `${holiday.date}:${holiday.name}`
          expect(seen.has(key), `duplicate ${key}`).toBe(false)
          seen.add(key)
        }
        const dates = holidays.map((holiday) => holiday.date)
        expect(dates).toEqual([...dates].sort())
      }
    }
    // Weekday rules stay on their weekday in distant years too.
    for (let year = 2020; year <= 2040; year += 1) {
      const us = publicHolidays('US', year)
      const thanksgiving = us.find((holiday) => holiday.name === 'Thanksgiving')
      expect(new Date(`${thanksgiving?.date}T00:00:00Z`).getUTCDay()).toBe(4)
      const mlk = us.find((holiday) => holiday.name === 'Martin Luther King Jr. Day')
      expect(new Date(`${mlk?.date}T00:00:00Z`).getUTCDay()).toBe(1)
      const de = publicHolidays('DE', year)
      const goodFriday = de.find((holiday) => holiday.name === 'Good Friday')
      expect(new Date(`${goodFriday?.date}T00:00:00Z`).getUTCDay()).toBe(5)
      const easterMonday = de.find((holiday) => holiday.name === 'Easter Monday')
      expect(new Date(`${easterMonday?.date}T00:00:00Z`).getUTCDay()).toBe(1)
    }
    // Known anchors far from the current year.
    expect(publicHolidays('DE', 2020)).toContainEqual({ date: '2020-04-10', name: 'Good Friday' })
    expect(publicHolidays('DE', 2030)).toContainEqual({ date: '2030-04-22', name: 'Easter Monday' })
    expect(publicHolidays('US', 2040)).toContainEqual({ date: '2040-11-22', name: 'Thanksgiving' })
  })

  it('matches known real dates, never invented ones', () => {
    // Anchors checked against published holiday calendars. A wrong rule
    // here would show a fake holiday, so each special rule is pinned.
    // Ireland: October is the last Monday, and St Brigid's Day is
    // 1 February itself when that is a Friday (2030).
    expect(publicHolidays('IE', 2026)).toContainEqual({ date: '2026-10-26', name: 'October bank holiday' })
    expect(publicHolidays('IE', 2030)).toContainEqual({ date: '2030-02-01', name: "St Brigid's Day" })
    // Netherlands: King's Day moves to 26 April when 27 April is a Sunday.
    expect(publicHolidays('NL', 2025)).toContainEqual({ date: '2025-04-26', name: "King's Day" })
    expect(publicHolidays('NL', 2031)).toContainEqual({ date: '2031-04-26', name: "King's Day" })
    expect(publicHolidays('NL', 2027)).toContainEqual({ date: '2027-04-27', name: "King's Day" })
    // Japan equinox days move: 21 March 2027, 22 September 2024.
    expect(publicHolidays('JP', 2027)).toContainEqual({ date: '2027-03-21', name: 'Vernal Equinox Day' })
    expect(publicHolidays('JP', 2026)).toContainEqual({ date: '2026-03-20', name: 'Vernal Equinox Day' })
    expect(publicHolidays('JP', 2024)).toContainEqual({ date: '2024-09-22', name: 'Autumnal Equinox Day' })
    // Poland Christmas Eve is statutory only from 2025.
    expect(publicHolidays('PL', 2026)).toContainEqual({ date: '2026-12-24', name: 'Christmas Eve' })
    expect(publicHolidays('PL', 2024).some((holiday) => holiday.name === 'Christmas Eve')).toBe(false)
    // Weekday and fixed anchors in other countries and years.
    expect(publicHolidays('CA', 2027)).toContainEqual({ date: '2027-05-24', name: 'Victoria Day' })
    expect(publicHolidays('GB', 2027)).toContainEqual({ date: '2027-08-30', name: 'Summer bank holiday' })
    expect(publicHolidays('FR', 2027)).toContainEqual({ date: '2027-07-14', name: 'Bastille Day' })
  })

  it('adds weekend substitute days where the country has them', () => {
    // United Kingdom: Boxing Day Saturday 2026 moves to Monday, Christmas
    // Saturday and Boxing Day Sunday 2027 move to Monday and Tuesday, and
    // New Year Sunday 2023 moves to Monday 2 January, not Tuesday.
    expect(publicHolidays('GB', 2026)).toContainEqual({ date: '2026-12-28', name: 'Boxing Day (substitute day)' })
    expect(publicHolidays('GB', 2027)).toContainEqual({ date: '2027-12-27', name: 'Christmas Day (substitute day)' })
    expect(publicHolidays('GB', 2027)).toContainEqual({ date: '2027-12-28', name: 'Boxing Day (substitute day)' })
    expect(publicHolidays('GB', 2023)).toContainEqual({ date: '2023-01-02', name: "New Year's Day (substitute day)" })
    expect(publicHolidays('GB', 2028)).toContainEqual({ date: '2028-01-03', name: "New Year's Day (substitute day)" })
    // New Zealand Mondayisation and the Christmas pair.
    expect(publicHolidays('NZ', 2026)).toContainEqual({ date: '2026-04-27', name: 'ANZAC Day (substitute day)' })
    expect(publicHolidays('NZ', 2027)).toContainEqual({ date: '2027-02-08', name: 'Waitangi Day (substitute day)' })
    expect(publicHolidays('NZ', 2027)).toContainEqual({ date: '2027-12-27', name: 'Christmas Day (substitute day)' })
    expect(publicHolidays('NZ', 2027)).toContainEqual({ date: '2027-12-28', name: 'Boxing Day (substitute day)' })
    expect(publicHolidays('NZ', 2028)).toContainEqual({ date: '2028-01-03', name: "New Year's Day (substitute day)" })
    expect(publicHolidays('NZ', 2028)).toContainEqual({ date: '2028-01-04', name: 'Day after New Year (substitute day)' })
    // United States federal observance: Friday before, Monday after, and
    // the Saturday 1 January 2028 observance lands in the 2027 list.
    expect(publicHolidays('US', 2026)).toContainEqual({ date: '2026-07-03', name: 'Independence Day (observed)' })
    expect(publicHolidays('US', 2027)).toContainEqual({ date: '2027-12-24', name: 'Christmas Day (observed)' })
    expect(publicHolidays('US', 2027)).toContainEqual({ date: '2027-12-31', name: "New Year's Day (observed)" })
    expect(publicHolidays('US', 2028).some((holiday) => holiday.date === '2027-12-31')).toBe(false)
    // Countries without a statutory substitute get none invented.
    expect(publicHolidays('DE', 2027).some((holiday) => holiday.name.includes('substitute'))).toBe(false)
  })

  it('includes Matariki on its statutory Friday dates', () => {
    expect(publicHolidays('NZ', 2026)).toContainEqual({ date: '2026-07-10', name: 'Matariki' })
    expect(publicHolidays('NZ', 2027)).toContainEqual({ date: '2027-06-25', name: 'Matariki' })
    expect(publicHolidays('NZ', 2032)).toContainEqual({ date: '2032-07-02', name: 'Matariki' })
    expect(publicHolidays('NZ', 2052)).toContainEqual({ date: '2052-06-21', name: 'Matariki' })
    // Before the Act and after the statutory schedule, none is guessed.
    expect(publicHolidays('NZ', 2021).some((holiday) => holiday.name === 'Matariki')).toBe(false)
    expect(publicHolidays('NZ', 2053).some((holiday) => holiday.name === 'Matariki')).toBe(false)
  })

  it('adds Japan substitute and Citizens holidays', () => {
    // Constitution Memorial Day Sunday 3 May 2026: substitute skips the
    // 4th and 5th and lands Wednesday 6 May. Respect for the Aged Day
    // Monday 21 September and the equinox Wednesday 23rd sandwich the 22nd.
    expect(publicHolidays('JP', 2026)).toContainEqual({ date: '2026-05-06', name: 'Constitution Memorial Day (substitute day)' })
    expect(publicHolidays('JP', 2026)).toContainEqual({ date: '2026-09-22', name: "Citizens' Holiday" })
    // Vernal Equinox Sunday 21 March 2027: substitute Monday 22 March.
    expect(publicHolidays('JP', 2027)).toContainEqual({ date: '2027-03-22', name: 'Vernal Equinox Day (substitute day)' })
    expect(publicHolidays('JP', 2027).some((holiday) => holiday.name === "Citizens' Holiday")).toBe(false)
  })

  it('names days the way each country knows them', () => {
    // Boxing Day is a Commonwealth name. Germany and its neighbours call
    // 26 December the second day of Christmas, and Pentecost Monday is
    // clearer internationally than Whit Monday.
    expect(publicHolidays('DE', 2027)).toContainEqual({ date: '2027-12-26', name: 'Second Day of Christmas' })
    expect(publicHolidays('DE', 2027)).toContainEqual({ date: '2027-05-17', name: 'Pentecost Monday' })
    expect(publicHolidays('DE', 2027).some((holiday) => holiday.name === 'Boxing Day')).toBe(false)
    expect(publicHolidays('GB', 2027)).toContainEqual({ date: '2027-12-26', name: 'Boxing Day' })
    expect(publicHolidays('NL', 2027)).toContainEqual({ date: '2027-12-26', name: 'Second Day of Christmas' })
  })

  it('never breaks on unknown countries or wild ranges', () => {
    expect(publicHolidays('XX' as never, 2027)).toEqual([])
    expect(publicHolidays('DE', Number.NaN)).toEqual([])
    expect(holidayGridEvents('XX' as never, 2027, 2027)).toEqual([])
    expect(holidayGridEvents('DE', 2028, 2027)).toEqual([])
    expect(holidayGridEvents('DE', 2027, 2200)).toEqual([])
    expect(nextPublicHoliday('DE', '2026-12-17')).toEqual({ date: '2026-12-25', name: 'Christmas Day' })
    expect(nextPublicHoliday('DE', '2026-12-27')?.date.startsWith('2027-')).toBe(true)
  })

  it('rejects unknown countries', () => {
    expect(isHolidayCountry('DE')).toBe(true)
    expect(isHolidayCountry('XX')).toBe(false)
    expect(isHolidayCountry(null)).toBe(false)
    expect(isHolidayCountry(undefined)).toBe(false)
  })
})
