import { afterEach, expect, it } from 'vitest'
import { ACCENT_STORAGE_KEY } from '../appearance'
import { ANDROID_APPEARANCE_INIT_SCRIPT, applyPhonePalette } from '../android-accent'

const root = document.documentElement
function paint(palette: string) {
  const marker = document.createComment('android-accent:' + palette)
  document.insertBefore(marker, root)
  try {
    new Function(ANDROID_APPEARANCE_INIT_SCRIPT)()
  } finally {
    marker.remove()
  }
}

afterEach(() => {
  root.removeAttribute('data-accent')
  root.removeAttribute('style')
  localStorage.clear()
})

it('uses the system colour before hydration and updates it without changing the saved choice', () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, 'phone')
  paint('534abc'.repeat(11))
  expect(root.dataset.accent).toBe('phone')
  const shade = () => root.style.getPropertyValue('--phone-accent-600')
  const initial = shade()
  expect(initial).toMatch(/^\d+ \d+ \d+$/)
  applyPhonePalette('f79624'.repeat(11))
  expect(shade()).not.toBe(initial)
  expect(root.dataset.accent).toBe('phone')
})

it('ignores malformed colours and leaves presets alone', () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, 'phone')
  paint('z'.repeat(66))
  expect(root.dataset.accent).toBeUndefined()
  expect(root.style.length).toBe(0)
  localStorage.setItem(ACCENT_STORAGE_KEY, 'pink')
  paint('aaaaaa'.repeat(11))
  expect(root.dataset.accent).toBe('pink')
})
