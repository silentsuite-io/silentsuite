import { expect, it } from 'vitest'
import { getLabelColor, labelTextColor } from '../use-label-color-store'
import examples from '../../../../../packages/core/fixtures/desktop-labels.json'

it('agrees with desktop on label keys, colors and text contrast', () => {
  for (const { label, custom, key, background, foreground } of examples) {
    expect(label.trim().toLowerCase()).toBe(key)
    const color = getLabelColor(label, custom ? { [key]: custom } : {})
    expect(color).toBe(background)
    expect(labelTextColor(color)).toBe(foreground)
  }
})
