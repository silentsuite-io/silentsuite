import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { StepPlanChoice } from '../components/step-plan-choice'

it.each([
  ['de', 'Tarif wählen', 'Kostenlos fortfahren', '+3 Monate'],
  ['it', 'Scegli il piano', 'Continua gratis', '+3 mesi'],
  ['ru', 'Выберите тариф', 'Продолжить бесплатно', '+3 месяца'],
] as const)('shows localized plans with the quoted price and partner bonus in %s', (locale, title, action, bonus) => {
  renderWithIntl(
    <StepPlanChoice busy={false} freeLocked={false} error={null}
      price={{ monthly: '€3', annual: '€36', partner: 'Example' }}
      onFree={vi.fn()} onPremium={vi.fn()} onBack={vi.fn()} />,
    { locale },
  )
  expect(screen.getByRole('heading', { name: title })).toBeVisible()
  expect(screen.getByRole('button', { name: action })).toBeEnabled()
  expect(screen.getByText(bonus)).toBeVisible()
  expect(screen.getByText(/Example/)).toBeVisible()
  expect(screen.getByText(/€36/)).toBeVisible()
})
