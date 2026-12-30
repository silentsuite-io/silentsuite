// Named, full-day holidays only. See app/lib/holidays/README.md for scope and sources.
// Each entry is MMDD, or one MMDD per year starting in 2026 (- means absent).
import { writeFileSync } from 'node:fs'

const newYear = '0101'
const friday = '0403 0326 0414'
const sunday = '0405 0328 0416'
const monday = '0406 0329 0417'
const ascension = '0514 0506 0525'
const whitMonday = '0525 0517 0605'
const corpus = '0604 0527 0615'
const western = { newYear, monday, labour: '0501', ascension, whitMonday, christmas: '1225' }
const catholic = { epiphany: '0106', assumption: '0815', saints: '1101', immaculate: '1208' }
const us = {
  newYear: '0101 0101 -', king: '0119 0118 0117', presidents: '0216 0215 0221',
  memorial: '0525 0531 0529', independence: '0703 0705 0704', labor: '0907 0906 0904',
  veterans: '1111 1111 1110', thanksgiving: '1126 1125 1123', christmas: '1225 1224 1225',
}
const canada = {
  newYear, family: '0216 0215 0221', friday, victoria: '0518 0524 0522', canada: '0701',
  labour: us.labor, thanksgiving: '1012 1011 1009', remembrance: '1111', christmas: '1225',
}
const uk = {
  newYear: '0101 0101 0103', friday, may: '0504 0503 0501', spring: '0525 0531 0529',
  christmas: '1225 1227 1225', boxing: '1228 1228 1226',
}
const swiss = { newYear, friday, monday, ascension, whitMonday, swiss: '0801', christmas: '1225' }
const tables = {
  DE: [
    ['', { ...western, friday, unity: '1003', second: '1226' }],
    ['BW BY ST', { epiphany: '0106' }],
    ['BE MV', { women: '0308' }],
    ['BB', { sunday, whitSunday: '0524 0516 0604' }],
    ['BW BY HE NW RP SL', { corpus }],
    ['SL', { assumption: '0815' }],
    ['TH', { children: '0920' }],
    ['BB HB HH MV NI SN ST SH TH', { reformation: '1031' }],
    ['BW BY NW RP SL', { saints: '1101' }],
    ['SN', { repentance: '1118 1117 1122' }],
  ],
  AT: [['', { ...western, ...catholic, corpus, austria: '1026', stephen: '1226' }]],
  IT: [['', { newYear, ...catholic, sunday, monday, liberation: '0425', labour: '0501', republic: '0602',
    francis: '1004', christmas: '1225', stephen: '1226' }]],
  FR: [
    ['', { ...western, victory: '0508', bastille: '0714', assumption: '0815', saints: '1101', armistice: '1111' }],
    ['AM', { stephen: '1226' }],
  ],
  CH: [['', swiss], ['ZH', { labour: '0501', second: '1226' }],
    ['GE', { geneva: '0910 0909 0907', restoration: '1231' }]],
  GB: [
    ['', uk], ['EW NI', { monday, summer: '0831 0830 0828' }],
    ['NI', { patrick: '0317', boyne: '0713 0712 0712' }],
    ['SCT', { january: '0102 0104 0104', cup: '0615 - -', summer: '0803 0802 0807', andrew: '1130' }],
  ],
  US: [
    ['', us], ['', { newYear: '- 1231 -' }],
    ['WA', { juneteenth: '0619 0618 0619', heritage: '1127 1126 1124' }],
    ['HI', { kuhio: '0326 0326 0327', friday, kamehameha: '0611 0611 0612',
      statehood: '0821 0820 0818', election: '1103 - 1107' }],
  ],
  CA: [['', canada], ['BC', { bc: '0803 0802 0807', reconciliation: '0930' }]],
  AU: [
    ['QLD', { newYear, australia: '0126', friday, saturday: '0404 0327 0415', sunday, monday,
      anzac: '0425 0426 0425', labour: uk.may, birthday: '1005 1004 1002', christmas: '1225', boxing: '1226' }],
    ['QLD', { newYear: '- - 0103', christmas: '- 1227 -', boxing: '1228 1228 -' }],
  ],
}

for (const [country, groups] of Object.entries(tables)) {
  const rows = []
  for (const [regions, holidays] of groups) {
    for (const [name, dates] of Object.entries(holidays)) {
      const days = dates.split(' ')
      for (let i = 0; i < 3; i++) {
        const day = days.length === 1 ? days[0] : days[i]
        if (day !== '-') rows.push({ date: `${2026+i}-${day.slice(0,2)}-${day.slice(2)}`, name, regions })
      }
    }
  }
  rows.sort((a,b) => a.date.localeCompare(b.date))
  const file = new URL(`../app/lib/holidays/${country}.json`, import.meta.url)
  writeFileSync(file, '[\n' + rows.map(row => '  ' + JSON.stringify(row)).join(',\n') + '\n]\n')
}
