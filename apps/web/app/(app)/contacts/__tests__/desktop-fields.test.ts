// @vitest-environment node
import { expect, it } from 'vitest'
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
