import type { CloudBackupTarget } from '@silentsuite/core'

export type GoogleClient = { clientId: string; redirectUri: string }
export type GoogleGrant = Omit<Extract<CloudBackupTarget, { kind: 'gdrive' }>, 'kind'>
/** Named after their texts in the CloudBackup messages. */
type GoogleFailure = 'googleBlocked' | 'googleClosed' | 'googleDenied' | 'failed'

/** Type of the message app/google-drive-callback sends to the window that opened it. */
export const GOOGLE_MESSAGE_TYPE = 'silentsuite-backup-google'
const POPUP_POLL_MS = 500

export class GoogleGrantError extends Error {
  constructor(readonly reason: GoogleFailure) {
    super('Google Drive access failed')
    this.name = 'GoogleGrantError'
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const randomText = () => base64Url(crypto.getRandomValues(new Uint8Array(32)))

/**
 * Asks the user, in a Google window, to let our server save files in their Drive. The code is worth nothing
 * without the verifier (and our server's own secret); both live only in the caller's memory.
 * Call it directly from a click, or the browser blocks the window.
 */
export async function requestGoogleGrant({ clientId, redirectUri }: GoogleClient, signal: AbortSignal): Promise<GoogleGrant> {
  // Opened before the first await, while the click still counts.
  const popup = window.open('about:blank', '_blank', 'popup,width=520,height=680')
  if (!popup) throw new GoogleGrantError('googleBlocked')
  const state = randomText()
  const codeVerifier = randomText()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  const address = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    // In the fragment the code never reaches the web server or its logs.
    response_mode: 'fragment',
    scope: 'https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    // Google gives our server lasting access only when it asks, so ask on a reconnect too.
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
  })

  return new Promise((resolve, reject) => {
    const finish = (result: GoogleGrant | GoogleFailure) => {
      window.removeEventListener('message', receive)
      signal.removeEventListener('abort', cancel)
      clearInterval(poll)
      popup.close()
      if (typeof result === 'string') reject(new GoogleGrantError(result))
      else resolve(result)
    }
    const cancel = () => finish('googleClosed')
    const receive = ({ origin, source, data }: MessageEvent) => {
      if (origin !== window.location.origin || source !== popup || data?.type !== GOOGLE_MESSAGE_TYPE) return
      // Another state means another sign-in: its code could lead the backups into someone else's Drive.
      if (data.state !== state) finish('failed')
      else if (data.error) finish(data.error === 'access_denied' ? 'googleDenied' : 'failed')
      else if (typeof data.code !== 'string' || !data.code) finish('failed')
      else finish({ code: data.code, codeVerifier })
    }
    // The callback closes its window right after sending. Seen closed twice, no message is on its way.
    let closed = 0
    const poll = setInterval(() => {
      closed = popup.closed ? closed + 1 : 0
      if (closed > 1) finish('googleClosed')
    }, POPUP_POLL_MS)
    window.addEventListener('message', receive)
    signal.addEventListener('abort', cancel)
    if (signal.aborted) cancel()
    else popup.location.replace(address)
  })
}
