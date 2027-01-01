import { describe, expect, it } from 'vitest'
import { holidayGridEvents, holidayYears, isHolidayCountry, isPublicHolidayCalendar, regions, selectHolidays, tables, type HolidayCountry } from '../public-holidays'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import en from '@/messages/en.json'

async function dates(country: HolidayCountry, region: string | null = null) {
  return selectHolidays((await tables[country]()).default, country, region).map(row => row.date)
}

describe('local holidays', () => {
  it('rejects unknown and incomplete selections, including older national preferences', async () => {
    expect(isHolidayCountry('IN')).toBe(false)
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

describe('official regional schedules', () => {
  it('requires a region throughout each regional calendar, even before an import completes', async () => {
    expect(Object.keys(tables)).toHaveLength(24)
    expect(Object.keys(regions.US).sort()).toEqual(
      'AK AL AR AZ CA CO CT DC DE FL GA HI IA ID IL IN KS KY LA MA MD ME MI MN MO MS MT NC ND NE NH NJ NM NV NY OH OK OR PA RI SC SD TN TX UT VA VT WA WI WV WY'.split(' '),
    )
    for (const [country, count] of Object.entries({ CA: 13, AU: 8, CH: 26, ES: 26, NZ: 12 })) {
      expect(Object.keys(regions[country])).toHaveLength(count)
    }
    for (const code of Object.keys(tables) as HolidayCountry[]) {
      const rows = (await tables[code]()).default
      for (const row of rows) {
        for (const region of row.regions.split(' ').filter(Boolean)) expect(Object.keys(regions[code])).toContain(region)
      }
      const choices = Object.keys(regions[code])
      for (const region of choices.length ? choices : [null]) {
        const selected = selectHolidays(rows, code, region)
        const years = holidayYears(selected)
        expect(years?.first).toBe(2026)
        for (let year = 2026; year <= years!.last; year++) {
          const annual = selected.filter(row => row.date.startsWith(String(year)))
          expect(annual.length).toBeGreaterThanOrEqual(5)
          if (code === 'ES') expect(annual).toHaveLength(12)
        }
      }
    }
  })

  it('uses the published Spanish replacements including island and Aran exceptions', async () => {
    const andalusia = await dates('ES', 'AN')
    expect(andalusia).toEqual(expect.arrayContaining(['2026-11-02', '2026-12-07', '2027-08-16']))
    expect(andalusia.some(day => day.startsWith('2028'))).toBe(false)
    expect(await dates('ES', 'ARA')).toContain('2027-06-17')
    expect(await dates('ES', 'ARA')).not.toContain('2027-03-29')
    expect(await dates('ES', 'CT')).toContain('2027-03-29')
    expect(await dates('ES', 'TF')).toContain('2026-02-02')
    expect(await dates('ES', 'GC')).not.toContain('2026-02-02')
  })

  it('preserves local exceptions and never extrapolates annual decisions', async () => {
    expect(await dates('US', 'UT')).toContain('2026-06-15')
    expect(await dates('US', 'UT')).toContain('2027-06-18')
    expect(await dates('US', 'UT')).not.toContain('2027-06-21')
    expect(await dates('US', 'WV')).toEqual(expect.arrayContaining(['2026-12-24', '2026-12-31']))
    expect(await dates('US', 'MS')).not.toContain('2027-01-01')
    expect(await dates('US', 'WY')).toContain('2026-07-03')
    expect(await dates('US', 'TN')).toContain('2027-12-27')
    expect(await dates('US', 'MT')).not.toContain('2026-11-03')
    expect(await dates('US', 'RI')).toContain('2026-07-06')
    expect(await dates('US', 'RI')).toContain('2026-11-03')
    expect(await dates('US', 'IL')).toContain('2027-12-31')
    expect(await dates('US', 'CA')).toContain('2026-07-04')
    expect(await dates('US', 'DC')).toContain('2026-04-16')
    expect(await dates('US', 'NY')).toContain('2027-11-02')
    expect(await dates('CH', 'GL')).toContain('2026-04-09')
    expect(await dates('CH', 'AI')).not.toContain('2026-12-26')
    expect(await dates('CA', 'ON')).toContain('2026-12-26')
    expect(await dates('AU', 'VIC')).not.toContain('2027-01-01')
    expect(await dates('AU', 'WA')).not.toContain('2028-01-01')
    expect(await dates('JP')).toEqual(expect.arrayContaining(['2026-09-22', '2027-03-22']))
    expect(await dates('JP')).not.toContain('2028-01-01')
    expect(await dates('HU')).toContain('2026-12-24')
    expect(await dates('NZ', 'AKL')).toContain('2027-02-01')
    expect(await dates('IE')).not.toContain('2026-04-03')
    expect(await dates('GR')).not.toContain('2027-05-01')
  })
})
