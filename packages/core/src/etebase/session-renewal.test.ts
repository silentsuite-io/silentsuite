import { decode, encode } from '@msgpack/msgpack';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

// Synthetic credentials and a fake transport only; nothing reaches a network.
const root = 'https://etebase-fake.invalid/';
const grant = 'g'.repeat(43);
const nextGrant = 'h'.repeat(43);

let respond: (route: string, authorization: string) => [number, unknown];
const seen: Array<{ route: string; authorization: string }> = [];
class Transport {
  private route = '';
  private authorization = '';
  status = 0;
  response?: ArrayBuffer;
  onload?: () => void;
  onerror?: () => void;
  open(method: string, url: string) {
    this.route = method + ' ' + url.slice((root + 'api/v1/').length);
  }
  setRequestHeader(name: string, value: string) {
    if (name.toLowerCase() === 'authorization') this.authorization = value;
  }
  send(body?: Uint8Array) {
    seen.push({ route: this.route, authorization: this.authorization });
    if (this.route.startsWith('POST authentication/signup/')) signup = decode(body!);
    const [status, payload] = respond(this.route, this.authorization);
    if (status === 0) {
      queueMicrotask(() => this.onerror?.());
      return;
    }
    this.status = status;
    this.response = encode(payload).slice().buffer;
    queueMicrotask(() => this.onload?.());
  }
}

let signup: any;
let core: typeof import('./client.js');
let sdk: typeof import('etebase');
beforeAll(async () => {
  vi.stubGlobal('XMLHttpRequest', Transport);
  sdk = await import('etebase');
  core = await import('./client.js');
});
afterEach(() => {
  core.setSessionRenewer(null);
  seen.length = 0;
  vi.unstubAllGlobals();
  vi.stubGlobal('XMLHttpRequest', Transport);
});
afterAll(() => vi.unstubAllGlobals());

const user = () => ({ username: 'renewal@example.invalid', email: 'renewal@example.invalid', pubkey: signup.pubkey, encryptedContent: signup.encryptedContent });

async function account(loginAnswer: Record<string, unknown> = { refreshToken: grant }, refreshable = true) {
  respond = (route) => {
    if (route === 'POST authentication/signup/') return [201, { token: 'synthetic-signup', user: user() }];
    if (route === 'POST authentication/login_challenge/') return [200, { salt: signup.salt, challenge: new Uint8Array(32), version: 1 }];
    if (route.startsWith('POST authentication/login/')) return [200, { token: 'synthetic-old', user: user(), ...loginAnswer }];
    throw new Error('Unexpected request ' + route);
  };
  await sdk.Account.signup({ username: 'renewal@example.invalid', email: 'renewal@example.invalid' }, 'synthetic-password', root);
  seen.length = 0;
  return core.logIn(root, 'renewal@example.invalid', 'synthetic-password', refreshable ? { refreshable: true } : {});
}

it('asks for a renewable session and saves the grant with its token', async () => {
  const signedIn = await account();
  expect(seen.map((s) => s.route)).toContain('POST authentication/login/?refreshable=true');
  expect(core.sessionRefreshToken(signedIn)).toBe(grant);
  const restored = await core.restoreSession(root, await core.saveSession(signedIn));
  expect(restored.authToken).toBe('synthetic-old');
  expect(core.sessionRefreshToken(restored)).toBe(grant);
}, 30_000);

it('keeps the plain login and saved session when not asked or when the server has no renewal', async () => {
  const plain = await account({}, false);
  expect(seen.map((s) => s.route)).toContain('POST authentication/login/');
  expect(core.sessionRefreshToken(plain)).toBeNull();
  const older = await account({});
  expect(core.sessionRefreshToken(older)).toBeNull();
  expect(core.sessionRefreshToken(await core.restoreSession(root, await core.saveSession(older)))).toBeNull();
}, 30_000);

function listWith(accepted: string, failure: [number, unknown] = [401, { detail: 'Invalid token.' }]) {
  respond = (route, auth) => {
    if (route !== 'POST collection/list_multi/') throw new Error('Unexpected request ' + route);
    return auth === 'Token ' + accepted ? [200, { data: [], done: true, stoken: 's1' }] : failure;
  };
}

it('renews once after a Token 401 and re-sends only that request with the new token', async () => {
  const signedIn = await account();
  seen.length = 0;
  listWith('synthetic-new');
  const renew = vi.fn(async () => 'synthetic-new');
  core.setSessionRenewer(renew);
  await signedIn.getCollectionManager().list('etebase.vevent');
  expect(renew).toHaveBeenCalledTimes(1);
  expect(renew).toHaveBeenCalledWith(signedIn, 'synthetic-old');
  expect(seen.map((s) => s.authorization)).toEqual(['Token synthetic-old', 'Token synthetic-new']);
  expect(signedIn.authToken).toBe('synthetic-new');
}, 30_000);

