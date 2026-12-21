import { isAndroidBundle } from './android-bundle'
import { isDesktopBundle } from './desktop-bundle'
import { isIOSStore } from './ios-store'

export const SECURITY_KEYS = 'silentsuite-experimental-security-keys-v1'

export function supportsSecurityKeys() {
  if (typeof window === 'undefined' || !window.isSecureContext || window.top !== window ||
      isAndroidBundle || isDesktopBundle || isIOSStore) return false
  const host = location.hostname
  if (host.endsWith('.silentsuite.io') && host !== 'app.silentsuite.io') return false
  return typeof PublicKeyCredential === 'function' && typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials.get === 'function'
}

export function securityKeysEnabled() {
  try { return supportsSecurityKeys() && localStorage.getItem(SECURITY_KEYS) === 'on' }
  catch { return false }
}

function bytes(value: string) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, c => c.charCodeAt(0)).buffer
}

function encode(value: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function descriptor({ id }: PublicKeyCredentialDescriptorJSON): PublicKeyCredentialDescriptor {
  return { type: 'public-key', id: bytes(id) }
}

// Serialize only the fields used for verification, including on browsers without toJSON().
function common(credential: Credential | null) {
  if (!credential || credential.type !== 'public-key') throw new Error('No security key')
  const key = credential as PublicKeyCredential
  return {
    id: key.id, rawId: encode(key.rawId), type: key.type,
    ...(key.authenticatorAttachment ? { authenticatorAttachment: key.authenticatorAttachment } : {}),
    clientExtensionResults: {},
  }
}

export async function requestSecurityKey(options: PublicKeyCredentialRequestOptionsJSON, signal: AbortSignal) {
  if (!securityKeysEnabled() || options.rpId !== location.hostname || !options.allowCredentials?.length) throw new Error('Unavailable')
  const key = await navigator.credentials.get({ signal, publicKey: {
    rpId: options.rpId, challenge: bytes(options.challenge), timeout: options.timeout,
    allowCredentials: options.allowCredentials.map(descriptor), userVerification: 'discouraged',
  } }) as PublicKeyCredential | null
  const fields = common(key)
  const response = key!.response as AuthenticatorAssertionResponse
  return { ...fields, response: {
    clientDataJSON: encode(response.clientDataJSON), authenticatorData: encode(response.authenticatorData),
    signature: encode(response.signature), userHandle: response.userHandle ? encode(response.userHandle) : null,
  } }
}

export async function createSecurityKey(options: PublicKeyCredentialCreationOptionsJSON, signal: AbortSignal) {
  if (!securityKeysEnabled() || options.rp.id !== location.hostname) throw new Error('Unavailable')
  const key = await navigator.credentials.create({ signal, publicKey: {
    rp: options.rp, challenge: bytes(options.challenge), timeout: options.timeout,
    user: { ...options.user, id: bytes(options.user.id) },
    pubKeyCredParams: options.pubKeyCredParams, excludeCredentials: options.excludeCredentials?.map(descriptor),
    attestation: 'none', authenticatorSelection: {
      authenticatorAttachment: 'cross-platform', residentKey: 'discouraged', userVerification: 'discouraged',
    },
  } }) as PublicKeyCredential | null
  const fields = common(key)
  const response = key!.response as AuthenticatorAttestationResponse
  const transports = response.getTransports?.().filter(value => ['usb', 'nfc', 'ble', 'hybrid', 'smart-card'].includes(value))
  return { ...fields, response: {
    clientDataJSON: encode(response.clientDataJSON), attestationObject: encode(response.attestationObject),
    ...(transports?.length ? { transports } : {}),
  } }
}
