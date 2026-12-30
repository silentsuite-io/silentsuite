// The same pinned tables ship with web, Android and desktop builds. No network input.
import { readFileSync, writeFileSync } from 'node:fs'

const input = readFileSync(new URL('./holiday-dates.txt', import.meta.url), 'utf8')
const tables = new Map()
let country
for (const line of input.split(/\r?\n/)) {
  if (!line || line.startsWith('#')) continue
  if (/^\[[A-Z]{2}\]$/.test(line)) {
    country = line.slice(1, 3)
    if (tables.has(country)) throw new Error(`Duplicate country: ${country}`)
    tables.set(country, [])
    continue
  }
  const [name, dates, ...regions] = line.split(' ')
  for (const day of dates.split(',')) {
    const date = `20${day.slice(0, 2)}-${day.slice(2, 4)}-${day.slice(4)}`
    if (!/^\d{6}$/.test(day) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new Error(`Invalid holiday: ${line}`)
    }
    tables.get(country).push({ date, name, regions: regions.join(' ') })
  }
}

for (const [code, rows] of tables) {
  rows.sort((a, b) => a.date.localeCompare(b.date))
  const file = new URL(`../app/lib/holidays/${code}.json`, import.meta.url)
  writeFileSync(file, '[\n' + rows.map(row => '  ' + JSON.stringify(row)).join(',\n') + '\n]\n')
}
