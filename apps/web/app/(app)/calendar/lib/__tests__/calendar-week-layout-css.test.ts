import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const globalsCss = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

describe('Schedule-X week layout CSS', () => {
  it('themes Schedule-X background surfaces so exposed scroll space is not white in dark mode', () => {
    expect(globalsCss).toContain('--sx-color-background: rgb(var(--background));')
    expect(globalsCss).toContain('--sx-color-on-background: rgb(var(--foreground));')
    expect(globalsCss).toMatch(/\.sx-silentsuite-calendar \.sx__calendar[\s\S]*background: rgb\(var\(--background\)\)/)
    expect(globalsCss).toMatch(/\.sx-silentsuite-calendar \.sx__view-container[\s\S]*background: rgb\(var\(--background\)\)/)
  })

  it('does not override Schedule-X week grid height calculations', () => {
    expect(globalsCss).not.toContain('height: max(var(--sx-week-grid-height), 100%)')
    expect(globalsCss).not.toMatch(/\.sx-silentsuite-calendar \.sx__week-wrapper[^{]*\{[^}]*min-height: 100%/)
  })
})

describe('Schedule-X week hour labels', () => {
  it('colours the real hour-text class with the muted token, not the border token', () => {
    const rule = globalsCss.match(/\.sx-silentsuite-calendar \.sx__week-grid__hour-text\s*\{([^}]*)\}/)
    expect(rule).not.toBeNull()
    expect(rule![1]).toMatch(/color:\s*rgb\(var\(--muted\)\);/)
    // The old selectors match nothing Schedule-X 4.3 renders.
    expect(globalsCss).not.toContain('.sx__time-axis-hour')
    expect(globalsCss).not.toContain('.sx__time-axis {')
  })
})

describe('Schedule-X mobile multi-day CSS', () => {
  it('lets the last row scroll clear of the floating button inside the calendar viewport', () => {
    const tail = globalsCss.match(/\.mobile-calendar-grid-scroll \.sx__view-container::after\s*\{([^}]*)\}/)
    expect(tail?.[1]).toContain('display: block')
    expect(tail?.[1]).toContain('height: 5rem')
    expect(globalsCss).toMatch(/\.mobile-calendar-grid-scroll \.sx__month-grid-wrapper\s*\{[^}]*height: auto;/)
  })

  it('fits the 7-day view to the screen instead of a wider sideways-scrolling grid', () => {
    const rule = globalsCss.match(/\.sx-silentsuite-calendar\[data-mobile-days="7"\]\s*\{([^}]*)\}/)
    expect(rule).not.toBeNull()
    expect(rule![1]).toMatch(/min-width:\s*0;/)
  })
})

