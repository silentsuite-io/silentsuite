import { expect, it } from 'vitest'
import { itemKey, parseVCalendar } from '@silentsuite/core/utils/ical-parser'
import { tasksFromFile } from '@silentsuite/core'
import fixture from '../../../../../../packages/core/fixtures/desktop-import-calendar.json'

it('agrees with desktop on calendar import families before assigning missing UIDs', () => {
  const text = fixture.lines.join('\r\n')
  const events = parseVCalendar(text, { keepMissingUid: true })
  expect(events.map(event => ({
    key: itemKey(event), title: event.summary, changes: event.overrides?.length ?? 0,
  }))).toEqual(fixture.events)
  expect(tasksFromFile(text).map(({ task }) => ({
    key: itemKey(task), title: task.title, changes: task.overrides?.length ?? 0,
  }))).toEqual(fixture.tasks)
})
