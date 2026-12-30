import type { CalendarEvent } from '@silentsuite/core'

export const PUBLIC_HOLIDAY_CALENDAR_ID = 'public-holidays'

export const regions: Record<string, Record<string, string>> = {
  DE: {
    BW: 'Baden-Württemberg', BY: 'Bayern', BE: 'Berlin', BB: 'Brandenburg', HB: 'Bremen',
    HH: 'Hamburg', HE: 'Hessen', MV: 'Mecklenburg-Vorpommern', NI: 'Niedersachsen',
    NW: 'Nordrhein-Westfalen', RP: 'Rheinland-Pfalz', SL: 'Saarland', SN: 'Sachsen',
    ST: 'Sachsen-Anhalt', SH: 'Schleswig-Holstein', TH: 'Thüringen',
  },
  FR: { AM: 'Alsace-Moselle', MET: 'France métropolitaine' },
  GB: { EW: 'England and Wales', NI: 'Northern Ireland', SCT: 'Scotland' },
  AT: {},
  AU: {
    'ACT': 'Australian Capital Territory',
    'NSW': 'New South Wales',
    'NT': 'Northern Territory',
    'QLD': 'Queensland',
    'SA': 'South Australia',
    'TAS': 'Tasmania',
    'VIC': 'Victoria',
    'WA': 'Western Australia'
  },
  BE: {},
  CA: {
    'AB': 'Alberta',
    'BC': 'British Columbia',
    'MB': 'Manitoba',
    'NB': 'New Brunswick',
    'NL': 'Newfoundland and Labrador',
    'NS': 'Nova Scotia',
    'NT': 'Northwest Territories',
    'NU': 'Nunavut',
    'ON': 'Ontario',
    'PE': 'Prince Edward Island',
    'QC': 'Quebec',
    'SK': 'Saskatchewan',
    'YT': 'Yukon'
  },
  CH: {
    'AG': 'Aargau',
    'AI': 'Appenzell Innerrhoden',
    'AR': 'Appenzell Ausserrhoden',
    'BE': 'Bern',
    'BL': 'Basel-Landschaft',
    'BS': 'Basel-Stadt',
    'FR': 'Fribourg',
    'GE': 'Genève',
    'GL': 'Glarus',
    'GR': 'Graubünden',
    'JU': 'Jura',
    'LU': 'Luzern',
    'NE': 'Neuchâtel',
    'NW': 'Nidwalden',
    'OW': 'Obwalden',
    'SG': 'St. Gallen',
    'SH': 'Schaffhausen',
    'SO': 'Solothurn',
    'SZ': 'Schwyz',
    'TG': 'Thurgau',
    'TI': 'Ticino',
    'UR': 'Uri',
    'VD': 'Vaud',
    'VS': 'Valais',
    'ZG': 'Zug',
    'ZH': 'Zürich'
  },
  CZ: {},
  DK: {},
  ES: {
    'AN': 'Andalucía',
    'AR': 'Aragón',
    'AS': 'Asturias',
    'IB': 'Illes Balears',
    'CB': 'Cantabria',
    'CM': 'Castilla-La Mancha',
    'CL': 'Castilla y León',
    'CT': 'Cataluña (excepto Arán)',
    'EX': 'Extremadura',
    'GA': 'Galicia',
    'MD': 'Comunidad de Madrid',
    'MC': 'Región de Murcia',
    'NC': 'Navarra',
    'PV': 'País Vasco',
    'RI': 'La Rioja',
    'VC': 'Comunitat Valenciana',
    'CE': 'Ciudad de Ceuta',
    'ML': 'Ciudad de Melilla',
    'ARA': 'Arán',
    'EH': 'Canarias · El Hierro',
    'FV': 'Canarias · Fuerteventura',
    'GC': 'Canarias · Gran Canaria',
    'LG': 'Canarias · La Gomera',
    'LP': 'Canarias · La Palma',
    'LZ': 'Canarias · Lanzarote y La Graciosa',
    'TF': 'Canarias · Tenerife'
  },
  FI: {},
  GR: {},
  HU: {},
  IE: {},
  IT: {},
  JP: {},
  NL: {},
  NO: {},
  NZ: {
    'AKL': 'Auckland',
    'TKI': 'Taranaki',
    'HKB': 'Hawke’s Bay',
    'WGN': 'Wellington',
    'MBH': 'Marlborough',
    'NSN': 'Nelson',
    'CAN': 'Canterbury',
    'SC': 'South Canterbury',
    'WTC': 'Westland',
    'OTA': 'Otago',
    'STL': 'Southland',
    'CIT': 'Chatham Islands'
  },
  PL: {},
  PT: {},
  SE: {},
  US: {
    'AL': 'Alabama',
    'AK': 'Alaska',
    'AZ': 'Arizona',
    'AR': 'Arkansas',
    'CA': 'California',
    'CO': 'Colorado',
    'CT': 'Connecticut',
    'DE': 'Delaware',
    'DC': 'District of Columbia',
    'FL': 'Florida',
    'GA': 'Georgia',
    'HI': 'Hawaiʻi',
    'ID': 'Idaho',
    'IL': 'Illinois',
    'IN': 'Indiana',
    'IA': 'Iowa',
    'KS': 'Kansas',
    'KY': 'Kentucky',
    'LA': 'Louisiana',
    'ME': 'Maine',
    'MD': 'Maryland',
    'MA': 'Massachusetts',
    'MI': 'Michigan',
    'MN': 'Minnesota',
    'MS': 'Mississippi',
    'MO': 'Missouri',
    'MT': 'Montana',
    'NE': 'Nebraska',
    'NV': 'Nevada',
    'NH': 'New Hampshire',
    'NJ': 'New Jersey',
    'NM': 'New Mexico',
    'NY': 'New York',
    'NC': 'North Carolina',
    'ND': 'North Dakota',
    'OH': 'Ohio',
    'OK': 'Oklahoma',
    'OR': 'Oregon',
    'PA': 'Pennsylvania',
    'RI': 'Rhode Island',
    'SC': 'South Carolina',
    'SD': 'South Dakota',
    'TN': 'Tennessee',
    'TX': 'Texas',
    'UT': 'Utah',
    'VT': 'Vermont',
    'VA': 'Virginia',
    'WA': 'Washington',
    'WV': 'West Virginia',
    'WI': 'Wisconsin',
    'WY': 'Wyoming'
  },
}

