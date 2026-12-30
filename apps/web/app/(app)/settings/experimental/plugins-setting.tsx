import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useMapPlugin } from '@/app/hooks/use-map-plugin'

export function PluginsSetting() {
  const { available, state, save } = useMapPlugin()
  const t = useTranslations('MapPlugin')
  const experiments = useTranslations('Experiments')
  const [failed, setFailed] = useState(false)
  if (!available) return null

  function update(next: Parameters<typeof save>[0]) {
    try {
      save(next)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium">
        {t('plugins')}
        <input type="checkbox" role="switch" checked={state !== 'off'}
          onChange={e => update(e.target.checked ? 'catalog' : 'off')}
          className="h-5 w-5 accent-emerald-600" />
      </label>
      {state !== 'off' && (
        <div className="space-y-2 border-t border-[rgb(var(--border))] pt-3 text-sm">
          <h3 className="font-medium">{t('title')}</h3>
          <p className="text-xs text-[rgb(var(--muted))]">SilentSuite · v1</p>
          <p>{t('permission')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="min-h-11 rounded-lg bg-emerald-700 px-4 font-medium text-white hover:bg-emerald-800"
              onClick={() => update(state === 'added' ? 'enabled' : 'added')}>
              {t(state === 'catalog' ? 'add' : state === 'added' ? 'enable' : 'disable')}
            </button>
            {state !== 'catalog' && (
              <button type="button" className="min-h-11 rounded-lg border border-[rgb(var(--border))] px-4"
                onClick={() => update('catalog')}>{t('remove')}</button>
            )}
          </div>
        </div>
      )}
      {failed && <p role="alert" className="text-sm">{experiments('iosFilesFailed')}</p>}
    </section>
  )
}
