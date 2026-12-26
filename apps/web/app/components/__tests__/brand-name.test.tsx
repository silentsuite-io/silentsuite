import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllEnvs())

describe('BrandName', () => {
  it.each([
    ['true', 'SilentSuite'],
    ['', 'app.silentsuite.io'],
  ])('with NEXT_PUBLIC_SELF_HOSTED=%j shows %s', async (selfHosted, expected) => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', selfHosted)
    const { BrandName } = await import('../brand-name')

    const { container } = render(<BrandName accent="accent" name="name" />)

    expect(container).toHaveTextContent(expected)
  })
})
