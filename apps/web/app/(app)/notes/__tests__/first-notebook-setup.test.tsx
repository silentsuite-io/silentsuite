import { act, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getMessagesForLocale } from '@/i18n/messages'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { SUPPORTED_LOCALES, type AppLocale } from '@/i18n/locale'
import { ensureFirstNotebook } from '@/app/lib/first-notebook'
import { FirstNotebookSetup } from '../first-notebook-setup'

const calls = vi.hoisted(() => ({ create: vi.fn(), canWrite: vi.fn(() => true), reconcile: vi.fn() }))
const platform = vi.hoisted(() => ({ ios: false }))
vi.mock('@/app/lib/ios-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/ios-store')>(),
  get isIOSStore() { return platform.ios },
}))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: calls.canWrite, subscriptionStatus: 'active' })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' }, collections: { notes: [] }, unavailableCollections: [], createCollection: calls.create,
    reconcileCollections: calls.reconcile,
  })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})

// The browser says what failed itself, so the store adds no toast of its own.
const QUIET = { suppressErrorToast: true }

// One account per case: the setup keeps a per-account record of attempts.
let accountCounter = 0

beforeEach(() => {
  accountCounter += 1
  platform.ios = false
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  calls.canWrite.mockReturnValue(true)
  calls.reconcile.mockReset().mockResolvedValue(undefined)
  calls.create.mockReset().mockImplementation(async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'notebook' }] } })
    return 'notebook'
  })
  useSyncStore.setState({ isOnline: true })
  useAuthStore.setState({ subscriptionStatus: 'active' })
  useEtebaseStore.setState({
    account: {} as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']>,
    accountFingerprint: `account-${accountCounter}`, isInitialized: true, restoreBlocked: false,
    collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
  })
})

