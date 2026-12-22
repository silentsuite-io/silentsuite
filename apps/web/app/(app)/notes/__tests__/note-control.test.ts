import { describe, expect, it } from 'vitest'
import { NOTE_CONTROL, NOTE_CONTROL_HEIGHT } from '../note-control'

describe('the size of the controls around an open note', () => {
  it('is 40px with a mouse and 44px below md or with a coarse pointer, for a button', () => {
    const tokens = NOTE_CONTROL.split(' ')
    expect(tokens).toEqual(expect.arrayContaining([
      'min-h-10', 'min-w-10',
      'max-md:min-h-[44px]', 'max-md:min-w-[44px]',
      '[@media(pointer:coarse)]:min-h-[44px]', '[@media(pointer:coarse)]:min-w-[44px]',
    ]))
    // The shared 44px-everywhere utility is not part of it: Calendar and Contacts keep it.
    expect(tokens).not.toContain('touch-target')
    // Centers an icon or a label, as touch-target does.
    expect(tokens).toEqual(expect.arrayContaining(['flex', 'items-center', 'justify-center']))
  })

  it('is the same two heights for the notebook select', () => {
    expect(NOTE_CONTROL_HEIGHT.split(' ')).toEqual(['h-10', 'max-md:h-[44px]', '[@media(pointer:coarse)]:h-[44px]'])
  })
})
