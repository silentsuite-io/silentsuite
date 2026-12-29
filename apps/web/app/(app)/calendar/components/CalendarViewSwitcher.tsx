'use client'

import { useTranslations } from 'next-intl'
import { useCalendarStore, type CalendarView } from '@/app/stores/use-calendar-store'

const views: { value: CalendarView; label: 'week' | 'month'; shortLabel: 'weekShort' | 'monthShort' }[] = [
  { value: 'week', label: 'week', shortLabel: 'weekShort' },
  { value: 'month', label: 'month', shortLabel: 'monthShort' },
]

export function CalendarViewSwitcher({ customActive, onSelect, children }: { children?: React.ReactNode; customActive: boolean; onSelect: () => void }) {
  const t = useTranslations('CalendarViewsSwitcher')
  const currentView = useCalendarStore((s) => s.currentView)
  const setCurrentView = useCalendarStore((s) => s.setCurrentView)

  return (
    <div
      className="inline-flex overflow-hidden rounded-xl border border-[rgb(var(--border))]"
      role="group"
      aria-label={t('label')}
    >
      {views.map(({ value, label, shortLabel }) => (
        <button
          key={value}
          onClick={() => { onSelect(); setCurrentView(value) }}
          aria-pressed={!customActive && currentView === value}
          className={`no-min-size min-h-10 px-3.5 py-1.5 text-sm font-medium transition-colors duration-150 motion-reduce:transition-none focus:outline-none focus-visible:ring-2 focus-visible:ring-inset ${
            !customActive && currentView === value
              ? 'bg-[rgb(var(--primary-strong))] text-white focus-visible:ring-white'
              : 'bg-[rgb(var(--surface))] text-[rgb(var(--muted))] focus-visible:ring-[rgb(var(--focus-ring))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--border))]'
          }`}
        >
          <span className="hidden sm:inline">{t(label)}</span>
          <span className="sm:hidden">{t(shortLabel)}</span>
        </button>
      ))}
      {children}
    </div>
  )
}
