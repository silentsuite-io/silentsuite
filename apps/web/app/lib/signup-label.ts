// Public labels only. The web client and Billing each reject unknown input,
// including future article paths until their slugs are explicitly admitted.
const sources = new Set([
  'google', 'brave', 'duckduckgo', 'bing', 'alternativeto', 'selfhst', 'github',
  'reddit', 'x', 'dev.to', 'play', 'hackernews', 'bluesky', 'mastodon', 'youtube',
  'fdroid', 'newsletter', 'nostr', 'derhelper', 'linkedin', 'producthunt', 'unknown',
])
const articles = new Set([
  'caldav-android-private-calendar-sync',
  'encrypted-calendar-sync-2026-comparing-options',
  'encrypted-contact-sync-2026-comparing-options',
  'encrypted-contacts-2026-your-social-graph',
  'encrypted-task-sync-2026-comparing-options',
  'encrypted-tasks-and-todo-lists-2026',
  'etesync-fork-silentsuite',
  'grapheneos-calendar-contacts-sync-without-google',
  'how-the-caldav-bridge-works',
  'looking-for-an-etesync-alternative',
  'move-google-calendar-to-encrypted-calendar',
  'open-source-calendar-app-vs-encrypted-sync',
  'private-calendar-contacts-tasks-android',
  'private-calendar-contacts-tasks-linux',
  'private-calendar-contacts-tasks-macos',
  'self-hosted-calendar-operations-checklist',
  'self-hosting-vs-hosted-private-calendar',
  'silentsuite-threat-model',
  'silentsuite-vs-apple-icloud-calendar',
  'silentsuite-vs-etesync',
  'silentsuite-vs-google-calendar',
  'silentsuite-vs-microsoft-outlook-calendar',
  'silentsuite-vs-nextcloud-calendar',
  'silentsuite-vs-proton-calendar',
  'silentsuite-vs-tuta-calendar',
  'silentsuite-vs-tuta-contacts',
  'sync-android-contacts-without-google',
  'walled-gardens-vs-system-integration-encrypted-pim',
  'what-etebase-actually-encrypts',
  'who-can-read-your-calendar',
  'why-we-are-building-silentsuite',
])

export function signupLabel(value: string | undefined) {
  const [source, article, extra] = (value ?? '').split(':')
  if (!sources.has(source) || extra !== undefined) return 'unknown'
  if (article === undefined) return source
  return articles.has(article) ? source + ':' + article : 'unknown'
}

export function signupLabelFrom(search: string) {
  const query = new URLSearchParams(search)
  const tags = query.getAll(query.has('utm_source') ? 'utm_source' : query.has('ref') ? 'ref' : 'from')
  const tag = tags.length === 1 ? tags[0].toLowerCase() : ''
  const source = tag === 'twitter' ? 'x' : tag === 'selfh.st' ? 'selfhst' : tag
  const article = query.getAll('article')
  const channel = sources.has(source) ? source : 'unknown'
  if (article.length === 1 && articles.has(article[0])) return channel + ':' + article[0]
  return channel
}