export const tables = {
  AT: () => import('./holidays/AT.json'),
  AU: () => import('./holidays/AU.json'),
  BE: () => import('./holidays/BE.json'),
  CA: () => import('./holidays/CA.json'),
  CH: () => import('./holidays/CH.json'),
  CZ: () => import('./holidays/CZ.json'),
  DE: () => import('./holidays/DE.json'),
  DK: () => import('./holidays/DK.json'),
  ES: () => import('./holidays/ES.json'),
  FI: () => import('./holidays/FI.json'),
  FR: () => import('./holidays/FR.json'),
  GB: () => import('./holidays/GB.json'),
  GR: () => import('./holidays/GR.json'),
  HU: () => import('./holidays/HU.json'),
  IE: () => import('./holidays/IE.json'),
  IT: () => import('./holidays/IT.json'),
  JP: () => import('./holidays/JP.json'),
  NL: () => import('./holidays/NL.json'),
  NO: () => import('./holidays/NO.json'),
  NZ: () => import('./holidays/NZ.json'),
  PL: () => import('./holidays/PL.json'),
  PT: () => import('./holidays/PT.json'),
  SE: () => import('./holidays/SE.json'),
  US: () => import('./holidays/US.json'),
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

/** Tables contain consecutive full years, but the last published year varies by region. */
export function holidayYears(holidays: PublicHoliday[]) {
  if (!holidays.length) return null
  const first = Number(holidays[0].date.slice(0, 4))
  const last = Number(holidays[holidays.length - 1].date.slice(0, 4))
  return { first, last, label: first === last ? String(first) : `${first}–${last}` }
}
