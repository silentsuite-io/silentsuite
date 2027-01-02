import * as matchers from '@testing-library/jest-dom/matchers'
import { cleanup } from '@testing-library/react'
import { afterEach, expect } from 'vitest'

expect.extend(matchers)

afterEach(() => {
  cleanup()
})

// A browser submits a form on Enter in its text field, unless the key confirms a word in an input method. jsdom does not.
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (event) => {
    const field = event.target
    if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (!(field instanceof HTMLInputElement) || !field.form) return
    const button = field.form.querySelector<HTMLButtonElement>('button:not([type=button]):not([type=reset])')
    if (button) button.click()
    else field.form.requestSubmit()
  })
}
