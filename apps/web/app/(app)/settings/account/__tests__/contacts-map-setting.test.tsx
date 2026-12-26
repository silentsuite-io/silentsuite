import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactsMapSetting } from '../contacts-map-setting'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: false, contactsMapModes: {} })
  useEtebaseStore.setState({ accountFingerprint: 'account-a' })
})

describe('Account contacts map', () => {
  it('is off by default, shows Show cities only while on, and turning it off clears cities', async () => {
    renderWithIntl(<ContactsMapSetting />)
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    expect(map).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    await waitFor(() => expect(map).toBeEnabled())
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'countries' })
    const cities = screen.getByRole('switch', { name: 'Show cities' })
    expect(cities).not.toBeChecked()
    fireEvent.click(cities)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'cities' })
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({})
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    fireEvent.click(map)
    expect(screen.getByRole('switch', { name: 'Show cities' })).not.toBeChecked()
  })

  it('reports a failed save and keeps the previous choice', async () => {
    renderWithIntl(<ContactsMapSetting />)
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    await waitFor(() => expect(map).toBeEnabled())
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    fireEvent.click(map)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save this setting')
    expect(map).not.toBeChecked()
  })

  it('shows only the current account choice', async () => {
    useExperimentalStore.setState({ hydrated: true, contactsMapModes: { 'account-b': 'cities' } })
    renderWithIntl(<ContactsMapSetting />)
    expect(screen.getByRole('switch', { name: 'Contacts map' })).not.toBeChecked()
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Show cities' })).toBeChecked())
  })
})
