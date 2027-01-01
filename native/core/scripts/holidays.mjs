// SPDX-License-Identifier: AGPL-3.0-only
// Generate the offline desktop resource from the same tables and captions as the web app.
// From native/core, run node --experimental-strip-types scripts/holidays.mjs after updating them.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const web = resolve(process.argv[2] ?? '../../apps/web')
const { regions, tables } = await import(pathToFileURL(resolve(web, 'app/lib/public-holidays.ts')))
const read = file => JSON.parse(readFileSync(resolve(web, file), 'utf8'))
const languages = ['en', 'de', 'it']
const messages = languages.map(lang => read('messages/' + lang + '.json'))
const names = languages.map(lang => new Intl.DisplayNames([lang], { type: 'region' }))
const countries = Object.keys(tables).map(code => ({
  code,
  names: names.map(display => display.of(code)),
  regions: Object.entries(regions[code]).map(([key, name]) => ({
    code: key, names: messages.map(m => code === 'FR' && key === 'MET' ? m.Navigation.publicHolidaysMainland : name),
  })),
  days: read('app/lib/holidays/' + code + '.json').map(({ date, name, regions }) => {
    const [year, month, day] = date.split('-').map(Number)
    const titles = messages.map(m => m.Holidays[name])
    if (titles.some(title => !title)) throw new Error('Missing holiday name: ' + name)
    return { date: { year, month, day }, regions, key: name, titles }
  }),
}))
writeFileSync(new URL('../src/holidays.json', import.meta.url), '[\n' + countries.map(c => JSON.stringify(c)).join(',\n') + '\n]\n')
