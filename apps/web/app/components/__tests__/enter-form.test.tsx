import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { EnterForm } from '../enter-form'

it('runs its action on Enter, not while the key is held, and keeps the text out of the browser history', () => {
  const onEnter = vi.fn()
  const outer = vi.fn()
  render(<div onSubmit={outer}><EnterForm onEnter={onEnter}><input /></EnterForm></div>)
  const field = screen.getByRole<HTMLInputElement>('textbox')
  fireEvent.keyDown(field, { key: 'Enter', repeat: true })
  expect(onEnter).not.toHaveBeenCalled()
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(onEnter).toHaveBeenCalledOnce()
  // The page is not left, and a form around the field is not submitted with it.
  expect(fireEvent.submit(field.form!)).toBe(false)
  expect(outer).not.toHaveBeenCalled()
  expect(field.form).toHaveAttribute('autocomplete', 'off')
})
