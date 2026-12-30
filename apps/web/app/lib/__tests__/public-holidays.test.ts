import { describe, expect, it } from 'vitest'
import { holidayGridEvents, isHolidayCountry, isPublicHolidayCalendar, regions, selectHolidays, tables, type HolidayCountry } from '../public-holidays'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import en from '@/messages/en.json'

async function dates(country: HolidayCountry, region: string | null = null) {
  return selectHolidays((await tables[country]()).default, country, region).map(row => row.date)
}

describe('local holidays', () => {
  it('rejects unknown and incomplete selections, including older national preferences', async () => {
    expect(isHolidayCountry('ES')).toBe(false)
    expect(isHolidayCountry('constructor')).toBe(false)
    for (const country of Object.keys(tables) as HolidayCountry[]) {
      if (!Object.keys(regions[country]).length) continue
      expect(await dates(country)).toEqual([])
      expect(await dates(country, 'XX')).toEqual([])
    }
    const change = usePreferencesStore.getState().setHolidayCountry
    change('DE', 'BE')
    change('US')
    expect(usePreferencesStore.getState().holidayRegion).toBeNull()
    change(null)
  })

  it('keeps only statewide dates in each of the 16 German states', async () => {
    const extra = {
      BW: '0106 0604 1101', BY: '0106 0604 1101', BE: '0308', BB: '0405 0524 1031',
      HB: '1031', HH: '1031', HE: '0604', MV: '0308 1031', NI: '1031', NW: '0604 1101',
      RP: '0604 1101', SL: '0604 0815 1101', SN: '1031 1118', ST: '0106 1031', SH: '1031', TH: '0920 1031',
    }
    expect(Object.keys(regions.DE)).toEqual(Object.keys(extra))
    for (const [region, list] of Object.entries(extra)) {
      const expected = ('0101 0403 0406 0501 0514 0525 1003 1225 1226 ' + list).split(' ').sort()
      const rows = await dates('DE', region)
      expect(rows.filter(date => date.startsWith('2026')).map(date => date.slice(5).replace('-', ''))).toEqual(expected)
      expect(rows).toHaveLength(expected.length * 3)
    }
    expect(await dates('DE', 'SN')).toEqual(expect.arrayContaining(['2027-11-17', '2028-11-22']))
  })

  it('uses the official regional exceptions and observed days', async () => {
    expect(await dates('GB', 'SCT')).toEqual(expect.arrayContaining(['2026-06-15', '2027-01-04', '2028-08-07']))
    expect(await dates('GB', 'EW')).not.toContain('2026-06-15')
    expect(await dates('GB', 'NI')).toContain('2026-07-13')
    expect(await dates('US', 'WA')).toEqual(expect.arrayContaining(['2026-11-27', '2027-12-31', '2028-11-10']))
    expect((await dates('US', 'HI')).filter(date => date === '2027-03-26')).toHaveLength(2)
    expect(await dates('US', 'HI')).not.toContain('2026-06-19')
    expect(await dates('CA', 'AB')).not.toContain('2027-09-30')
    expect(await dates('CA', 'BC')).toContain('2027-09-30')
    expect(await dates('AU', 'QLD')).toEqual(expect.arrayContaining(['2026-12-28', '2027-04-26', '2028-01-03']))
    expect(await dates('CH', 'GE')).toEqual(expect.arrayContaining(['2026-09-10', '2027-09-09', '2028-09-07']))
    expect(await dates('CH', 'ZH')).not.toContain('2027-01-02')
    for (const year of [2026, 2027, 2028]) {
      expect(await dates('FR', 'AM')).toContain(year + '-12-26')
      expect(await dates('FR', 'MET')).not.toContain(year + '-12-26')
      expect(await dates('IT')).toContain(year + '-10-04')
      expect((await dates('AT')).filter(date => date.startsWith(String(year)))).toHaveLength(13)
    }
  })

  it('generates sorted, named, unique, read-only local days with no alarms', async () => {
    for (const load of Object.values(tables)) {
      const rows = (await load()).default
      expect(new Set(rows.map(row => row.date + row.name)).size).toBe(rows.length)
      expect(rows.map(row => row.date)).toEqual(rows.map(row => row.date).sort())
      for (const row of rows) expect(en.Holidays).toHaveProperty(row.name)
      expect(holidayGridEvents(rows, 2029, 2030)).toEqual([])
      for (const event of holidayGridEvents(rows, 2026, 2028)) {
        expect(isPublicHolidayCalendar(event.calendarId)).toBe(true)
        expect(event.allDay).toBe(true)
        expect(event.alarms).toEqual([])
        const tomorrow = new Date(event.startDate)
        tomorrow.setDate(tomorrow.getDate() + 1)
        expect(event.endDate).toEqual(tomorrow)
      }
    }
  })
})
