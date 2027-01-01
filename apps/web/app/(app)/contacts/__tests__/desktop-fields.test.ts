// @vitest-environment node
import { expect, it } from 'vitest'
import { getInitials, nameColor } from '../../../lib/contact-avatar'
import avatars from '../../../../../../packages/core/fixtures/contact-avatars.json'
import cases from '../../../../../../packages/core/fixtures/contact-fields.json'
import { changeProperty, extendedRows, properties } from '../contact-fields'

it('agrees with desktop on editable properties and keeps each original name', () => {
  expect(Object.fromEntries(cases.map(([field, name]) => [field, name]))).toEqual(properties)
  for (const [field, ...names] of cases) {
    for (const name of names) {
      const lines = [name + ';X-ID=1:M']
      const [row] = extendedRows(lines)
      expect(row.field).toBe(field)
      const changed = changeProperty(lines, row.field, row.index, { value: 'F' })
      expect(changed[0]).toContain(name + ';X-ID=1')
      expect(extendedRows(changed)[0].value).toBe('F')
    }
  }
})

it('agrees with desktop on structured initials and avatar colors', () => {
  for (const { displayName, given, family, initials, css } of avatars) {
    const name = { given, family, prefix: '', suffix: '' }
    expect(getInitials({ displayName, name })).toBe(initials)
    expect(nameColor(displayName)).toBe(css)
  }
})