it('keeps the 401 when renewal is refused, and never renews twice for one request', async () => {
  const signedIn = await account();
  seen.length = 0;
  listWith('nobody');
  const refuse = vi.fn(async () => null);
  core.setSessionRenewer(refuse);
  await expect(signedIn.getCollectionManager().list('etebase.vevent')).rejects.toBeInstanceOf(sdk.UnauthorizedError);
  expect(seen).toHaveLength(1);
  const renew = vi.fn(async () => 'synthetic-new');
  core.setSessionRenewer(renew);
  seen.length = 0;
  await expect(signedIn.getCollectionManager().list('etebase.vevent')).rejects.toBeInstanceOf(sdk.UnauthorizedError);
  expect(renew).toHaveBeenCalledTimes(1);
  expect(seen).toHaveLength(2);
}, 30_000);

it('never renews after 403, 404, 409, 5xx or a network failure', async () => {
  const signedIn = await account();
  seen.length = 0;
  const renew = vi.fn(async () => 'synthetic-new');
  core.setSessionRenewer(renew);
  for (const [failure, error] of [
    [[403, { detail: 'Invalid token.' }], sdk.PermissionDeniedError],
    [[404, { detail: 'x' }], sdk.NotFoundError],
    [[409, { detail: 'x' }], sdk.ConflictError],
    [[503, { detail: 'x' }], sdk.TemporaryServerError],
    [[0, null], sdk.NetworkError],
  ] as const) {
    listWith('nobody', failure as [number, unknown]);
    await expect(signedIn.getCollectionManager().list('etebase.vevent')).rejects.toBeInstanceOf(error);
  }
  expect(renew).not.toHaveBeenCalled();
}, 30_000);

it('passes a transient renewal failure through instead of the 401', async () => {
  const signedIn = await account();
  seen.length = 0;
  listWith('nobody');
  core.setSessionRenewer(async () => { throw new sdk.NetworkError('Session renewal request failed'); });
  await expect(signedIn.getCollectionManager().list('etebase.vevent')).rejects.toBeInstanceOf(sdk.NetworkError);
  expect(signedIn.authToken).toBe('synthetic-old');
}, 30_000);

it('never renews a login refusal or an mfa_required answer', async () => {
  const renew = vi.fn(async () => 'synthetic-new');
  core.setSessionRenewer(renew);
  respond = (route) => {
    if (route === 'POST authentication/login_challenge/') return [200, { salt: signup.salt, challenge: new Uint8Array(32), version: 1 }];
    return [401, { code: 'mfa_required', detail: 'x' }];
  };
  await expect(core.logIn(root, 'renewal@example.invalid', 'synthetic-password', { refreshable: true })).rejects.toBeInstanceOf(sdk.UnauthorizedError);
  expect(renew).not.toHaveBeenCalled();
}, 30_000);

function fetchAnswer(status: number, body?: unknown) {
  const fetch = vi.fn(async () => new Response(body === undefined ? null : encode(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('refreshes with the grant in the Refresh header and no body', async () => {
  const fetch = fetchAnswer(200, { token: 'synthetic-new', refreshToken: nextGrant });
  await expect(core.refreshSession('https://etebase-fake.invalid/base/', grant)).resolves.toEqual({ token: 'synthetic-new', refreshToken: nextGrant });
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://etebase-fake.invalid/base/api/v1/authentication/refresh_session/');
  expect(init.method).toBe('POST');
  expect(init.body).toBeUndefined();
  expect(init.redirect).toBe('error');
  expect(init.credentials).toBe('omit');
  expect((init.headers as Record<string, string>).Authorization).toBe('Refresh ' + grant);
});

it('returns null only for a refused grant and throws a non-401 error otherwise, without the grant', async () => {
  fetchAnswer(401, { detail: 'Invalid token.' });
  await expect(core.refreshSession(root, grant)).resolves.toBeNull();
  for (const [status, body] of [[500, null], [503, null], [403, { detail: 'x' }], [429, null], [200, { token: 'x' }], [200, 'not-msgpack']] as const) {
    fetchAnswer(status, body);
    const err = await core.refreshSession(root, grant).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(sdk.UnauthorizedError);
    expect(String((err as Error).message)).not.toContain(grant);
  }
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch ' + grant); }));
  const network = await core.refreshSession(root, grant).catch((e: unknown) => e);
  expect(network).toBeInstanceOf(sdk.NetworkError);
  expect(String((network as Error).message)).not.toContain(grant);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('aborted', 'AbortError'); }));
  await expect(core.refreshSession(root, grant)).rejects.toMatchObject({ name: 'AbortError' });
});
