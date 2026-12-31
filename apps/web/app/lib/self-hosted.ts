/**
 * Self-hosted mode detection.
 *
 * Build-time: When NEXT_PUBLIC_SELF_HOSTED is set to "true", the entire app
 * runs without the billing API and billing UI is hidden.
 *
 * Runtime: When a user enters a custom server URL on app.silentsuite.io,
 * they are a self-hoster connecting via the hosted web app. We detect this
 * and skip billing for that signup/login session.
 */
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { withProtocol } from '@/app/lib/server-url'

export const isSelfHosted = process.env.NEXT_PUBLIC_SELF_HOSTED === 'true'

const DEFAULT_SERVER_URL = ETEBASE_SERVER_URL

function parseServer(serverUrl: string): { host: string; port: string } | null {
  try {
    const { hostname, port } = new URL(withProtocol(serverUrl))
    return { host: hostname.replace(/\.$/, ''), port }
  } catch {
    return null
  }
}

/**
 * Check if a server URL is a custom (non-default) server.
 * This means the user is self-hosting and connecting through the hosted web app.
 * Compared by host, so another spelling of the default server (case, port, trailing dot)
 * keeps its plan checks. The port counts only when the default server names one.
 */
export function isCustomServer(serverUrl?: string): boolean {
  if (!serverUrl || !serverUrl.trim()) return false
  const server = parseServer(serverUrl)
  const standard = parseServer(DEFAULT_SERVER_URL)
  if (!server || !standard) return true
  return server.host !== standard.host || (standard.port !== '' && server.port !== standard.port)
}

/**
 * Returns true if the user should be treated as a self-hoster:
 * either the app is built in self-hosted mode, or they entered a custom server URL.
 */
export function isUserSelfHosted(serverUrl?: string): boolean {
  return isSelfHosted || isCustomServer(serverUrl)
}
