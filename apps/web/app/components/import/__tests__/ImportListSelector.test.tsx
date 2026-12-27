import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import ImportListSelector from '../ImportListSelector'

it('passes a custom import color through even when all presets are in use', async () => {
  const create = vi.fn()
  const colors = ['#10b981', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#f97316']
  renderWithIntl(<ImportListSelector
    lists={colors.map(color => ({ id: color, name: color, color }))}
    selectedId="" onSelect={vi.fn()} onCreateNew={create} label="task list"
  />, { locale: 'de' })
  fireEvent.click(screen.getByText('Create new'))
  const name = screen.getByRole('textbox')
  fireEvent.change(name, { target: { value: 'Reisen' } })
  fireEvent.change(screen.getByLabelText('Eigene Farbe'), { target: { value: '#abcdef' } })
  fireEvent.keyDown(name, { key: 'Enter' })
  expect(create).toHaveBeenCalledWith('Reisen', '#abcdef')
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
})
