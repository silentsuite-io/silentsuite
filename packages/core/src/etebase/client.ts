import * as Etebase from 'etebase';
import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';

export interface SignUpOptions {
  /**
   * Owner-issued registration token for servers that require one. Sent only as a
   * header on the signup request; never stored in the account or saved session.
   */
  registrationToken?: string;
}

const REGISTRATION_TOKEN_PATTERN = /^[\x21-\x7E]{1,512}$/;

/**
 * A self-hosted server's first sign-up can carry `?bootstrap_token=…` in its URL. The token is
 * for that request only, so the account keeps the plain server URL.
 */
function dropUrlQuery(account: Etebase.Account): Etebase.Account {
  account.serverUrl = account.serverUrl.replace(/[?#].*$/, '');
  return account;
}

/**
 * Create a new Etebase account (sign up).
 */
export async function signUp(
  serverUrl: string,
  email: string,
  password: string,
  options?: SignUpOptions,
): Promise<Etebase.Account> {
  const registrationToken = options?.registrationToken;
  if (
    registrationToken !== undefined &&
    (typeof registrationToken !== 'string' || !REGISTRATION_TOKEN_PATTERN.test(registrationToken))
  ) {
    throw new Error('Invalid registration token');
  }
  const account = await Etebase.Account.signup(
    { username: email, email },
    password,
    serverUrl,
    registrationToken === undefined ? undefined : { registrationToken },
  );
  return dropUrlQuery(account);
}

/** A second factor for a signed request or a sign-in. */
export type MfaFactor = Etebase.MfaFactor;

export interface LogInOptions {
  /**
   * Called when the server answers the login with `mfa_required`. It completes
   * the second factor (POST /mfa/verify/) and returns that login response, or
   * throws to cancel. Without it the `mfa_required` 401 is thrown as is.
   */
  onMfaRequired?: Etebase.LoginOptions['onMfaRequired'];
  /**
   * Ask for a renewable session. Servers with session renewal then return a
   * renewal grant, kept on the account (`refreshToken`) and saved with the
   * session; other servers ignore the flag and the session works as before.
   */
  refreshable?: boolean;
}

/**
 * Log in to an existing Etebase account.
 */
export async function logIn(
  serverUrl: string,
  email: string,
  password: string,
  options?: LogInOptions,
): Promise<Etebase.Account> {
  const account = await Etebase.Account.login(email, password, serverUrl, options);
  return account;
}

/** True for the server's 401 answer that a second factor is needed. */
export function isMfaRequiredError(err: unknown): boolean {
  return err instanceof Etebase.UnauthorizedError && err.content?.code === 'mfa_required';
}

/**
 * Restore a session from a previously saved session string.
 */
export async function restoreSession(
  _serverUrl: string,
  savedSession: string,
): Promise<Etebase.Account> {
  // The server URL is embedded in the saved session data.
  const account = await Etebase.Account.restore(savedSession);
  // Sessions saved before signUp dropped the query still have it.
  return dropUrlQuery(account);
}

/**
 * Serialize the current session for storage.
 */
export async function saveSession(
  account: Etebase.Account,
): Promise<string> {
  return await account.save();
}

/**
 * Return the stable account public-key fingerprint used for cross-device verification.
 */
export function getAccountFingerprint(account: Etebase.Account): string {
  const invitationManager = account.getInvitationManager();
  return Etebase.getPrettyFingerprint(invitationManager.pubkey);
}

/**
 * Change the account password.
 */
export async function changePassword(
  account: Etebase.Account,
  newPassword: string,
  mfa?: MfaFactor,
): Promise<void> {
  await account.changePassword(newPassword, mfa);
}

/**
 * After a password change whose answer was lost: whether the new password is active. The live session
 * stays; it only takes over the new password's key, which the SDK stores only when an answer arrives.
 */
export async function confirmPasswordChange(account: Etebase.Account, newPassword: string): Promise<boolean> {
  let fresh: Etebase.Account;
  try {
    fresh = await logIn(account.serverUrl, account.user.username, newPassword);
  } catch (err) {
    // The server asks for a code only after the right password. Without one the old key stays until the
    // next sign-in; it still opens the data.
    return isMfaRequiredError(err);
  }
  const live = account as unknown as { mainKey: Uint8Array };
  live.mainKey = (fresh as unknown as { mainKey: Uint8Array }).mainKey;
  account.user.encryptedContent = fresh.user.encryptedContent;
  await logout(fresh).catch(() => undefined);
  return true;
}

/** Always derive a fresh signing key from the supplied password, including on restored sessions. */
export function signAccountDeletion(
  account: Etebase.Account,
  password: string,
  operationId: string,
  mfa?: MfaFactor,
): Promise<LoginEmailChangeSignature> {
  return account.signAccountDeletion(password, operationId, mfa);
}

export interface LoginEmailChangeSignature {
  response: Uint8Array;
  signature: Uint8Array;
}

/**
 * Sign a request to change this account's login to `newUsername` with the
 * current login key. Only fetches a login challenge; the caller posts the result.
 */
export async function signLoginEmailChange(
  account: Etebase.Account,
  newUsername: string,
  mfa?: MfaFactor,
): Promise<LoginEmailChangeSignature> {
  return await account.signLoginEmailChange(newUsername, mfa);
}

/**
 * Sign a 2FA settings request (enrol, turn off, new recovery codes) with the
 * current login key. Only fetches a login challenge; the caller posts the result
 * with encodeLoginEmailChangeRequest, which has the same `{response, signature}` shape.
 */
export async function signMfaAction(
  account: Etebase.Account,
  ...args: Parameters<Etebase.Account['signMfaAction']>
): Promise<LoginEmailChangeSignature> {
  return await account.signMfaAction(...args);
}

/**
 * Sign a request to back this account up to one destination, with the current
 * login key. `targetDigest` is cloudBackupTargetDigest of exactly the target the
 * caller posts, so the proof is worth nothing for another destination. Only
 * fetches a login challenge.
 */
export async function signCloudBackupConnect(
  account: Etebase.Account,
  targetDigest: Uint8Array,
  mfa?: MfaFactor,
): Promise<LoginEmailChangeSignature> {
  return await account.signCloudBackupConnect(targetDigest, mfa);
}

function msgpackBin(bytes: Uint8Array): number[] {
  const n = bytes.length;
  if (n < 0x100) return [0xc4, n];
  if (n < 0x10000) return [0xc5, n >> 8, n & 0xff];
  return [0xc6, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function msgpackFixstr(value: string): number[] {
  return [0xa0 | value.length, ...Array.from(value, (c) => c.charCodeAt(0))];
}

/**
 * Msgpack body `{response, signature}` (both binary), the same encoding the
 * SDK uses for change_password, for posting a signed login email change.
 */
export function encodeLoginEmailChangeRequest(signed: LoginEmailChangeSignature): Uint8Array {
  return Uint8Array.from([
    0x82,
    ...msgpackFixstr('response'), ...msgpackBin(signed.response), ...signed.response,
    ...msgpackFixstr('signature'), ...msgpackBin(signed.signature), ...signed.signature,
  ]);
}

/** Msgpack body of a 2FA request that is not signed (verify, confirm). */
export function encodeMfaRequest(body:
  | Record<string, string>
  | { mfaToken: string; method: 'webauthn'; assertion: { id: string; rawId: string; response: object } }
  | { name: string; credential: { id: string; rawId: string; response: object } }): Uint8Array {
  return msgpackEncode(body);
}

/** Decode a msgpack answer from the server's 2FA routes; null when it is not msgpack. */
export function decodeMfaResponse(bytes: Uint8Array): unknown {
  try {
    return msgpackDecode(bytes);
  } catch {
    return null;
  }
}

/** A session renewed by the server: the new access token and the new grant. */
export interface RenewedSession {
  token: string;
  refreshToken: string;
}

const REFRESH_GRANT_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;

/** The renewal grant saved with this session, or null (no renewal: sign in again). */
export function sessionRefreshToken(account: Etebase.Account): string | null {
  const grant = (account as { refreshToken?: unknown }).refreshToken;
  return typeof grant === 'string' && grant ? grant : null;
}

/**
 * Renew a session with its grant (`POST /authentication/refresh_session/`,
 * `Authorization: Refresh <grant>`). Both credentials rotate on success.
 * Returns null only when the server refuses the grant (401: unknown, used,
 * revoked or expired); every other failure throws a non-401 error (network,
 * timeout, abort, 5xx, malformed answer) so the caller keeps the grant and
 * reports a transient failure. The grant never appears in an error.
 */
export async function refreshSession(
  serverUrl: string,
  grant: string,
  options: { signal?: AbortSignal } = {},
): Promise<RenewedSession | null> {
  if (!REFRESH_GRANT_PATTERN.test(grant)) return null;
  const endpoint = new URL(serverUrl);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/api/v1/authentication/refresh_session/`;
  endpoint.search = '';
  endpoint.hash = '';
  let response: Response;
  try {
    response = await fetch(endpoint.toString(), {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal: options.signal,
      headers: { Accept: 'application/msgpack', Authorization: `Refresh ${grant}` },
    });
  } catch (err) {
    // An abort stays an abort; anything else is a network failure.
    if ((err as { name?: unknown } | null)?.name === 'AbortError') throw err;
    throw new Etebase.NetworkError('Session renewal request failed');
  }
  if (response.status === 401) return null;
  if (response.status >= 500) throw new Etebase.TemporaryServerError(response.status, 'Session renewal failed');
  if (!response.ok) throw new Etebase.HttpError(response.status, 'Session renewal failed');
  let body: unknown;
  try {
    body = msgpackDecode(new Uint8Array(await response.arrayBuffer()));
  } catch {
    body = null;
  }
  const { token, refreshToken } = (body ?? {}) as { token?: unknown; refreshToken?: unknown };
  if (typeof token !== 'string' || !token || typeof refreshToken !== 'string' || !REFRESH_GRANT_PATTERN.test(refreshToken)) {
    throw new Etebase.ServerError(response.status, 'Malformed session renewal answer');
  }
  return { token, refreshToken };
}

/**
 * The function the SDK calls once after a 401 on a request sent with an
 * account's token: it returns the token to re-send that request with, or null
 * to keep the 401. Errors it throws reach the request's caller. Null removes it.
 */
export function setSessionRenewer(
  renew: ((account: Etebase.Account, failedToken: string) => Promise<string | null>) | null,
): void {
  Etebase.Account.sessionRenewer = renew;
}

/**
 * Send every SDK request through `transport` instead of the browser's XMLHttpRequest, for a page
 * that may not reach the server itself; null restores the default. It rejects when no answer came.
 */
export function setRequestTransport(
  transport: Parameters<typeof Etebase.Account.setRequestTransport>[0],
): void {
  Etebase.Account.setRequestTransport(transport);
}

/**
 * Log out and invalidate the session.
 */
export async function logout(account: Etebase.Account): Promise<void> {
  await account.logout();
}
