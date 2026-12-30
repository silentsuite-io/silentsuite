import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// SIGNUP-18: phones hide the stepper's per-step labels, so a "Step N of M: <label>" line
// names the current step below the sm breakpoint, using the same labels as desktop.

vi.mock('../../../../../../packages/core/node_modules/etebase', () => ({
  Account: { signup: vi.fn(), login: vi.fn(), restore: vi.fn() },
  getPrettyFingerprint: vi.fn(() => 'synthetic fingerprint'),
}))
vi.mock('@/app/lib/secure-storage', () => ({
  secureGet: vi.fn(async () => null),
  secureSet: vi.fn(async () => {}),
  secureRemove: vi.fn(), secureClear: vi.fn(), migrateFromLocalStorage: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('@/app/components/stripe-payment-form', () => ({ default: () => null }))

afterEach(() => {
  vi.unstubAllEnvs()
})

async function firstStepLine(selfHosted: 'true' | 'false', locale: 'de' | 'it' | 'ru' | 'en' = 'en') {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', selfHosted)
  vi.stubEnv('NEXT_PUBLIC_ETEBASE_SERVER_URL', '')
  delete process.env.NEXT_PUBLIC_OWNER_REGISTRATION
  const { default: SignupPage } = await import('../page')
  render(<SignupPage />, { locale })
  return screen.findByTestId('signup-mobile-step-label')
}

describe('sign-up mobile step label (SIGNUP-18)', () => {
  it('counts all four hosted steps from the first screen, on phones only', async () => {
    const line = await firstStepLine('false')
    expect(line.textContent).toBe('Step 1 of 4: Email')
    expect(line.className.split(' ')).toContain('sm:hidden')
  })

  it.each([
    ['de', 'Konto erstellen', 'Schritt 1 von 4: E-Mail'],
    ['it', 'Crea il tuo account', 'Passaggio 1 di 4: Email'],
    ['ru', 'Создайте аккаунт', 'Шаг 1 из 4: Электронная почта'],
  ] as const)('shows the hosted form in %s', async (locale, title, label) => {
    expect(await firstStepLine('false', locale)).toHaveTextContent(label)
    expect(screen.getByRole('heading', { name: title })).toBeVisible()
  })

  it('shows the self-host steps from the first screen on a self-hosted server', async () => {
    expect((await firstStepLine('true')).textContent).toBe('Step 1 of 3: Account')
  })

  it.each([
    ['de', 'Schritt 1 von 3: Konto', 'Selbsthosting', 'Einrichtung'],
    ['it', 'Passaggio 1 di 3: Account', 'Self-hosting', 'Configurazione'],
    ['ru', 'Шаг 1 из 3: Аккаунт', 'Свой сервер', 'Настройка'],
  ] as const)('shows the self-host steps in %s', async (locale, first, second, third) => {
    expect(await firstStepLine('true', locale)).toHaveTextContent(first)
    expect(screen.getAllByText(second)).not.toHaveLength(0)
    expect(screen.getAllByText(third)).not.toHaveLength(0)
  })
})
