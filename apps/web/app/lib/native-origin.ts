export function verifiedNativeOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && parsed.pathname === '/') {
      return parsed.origin
    }
  } catch {
    // Invalid native endpoints are ineligible.
  }
  return null
}
