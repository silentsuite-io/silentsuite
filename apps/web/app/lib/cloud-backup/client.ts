import { z } from 'zod'
import type { CloudBackupTarget, restoreSession } from '@silentsuite/core'
import { mfaErrorFrom, type MfaError, type MfaFactor } from '@/app/lib/mfa'
import { fetchWithSessionRenewal } from '@/app/lib/session-renewal'
import { serverBase } from '@/app/lib/sync-session-identity'

type Account = Awaited<ReturnType<typeof restoreSession>>
/** Enough for a slow connection. */
const END_TIMEOUT_MS = 15_000
export type BackupSchedule = { intervalDays: number; keep: number }

const configSchema = z.object({
  kind: z.string(),
  host: z.string(),
  intervalDays: z.number(),
  keep: z.number(),
  state: z.enum(['checking', 'active', 'error']),
  error: z.string().nullable(),
  canDelete: z.boolean(),
  /** The last complete backup; one with missing parts does not count. */
  lastSuccessAt: z.string().nullable(),
  lastSize: z.number().nullable(),
  nextRunAt: z.string().nullable(),
})
const statusSchema = z.object({
  allowed: z.boolean(),
  kinds: z.array(z.string()),
  google: z.object({ clientId: z.string(), redirectUri: z.string() }).nullable(),
  config: configSchema.nullable(),
})
export type CloudBackupConfig = z.infer<typeof configSchema>
export type CloudBackupStatus = z.infer<typeof statusSchema>

/** Carries only the server's status and code, never anything that was sent. */
export class CloudBackupError extends Error {
  constructor(readonly status: number, readonly code: string, readonly mfa: MfaError | null) {
    super('Cloud backup request failed')
    this.name = 'CloudBackupError'
  }
}

async function request(account: Account, method: string, path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
  const core = await import('@silentsuite/core')
  // The encoder takes any msgpack value; its type lists only the bodies of the 2FA routes.
  const payload = body && core.encodeMfaRequest(body as Record<string, string>)
  const response = await fetchWithSessionRenewal(account, (token) => fetch(`${serverBase(account.serverUrl)}/api/v1/cloud-backup/${path}`, {
    method,
    cache: 'no-store',
    redirect: 'error',
    headers: {
      Accept: 'application/msgpack',
      Authorization: 'Token ' + token,
      ...(payload ? { 'Content-Type': 'application/msgpack' } : {}),
    },
    body: payload as BodyInit | undefined,
    signal,
  }))
  const bytes = new Uint8Array(await response.arrayBuffer())
  const answer = response.headers.get('Content-Type')?.includes('json')
    ? JSON.parse(new TextDecoder().decode(bytes))
    : core.decodeMfaResponse(bytes)
  if (response.ok) return answer
  const { code, methods } = (answer ?? {}) as { code?: unknown; methods?: unknown }
  const known = typeof code === 'string' ? code : ''
  throw new CloudBackupError(response.status, known,
    known.startsWith('mfa_') ? mfaErrorFrom(response.status, known, response.headers.get('Retry-After'), methods) : null)
}

/** Throws when the server does not offer backups (404) or gives no usable answer. */
export async function readCloudBackup(account: Account): Promise<CloudBackupStatus> {
  return statusSchema.parse(await request(account, 'GET', ''))
}

/** The proof is signed over exactly the target that is posted, so it is worth nothing for another cloud. */
export async function connectCloudBackup(account: Account, target: CloudBackupTarget, schedule: BackupSchedule, mfa?: MfaFactor): Promise<void> {
  const core = await import('@silentsuite/core')
  const { response, signature } = await core.signCloudBackupConnect(account, await core.cloudBackupTargetDigest(target), mfa)
  await request(account, 'PUT', '', { response, signature, target, ...schedule })
}

export async function changeCloudBackup(account: Account, schedule: BackupSchedule): Promise<void> {
  await request(account, 'PATCH', '', schedule)
}

export async function runCloudBackup(account: Account): Promise<void> {
  await request(account, 'POST', 'run/')
}

export async function removeCloudBackup(account: Account, signal?: AbortSignal): Promise<void> {
  await request(account, 'DELETE', '', undefined, signal)
}

/**
 * Before the account is deleted: the sync account outlives it, and with it the stored cloud login.
 * Throws only for a failure that may pass, no answer in time included, so the user can try again. Without a working sync session (no account,
 * or 401) this cannot be done here, and that must never keep anyone from deleting their account.
 */
export async function endCloudBackup(account: Account | null): Promise<boolean> {
  if (!account?.authToken) return false
  try {
    await removeCloudBackup(account, AbortSignal.timeout(END_TIMEOUT_MS))
    return true
  } catch (error) {
    if (!(error instanceof CloudBackupError && [401, 404].includes(error.status))) throw error
    return false
  }
}
