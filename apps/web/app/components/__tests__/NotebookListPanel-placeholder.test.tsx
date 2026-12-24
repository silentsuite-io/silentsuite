import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { unnamedNotebookName } from '@/app/lib/unnamed-notebook'
import { NotebookListPanel } from '../NotebookListPanel'

afterEach(() => { document.documentElement.lang = 'en' })

describe('names SilentSuite gives a notebook', () => {
  it.each([['en', 'Personal Notes'], ['de', 'Persönliche Notizen'], ['it', 'Note personali']] as const)(
    'names the placeholder shown before the notebooks are known in %s', (locale, name) => {
      useNotebookStore.getState().replaceListsFromRemote([])
      renderWithIntl(<NotebookListPanel />, { locale })
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    })

  it('leaves a notebook the user called Personal Notes as it is', () => {
    useNotebookStore.getState().replaceListsFromRemote([{ id: 'nb-1', name: 'Personal Notes', color: '#111', visible: true, accessLevel: 1 }])
    renderWithIntl(<NotebookListPanel />, { locale: 'de' })
    expect(screen.getByRole('button', { name: 'Personal Notes' })).toBeInTheDocument()
  })

  it.each([
    ['en', 'Personal Notes', 'Notebook 2'],
    ['de', 'Persönliche Notizen', 'Notizbuch 2'],
    ['it', 'Note personali', 'Blocco appunti 2'],
  ])('names a notebook without a name in %s', (lang, first, second) => {
    document.documentElement.lang = lang
    expect([unnamedNotebookName(0), unnamedNotebookName(1)]).toEqual([first, second])
  })
})
