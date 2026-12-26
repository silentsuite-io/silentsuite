/** Trim a server URL and add https:// if no protocol is present. */
export function withProtocol(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return trimmed
  if (!/^https?:\/\//i.test(trimmed)) return `https://${trimmed}`
  return trimmed
}

/** The server URL to save and show: without a query such as the one-time ?bootstrap_token=. */
export function normalizeServerUrl(url: string): string {
  return withProtocol(url).replace(/[?#].*$/, '')
}
