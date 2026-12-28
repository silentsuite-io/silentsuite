export type CalendarNames = { calendarNames?: (string | null)[] }

// DAV display names must survive XML and fit the server's Unicode character limit.
export function calendarName(value: string | null | undefined) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 128) return null
  return /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value) ? null : value
}

export function CalendarColorNotice() {
  return <p className="text-sm">The server and recipient can read your SilentSuite calendar colors and any later color changes.</p>
}

export function CalendarNameNotice({ names }: { names: (string | null)[] }) {
  return <div className="text-sm">
    <p>The server and recipient can read these calendar names. Later renames won’t update this share.</p>
    <ul>{names.map((name, i) => <li key={i} className="whitespace-pre-wrap break-words"><bdi>{name ?? 'Shared calendar'}</bdi></li>)}</ul>
  </div>
}
