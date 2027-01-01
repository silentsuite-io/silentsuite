import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { ACCENT_STORAGE_KEY, CONTRAST_STORAGE_KEY } from '@/app/lib/appearance'
import { AppearanceSetting } from '../appearance-setting'

const root = document.documentElement

function renderSetting(android = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
      <AppearanceSetting android={android} />
    </NextIntlClientProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  root.style.removeProperty('--phone-accent-600')
  root.removeAttribute('data-accent')
  root.removeAttribute('data-contrast')
})

describe('AppearanceSetting', () => {
  it('keeps six colours on Android without a system palette', () => {
    renderSetting(true)
    expect(screen.getAllByRole('radio')).toHaveLength(6)
  })

  it('keeps the phone choice when contrast changes and lets a preset replace it', () => {
    root.style.setProperty('--phone-accent-600', '60 80 110')
    renderSetting(true)
    fireEvent.click(screen.getByRole('radio', { name: 'Like my phone' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Increase contrast' }))
    expect(root.dataset.accent).toBe('phone')
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('phone')
    fireEvent.click(screen.getByRole('radio', { name: 'Blue' }))
    expect(root.dataset.accent).toBe('blue')
  })

  it('starts on the original look with an independent contrast switch and six accents', () => {
    renderSetting()
    const contrast = screen.getByRole('switch', { name: 'Increase contrast' })
    expect(contrast).not.toBeChecked()
    const radios = screen.getAllByRole('radio')
    expect(radios.map((radio) => radio.getAttribute('value'))).toEqual(['emerald', 'cyan', 'blue', 'violet', 'pink', 'graphite'])
    expect(screen.getByRole('radio', { name: 'Emerald (original)' })).toBeChecked()
    expect(screen.getByRole('radiogroup', { name: 'Accent colour' })).toHaveAccessibleDescription(/in this browser only/)
    // Keyboard focus uses the focus-ring role (3:1 or more on the card in every appearance).
    for (const control of [contrast, ...radios]) expect(control.className).toContain('focus-visible:outline-[rgb(var(--focus-ring))]')
  })

  it('saves and applies each choice without changing the other', () => {
    renderSetting()
    fireEvent.click(screen.getByRole('radio', { name: 'Violet' }))
    expect(root.getAttribute('data-accent')).toBe('violet')
    expect(root.hasAttribute('data-contrast')).toBe(false)
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('violet')

    fireEvent.click(screen.getByRole('switch', { name: 'Increase contrast' }))
    expect(root.getAttribute('data-contrast')).toBe('more')
    expect(root.getAttribute('data-accent')).toBe('violet')
    expect(localStorage.getItem(CONTRAST_STORAGE_KEY)).toBe('more')

    fireEvent.click(screen.getByRole('radio', { name: 'Emerald (original)' }))
    expect(root.hasAttribute('data-accent')).toBe(false)
    expect(root.getAttribute('data-contrast')).toBe('more')
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBeNull()
  })

  it('shows the stored choices after a reload', () => {
    localStorage.setItem(ACCENT_STORAGE_KEY, 'blue')
    localStorage.setItem(CONTRAST_STORAGE_KEY, 'more')
    renderSetting()
    expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Increase contrast' })).toBeChecked()
  })

  it('keeps a choice made in another tab when this one changes the other setting', () => {
    renderSetting()
    localStorage.setItem(ACCENT_STORAGE_KEY, 'blue')
    fireEvent.click(screen.getByRole('switch', { name: 'Increase contrast' }))
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('blue')
    expect(localStorage.getItem(CONTRAST_STORAGE_KEY)).toBe('more')
    expect(root.getAttribute('data-accent')).toBe('blue')
    expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked()
  })

  it('reports a storage failure and leaves the page as it was', () => {
    renderSetting()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    fireEvent.click(screen.getByRole('radio', { name: 'Pink' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save this setting.')
    expect(root.hasAttribute('data-accent')).toBe(false)
    expect(screen.getByRole('radio', { name: 'Emerald (original)' })).toBeChecked()
  })
})