describe('first notebook name', () => {
  it.each<[AppLocale, string]>([
    ['en', 'Personal Notes'],
    ['de', 'Persönliche Notizen'],
    ['it', 'Note personali'],
  ])('creates the first notebook in %s as %s', async (locale, name) => {
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale })
    await waitFor(() => expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', name, '#f59e0b', QUIET))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not create anything when the account already has a notebook', async () => {
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [{ uid: 'existing' }], preferences: [] } })
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale: 'de' })
    // A second call shares an attempt that is still running, so this waits until setup is done.
    await act(async () => expect(await ensureFirstNotebook(fingerprint, false, 'Personal Notes')).toBe('ready'))
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('creates nothing when the count drops to zero on an open page, and creates it when Notes opens again', async () => {
    useEtebaseStore.setState((state) => ({ collections: { ...state.collections, notes: [{ uid: 'existing' }] } }))
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    const view = renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />)
    await act(async () => {
      useEtebaseStore.setState((state) => ({ collections: { ...state.collections, notes: [] } }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(calls.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    view.unmount()
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />)
    await waitFor(() => expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', 'Personal Notes', '#f59e0b', QUIET))
  })

  it('creates nothing when a notebook was listed, its items failed, and the last notebook then goes away', async () => {
    useEtebaseStore.setState((state) => ({
      collections: { ...state.collections, notes: [{ uid: 'existing' }] },
      domainLoadState: { ...state.domainLoadState, notes: 'failed' },
    }))
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />)
    await act(async () => {
      useEtebaseStore.setState((state) => ({
        collections: { ...state.collections, notes: [] },
        domainLoadState: { ...state.domainLoadState, notes: 'loaded' },
      }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(calls.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('uses the language of the screen on the retry button too', async () => {
    calls.create.mockResolvedValueOnce(null)
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale: 'it' })
    const retry = await screen.findByRole('button', { name: /Riprova/i })
    retry.click()
    await waitFor(() => expect(calls.create).toHaveBeenCalledTimes(2))
    expect(calls.create).toHaveBeenLastCalledWith('notes', 'Note personali', '#f59e0b', QUIET)
  })
})

describe('an account that cannot create its first notebook yet', () => {
  const fingerprint = () => useEtebaseStore.getState().accountFingerprint as string

  it('says a read-only account gets its first notebook once write access is back, and creates it then', async () => {
    calls.canWrite.mockReturnValue(false)
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your account is currently read-only, so your first notebook can\u2019t be created yet. Notes creates it once write access is restored.')
    await Promise.resolve()
    expect(calls.create).not.toHaveBeenCalled()
    calls.canWrite.mockReturnValue(true)
    act(() => useAuthStore.setState({}))
    await waitFor(() => expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', 'Personal Notes', '#f59e0b', QUIET))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })

  it.each<[AppLocale, RegExp]>([
    ['de', /schreibgesch\u00fctzt/],
    ['it', /in sola lettura/],
  ])('says it in %s', (locale, text) => {
    calls.canWrite.mockReturnValue(false)
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale })
    expect(screen.getByRole('status')).toHaveTextContent(text)
  })

  it('shows nothing for a read-only account that already has a notebook', async () => {
    calls.canWrite.mockReturnValue(false)
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [{ uid: 'shared' }], preferences: [] } })
    const { container } = renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('names a failed notebook listing, creates nothing, and lists again before creating on Retry', async () => {
    calls.reconcile.mockRejectedValueOnce(new Error('listing failed'))
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your first notebook was not created: Notes could not load your notebook list from the server, and it creates one only after checking that you have none.')
    expect(calls.create).not.toHaveBeenCalled()
    act(() => screen.getByRole('button', { name: 'Retry' }).click())
    await waitFor(() => expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', 'Personal Notes', '#f59e0b', QUIET))
    expect(calls.reconcile).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('says the server did not confirm the first notebook when the create is not confirmed', async () => {
    calls.create.mockResolvedValueOnce(null)
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server did not confirm your first notebook. Notes checks the server for it before it creates another one.')
  })

  it('keeps saying the server did not confirm the notebook when the listing on Retry then fails', async () => {
    calls.create.mockResolvedValueOnce(null)
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    const notConfirmed = 'The server did not confirm your first notebook. Notes checks the server for it before it creates another one.'
    expect(await screen.findByRole('alert')).toHaveTextContent(notConfirmed)
    calls.reconcile.mockRejectedValueOnce(new Error('listing failed'))
    act(() => screen.getByRole('button', { name: 'Retry' }).click())
    await waitFor(() => expect(calls.reconcile).toHaveBeenCalledTimes(2))
    // The unconfirmed notebook may be on the server, so the line must not say that none was created.
    expect(await screen.findByRole('alert')).toHaveTextContent(notConfirmed)
    expect(calls.create).toHaveBeenCalledTimes(1)
  })

  it('keeps the line and the focused Retry button while the attempt runs, and says a repeated failure again', async () => {
    let answer: (uid: string | null) => void = () => {}
    calls.create.mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise<string | null>((resolve) => { answer = resolve }))
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    const first = await screen.findByRole('alert')
    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(retry).not.toHaveAttribute('aria-disabled')
    retry.focus()
    act(() => retry.click())
    await waitFor(() => expect(calls.create).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('alert')).toBe(first)
    expect(screen.getByRole('button', { name: 'Retry' })).toBe(retry)
    expect(retry).toHaveFocus()
    expect(retry).toHaveAttribute('aria-disabled', 'true')
    act(() => retry.click())
    expect(calls.reconcile).toHaveBeenCalledTimes(2)
    await act(async () => { answer(null) })
    // A new element, so a screen reader announces the same sentence again.
    await waitFor(() => expect(screen.getByRole('alert')).not.toBe(first))
    expect(screen.getByRole('alert')).toHaveTextContent(first.textContent as string)
    expect(screen.getByRole('button', { name: 'Retry' })).toBe(retry)
    expect(retry).toHaveFocus()
    expect(retry).not.toHaveAttribute('aria-disabled')
    expect(calls.create).toHaveBeenCalledTimes(2)
  })

  const TRY_AGAIN: Record<AppLocale, RegExp> = {
    en: /try again/i,
    de: /erneut/i,
    it: /riprova/i,
    ru: /повторите попытку|попробуйте (?:снова|ещ[её] раз)|повторить/iu,
  }
  it.each(SUPPORTED_LOCALES.flatMap(locale => [[locale, 'listing'], [locale, 'create']] as const))(
    'names the cause in %s, with no generic try again, when the %s fails', async (locale, step) => {
      if (step === 'listing') calls.reconcile.mockRejectedValueOnce(new Error('listing failed'))
      else calls.create.mockResolvedValueOnce(null)
      renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale })
      const alert = await screen.findByRole('alert')
      const messages = getMessagesForLocale(locale).AndroidNotes as Record<string, string>
      expect(alert).toHaveTextContent(messages[step === 'listing' ? 'setupListFailed' : 'setupNotConfirmed'])
      expect(alert.textContent).not.toMatch(TRY_AGAIN[locale])
    })

  it('asks for a connection while offline and creates nothing', async () => {
    useSyncStore.setState({ isOnline: false })
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(screen.getByRole('status')).toHaveTextContent('Connect to create your first notebook.')
    await Promise.resolve()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('asks for a connection, not write access, when the iPhone build reopens offline and read-only', async () => {
    platform.ios = true
    calls.canWrite.mockReturnValue(false)
    useAuthStore.setState({ subscriptionStatus: 'billing_unavailable' })
    useSyncStore.setState({ isOnline: false })
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(screen.getByRole('status')).toHaveTextContent('Connect to create your first notebook.')
    await Promise.resolve()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it.each<[string, boolean, 'cancelled' | 'billing_unavailable']>([
    ['offline after a check found it read-only', false, 'cancelled'],
    ['online', true, 'cancelled'],
    ['online with no access answer', true, 'billing_unavailable'],
  ])('keeps the read-only line on a read-only iPhone build %s', async (_, online, subscriptionStatus) => {
    platform.ios = true
    calls.canWrite.mockReturnValue(false)
    useAuthStore.setState({ subscriptionStatus })
    useSyncStore.setState({ isOnline: online })
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    expect(screen.getByRole('status')).toHaveTextContent(getMessagesForLocale('en').AndroidNotes.setupReadOnly)
    await Promise.resolve()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it.each(['unknown', 'failed'] as const)('creates nothing and shows nothing from a %s notebook read', async (status) => {
    useEtebaseStore.setState({ domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: status, preferences: 'unknown' } })
    const { container } = renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint()} />, { locale: 'en' })
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('keeps "taccuino" in the two Italian lines Android already had and says "blocco appunti" in the new ones', () => {
    const it = getMessagesForLocale('it').AndroidNotes as Record<string, string>
    for (const key of ['setupOffline', 'setupFailed']) expect(it[key], key).toMatch(/primo taccuino/)
    for (const key of ['setupReadOnly', 'setupListFailed', 'setupNotConfirmed']) {
      expect(it[key], key).toMatch(/primo blocco appunti/)
      expect(it[key], key).not.toMatch(/taccuino/)
    }
  })
})
