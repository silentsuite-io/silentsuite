import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { ConfirmDialog } from '../confirm-dialog'

describe('ConfirmDialog', () => {
  it('is exposed to assistive technology as a modal dialog named by its title', () => {
    renderWithIntl(<ConfirmDialog title="Delete note?" message="Gone for good." onConfirm={() => {}} onCancel={() => {}} />)

    // Found without the hidden option: neither the dialog nor its backdrop is aria-hidden.
    const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog).toHaveAccessibleDescription('Gone for good.')
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('opts its message out of page translation only when asked', () => {
    const { rerender } = renderWithIntl(<ConfirmDialog title="Delete note?" message="Gone for good." onConfirm={() => {}} onCancel={() => {}} />)
    expect(screen.getByText('Gone for good.')).not.toHaveAttribute('translate')

    rerender(<ConfirmDialog title="Delete note?" message="Gone for good." messageTranslate="no" onConfirm={() => {}} onCancel={() => {}} />)
    expect(screen.getByText('Gone for good.')).toHaveAttribute('translate', 'no')
  })

  it('confirms, cancels, and closes on backdrop click and Escape', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const { container } = renderWithIntl(
      <ConfirmDialog title="Delete note?" message="Gone for good." confirmLabel="Delete note" onConfirm={onConfirm} onCancel={onCancel} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(container.firstElementChild!)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(3)
  })

  it('lets long text scroll and actions wrap on narrow screens with enlarged text', () => {
    renderWithIntl(
      <ConfirmDialog
        title="Notizbuch löschen?"
        message="„Work“ und die 2 darin enthaltenen Notizen werden gelöscht. Das kann nicht rückgängig gemacht werden. Das Notizbuch und seine Notizen bleiben verschlüsselt auf dem Server gespeichert."
        cancelLabel="Abbrechen"
        confirmLabel="Notizbuch löschen"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    )

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('max-h-full', 'overflow-y-auto', '[overflow-wrap:anywhere]')
    const cancel = within(dialog).getByRole('button', { name: 'Abbrechen' })
    expect(cancel.parentElement).toHaveClass('flex-wrap')
    expect(cancel.parentElement).toContainElement(within(dialog).getByRole('button', { name: 'Notizbuch löschen' }))
  })

  it('gives both buttons a mobile-only 44px height', () => {
    renderWithIntl(<ConfirmDialog title="Delete note?" message="Gone for good." onConfirm={() => {}} onCancel={() => {}} />)
    for (const name of ['Cancel', 'Delete']) {
      const button = screen.getByRole('button', { name })
      expect(button.className).toContain('max-md:min-h-[44px]')
      expect(button.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
    }
  })
})
