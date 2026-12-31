import { useTranslations } from 'next-intl'

export type CalendarNames = { calendarNames?: (string | null)[] }

// DAV display names must survive XML and fit the server's Unicode character limit.
export function calendarName(value: string | null | undefined) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 128) return null
  return /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value) ? null : value
}

export function CalendarColorNotice() {
  const t = useTranslations('ExternalSharing')
  return <p className="text-sm">{t('colors')}</p>
}

export function CalendarNameNotice({ names }: { names: (string | null)[] }) {
  const t = useTranslations('ExternalSharing')
  return <div className="text-sm">
    <p>{t('names')}</p>
    <ul>{names.map((name, i) => <li key={i} className="whitespace-pre-wrap break-words"><bdi>{name ?? t('sharedCalendar')}</bdi></li>)}</ul>
  </div>
}
