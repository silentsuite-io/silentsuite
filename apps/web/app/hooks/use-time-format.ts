import { useLocale } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

type Preferences = Pick<ReturnType<typeof usePreferencesStore.getState>, 'timeFormat' | 'syncedPreferenceUpdatedAt'>

/** Until a person chooses a format, German, Italian and Russian show 24 hours. Nothing is saved for it. */
export function shownTimeFormat({ timeFormat, syncedPreferenceUpdatedAt }: Preferences, locale: string) {
  return syncedPreferenceUpdatedAt?.timeFormat || locale === 'en' ? timeFormat : '24h'
}

export function useTimeFormat() {
  const locale = useLocale()
  return usePreferencesStore((state) => shownTimeFormat(state, locale))
}
