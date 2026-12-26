import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from '@silentsuite/ui'

const hovers = (name: string) => screen.getByRole('button', { name }).className.split(/\s+/).filter((cls) => cls.includes('hover:bg-'))

// Outline and ghost buttons keep the page's text colour, which is light in dark mode.
describe('button hover on the dark theme', () => {
  it.each(['outline', 'ghost'] as const)('%s uses a theme colour, not a fixed light fill', (variant) => {
    render(<Button variant={variant}>Label</Button>)
    expect(hovers('Label')).toEqual(['hover:bg-[rgb(var(--muted))]/20'])
  })

  it("gives way to the caller's own hover in both themes", () => {
    render(<Button variant="outline" className="hover:bg-red-500/10">Cancel</Button>)
    expect(hovers('Cancel')).toEqual(['hover:bg-red-500/10'])
  })
})
