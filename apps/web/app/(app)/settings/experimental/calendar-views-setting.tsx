'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { Button, Input } from '@silentsuite/ui'
import { useCalendarViews } from '@/app/hooks/use-calendar-views'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

export function CalendarViewsSetting() {
  const t = useTranslations('CustomCalendarViews')
  const fingerprint = useEtebaseStore(state => state.accountFingerprint)
  const { enabled, views, save } = useCalendarViews()
  const [failed, setFailed] = useState(false)
  const [name, setName] = useState('')
  const [days, setDays] = useState('3')
  const [selected, setSelected] = useState<string[]>([])
  const native = useShownCalendars()
  const connected = useConnectedCalendars(state => state.calendars)
  const calendars = [...native, ...connected].filter(calendar => calendar.visible)
  const duplicate = views.some(view => view.name.toLowerCase() === name.trim().toLowerCase())
  const valid = name.trim() && !duplicate && Number.isInteger(+days) && +days >= 1 && +days <= 31

  return (
    <section className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium">
        {t('title')}
        <input type="checkbox" role="switch" className="h-5 w-5 shrink-0 accent-emerald-600"
          checked={enabled} disabled={!fingerprint}
          onChange={() => setFailed(!save({ enabled: !enabled, views }))} />
      </label>
      <p className="text-sm text-[rgb(var(--muted))]">{t(isAndroidBundle ? 'descriptionApp' : 'description')}</p>
      {enabled && (
        <>
          {views.map(view => (
            <div key={view.name} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-words"><bdi>{view.name}</bdi> · {t('span', { count: view.days })}</span>
              <Button type="button" size="sm" variant="outline" aria-label={t('removeNamed', { name: view.name })}
                onClick={() => setFailed(!save({ enabled, views: views.filter(item => item !== view) }))}>
                {t('remove')}
              </Button>
            </div>
          ))}
          <form className="space-y-3 text-sm" onSubmit={event => {
            event.preventDefault()
            if (!valid) return
            const added = { name: name.trim(), days: +days, calendars: selected }
            const saved = save({ enabled, views: [...views, added] })
            setFailed(!saved)
            if (saved) {
              setName('')
              setSelected([])
            }
          }}>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>{t('name')}<Input required maxLength={40} value={name} onChange={event => setName(event.target.value)} /></label>
              <label>{t('days')}<Input required type="number" min={1} max={31} value={days} onChange={event => setDays(event.target.value)} /></label>
            </div>
            {duplicate && <p role="alert">{t('duplicate')}</p>}
            {calendars.length > 0 && (
              <fieldset>
                <legend className="text-[rgb(var(--muted))]">{t('filter')}</legend>
                {calendars.map(calendar => (
                  <label key={calendar.id} className="flex min-h-11 items-center gap-2 break-all">
                    <input type="checkbox" className="h-4 w-4 shrink-0 accent-emerald-600"
                      checked={selected.includes(calendar.id)}
                      onChange={event => setSelected(event.target.checked
                        ? [...selected, calendar.id] : selected.filter(id => id !== calendar.id))} />
                    {calendar.name}
                  </label>
                ))}
              </fieldset>
            )}
            <Button type="submit" disabled={!valid}>{t('add')}</Button>
          </form>
        </>
      )}
      {failed && <p role="alert" className="text-sm">{t('error')}</p>}
    </section>
  )
}