describe('Schedule-X month layout CSS', () => {
  it('lets six-week months shrink to the pane instead of forcing scroll', () => {
    const day = globalsCss.match(/\.sx-silentsuite-calendar \.sx__month-grid-day\s*\{([^}]*padding:\s*6px;[^}]*)\}/)
    expect(day).not.toBeNull()
    expect(day![1]).toMatch(/min-height:\s*0;/)
    expect(day![1]).not.toMatch(/min-height:\s*104px/)
    expect(globalsCss).toMatch(/\.sx-silentsuite-calendar \.sx__month-grid-week\s*\{[^}]*min-height:\s*0;/)
  })

  it('compacts month cells on short desktop panes', () => {
    // Density comes from the measured pane height, not the viewport, so
    // banners or sidebars cannot leave the grid in the wrong density.
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar\[data-month-density="compact"\] \.sx__month-grid-cell\s*\{[^}]*height:\s*max\(18px,/,
    )
  })

  it('overlays the more-events affordance instead of clipping it under the chips', () => {
    const rule = globalsCss.match(/\.sx-silentsuite-calendar \.sx__month-grid-day__events-more\s*\{([^}]*)\}/)
    expect(rule).not.toBeNull()
    expect(rule![1]).toMatch(/position:\s*absolute;/)
    expect(rule![1]).toMatch(/border:\s*none;/)
  })

  it('keeps phone and very short month rows readable by scrolling', () => {
    expect(globalsCss).toMatch(/\.mobile-calendar-grid-scroll \.sx__month-grid-week\s*\{[^}]*min-height:\s*148px;/)
    expect(globalsCss).toMatch(/@media \(max-height: 480px\)[\s\S]*?\.sx__month-grid-week\s*\{[^}]*min-height:\s*88px;/)
  })

  it('allows connected multi-day bars to keep the width calculated by Schedule-X', () => {
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar \.sx__month-grid-event\.ss-month-multiday\s*\{[^}]*max-width:\s*none/,
    )
  })

  it('does not force connected phone bars into a single day', () => {
    expect(globalsCss).not.toMatch(
      /\.mobile-calendar-grid-scroll \.sx__month-grid-event(?:\.ss-month-multiday)?\s*\{[^}]*\bwidth:\s*100%\s*!important/,
    )
  })

  it('does not clip multi-day bars at their start day cell boundary', () => {
    const day = globalsCss.match(/\.sx-silentsuite-calendar \.sx__month-grid-day\s*\{([^}]*padding:\s*6px;[^}]*)\}/)
    expect(day).not.toBeNull()
    expect(day![1]).not.toMatch(/overflow:\s*hidden/)
  })

  it('moves busy day headers left so the overlaid more-events count never covers the date', () => {
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar \.sx__month-grid-day:has\(\.sx__month-grid-day__events-more\) \.sx__month-grid-day__header\s*\{[^}]*justify-content:\s*flex-start;/,
    )
  })

  it('keeps compact row-one headers tight enough for three events on August 1 at 1280x720', () => {
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar\[data-month-density="compact"\] \.sx__month-grid-day\s*\{[^}]*padding:\s*2px 6px;/,
    )
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar\[data-month-density="compact"\] \.sx__month-grid-day__header-date\s*\{[^}]*height:\s*max\(16px,/,
    )
  })

  it('keeps phone more-events count in flow below chips so it never covers two-digit dates', () => {
    expect(globalsCss).toMatch(
      /\.mobile-calendar-grid-scroll \.sx__month-grid-day__events-more\s*\{[^}]*position:\s*static;/,
    )
    expect(globalsCss).toMatch(
      /\.mobile-calendar-grid-scroll \.sx__month-grid-day__events-more\s*\{[^}]*max-width:\s*100%;/,
    )
  })

  it('keeps phone columns equal and rows growing for up to four events', () => {
    // No corner reserve on phones, where the count sits below the chips:
    // the reserve widened busy days and shifted dates off their weekday.
    expect(globalsCss).toMatch(
      /\.mobile-calendar-grid-scroll \.sx__month-grid-day:has\(\.sx__month-grid-day__events-more\) \.sx__month-grid-day__header\s*\{[^}]*padding-inline:\s*2px;/,
    )
    expect(globalsCss).toMatch(/\.mobile-calendar-grid-scroll \.sx__month-grid-week\s*\{[^}]*flex:\s*1 0 auto;/)
    const day = globalsCss.match(/\.sx-silentsuite-calendar \.sx__month-grid-day\s*\{([^}]*padding:\s*6px;[^}]*)\}/)
    expect(day![1]).toMatch(/min-width:\s*0;/)
  })

  it('keeps one compact chip visible at large text by growing the row', () => {
    expect(globalsCss).toMatch(
      /\.sx-silentsuite-calendar\[data-month-density="compact"\] \.sx__month-grid-week\s*\{[^}]*min-height:\s*calc\(3\.125rem \+ 8px\);/,
    )
  })

  it('positions the count pill logically so RTL cannot cover the date', () => {
    const rule = globalsCss.match(/\.sx-silentsuite-calendar \.sx__month-grid-day__events-more\s*\{([^}]*)\}/)
    expect(rule![1]).toMatch(/inset-inline-end:\s*4px;/)
    expect(rule![1]).not.toMatch(/\bright:\s*4px;/)
    expect(rule![1]).toMatch(/max-width:\s*calc\(100% - 2\.75rem\);/)
    expect(globalsCss).toMatch(/padding-inline-end:\s*2\.75rem;/)
  })

  it('keeps the chip start time whole and lets only the title truncate', () => {
    const time = globalsCss.match(
      /\.sx-silentsuite-calendar \.sx__month-grid-event \.sx__month-grid-event-time\s*\{([^}]*)\}/,
    )
    expect(time).not.toBeNull()
    expect(time![1]).toMatch(/flex:\s*none;/)
    expect(time![1]).toMatch(/min-width:\s*auto;/)
    expect(time![1]).toMatch(/overflow:\s*visible;/)
    expect(time![1]).toMatch(/text-overflow:\s*clip;/)

    const title = globalsCss.match(
      /\.sx-silentsuite-calendar \.sx__month-grid-event \.sx__month-grid-event-title\s*\{([^}]*)\}/,
    )
    expect(title).not.toBeNull()
    expect(title![1]).toMatch(/flex:\s*1 1 auto;/)
  })
})
