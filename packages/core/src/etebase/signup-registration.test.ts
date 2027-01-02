import { createPublicKey, randomBytes, verify, webcrypto } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudBackupTargetDigest } from './cloud-backup-proof.js';

// Exercises the real etebase SDK (key derivation, crypto, Msgpack, URL building and
// its browser XMLHttpRequest transport) against an in-memory test server. The fake
// XMLHttpRequest exists only in this test; the SDK picks its XHR transport at module
// load, so it is installed before the SDK is imported.

const require = createRequire(import.meta.url);

const REGISTRATION_HEADER = 'x-silentsuite-registration-token';
const SYNTHETIC_TOKEN = 'synthetic-owner-registration-token-not-a-secret';
const SERVER_URL = 'https://umbrel.test.invalid/';
const PASSWORD = 'synthetic-password-for-tests';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
}

type Codec = { msgpackEncode: (v: unknown) => Uint8Array; msgpackDecode: (v: ArrayLike<number>) => any };

const requests: RecordedRequest[] = [];
let codec: Codec;
let signupBody: any;
let loginChallengeStatus = 200;
let requireFactor = false;
let loseChangeAnswer = false;
let challenge: Uint8Array;

function respond(req: RecordedRequest): { status: number; body: Uint8Array } {
  const path = new URL(req.url).pathname;
  const user = () => ({
    username: signupBody.user.username,
    email: signupBody.user.email,
    pubkey: signupBody.pubkey,
    encryptedContent: signupBody.encryptedContent,
  });
  switch (path) {
    case '/api/v1/authentication/signup/':
      signupBody = codec.msgpackDecode(req.body!);
      return { status: 201, body: codec.msgpackEncode({ token: 'synthetic-auth-token', user: user() }) };
    case '/api/v1/authentication/login_challenge/':
      if (loginChallengeStatus === 401) {
        return { status: 401, body: codec.msgpackEncode({ code: 'user_not_init', detail: 'User not properly init' }) };
      }
      if (loginChallengeStatus !== 200) return { status: loginChallengeStatus, body: new Uint8Array() };
      return {
        status: 200,
        body: codec.msgpackEncode({ salt: signupBody.salt, challenge, version: 1 }),
      };
    case '/api/v1/authentication/login/':
      if (requireFactor) return { status: 401, body: codec.msgpackEncode({ code: 'mfa_required', mfaToken: 'pending', methods: ['totp'] }) };
      return { status: 200, body: codec.msgpackEncode({ token: 'synthetic-auth-token-2', user: user() }) };
    case '/api/v1/collection/':
      return { status: 201, body: new Uint8Array() };
    case '/api/v1/authentication/change_password/': {
      const change = codec.msgpackDecode(codec.msgpackDecode(req.body!).response);
      Object.assign(signupBody, { loginPubkey: change.loginPubkey, encryptedContent: change.encryptedContent });
      return { status: loseChangeAnswer ? 0 : 204, body: new Uint8Array() };
    }
    case '/api/v1/authentication/logout/':
      return { status: 204, body: new Uint8Array() };
    case '/api/v1/authentication/dashboard_url/':
      return { status: 200, body: codec.msgpackEncode({ url: 'https://umbrel.test.invalid/dashboard/' }) };
    default:
      return { status: 404, body: codec.msgpackEncode({ detail: 'not found' }) };
  }
}

class FakeXMLHttpRequest {
  responseType = '';
  status = 0;
  statusText = '';
  response: ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private method = '';
  private url = '';
  private headers: Record<string, string> = {};

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }

  send(body?: Uint8Array) {
    const recorded = { method: this.method, url: this.url, headers: this.headers, body };
    requests.push(recorded);
    const result = respond(recorded);
    this.status = result.status;
    this.response = result.body.slice().buffer;
    queueMicrotask(() => result.status === 0 ? this.onerror?.() : this.onload?.());
  }
}

let Etebase: typeof import('etebase');
let core: typeof import('./client.js');

beforeAll(async () => {
  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
  Etebase = await import('etebase');
  core = await import('./client.js');
  codec = require('etebase/dist/lib-cjs/Helpers.js');
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  requests.length = 0;
  signupBody = undefined;
  loginChallengeStatus = 200;
  requireFactor = false;
  loseChangeAnswer = false;
  challenge = new Uint8Array(32);
});

function requestsTo(suffix: string) {
  return requests.filter((r) => new URL(r.url).pathname.endsWith(suffix));
}

function expectNoTokenAnywhereExceptSignupHeader() {
  for (const r of requests) {
    expect(r.url).not.toContain(SYNTHETIC_TOKEN);
    if (r.body) expect(Buffer.from(r.body).toString('latin1')).not.toContain(SYNTHETIC_TOKEN);
    const isSignup = new URL(r.url).pathname === '/api/v1/authentication/signup/';
    if (!isSignup) expect(r.headers[REGISTRATION_HEADER]).toBeUndefined();
  }
}

describe('SDK entry used by the shipped web build', () => {
  it('resolves to the CommonJS main entry that this suite exercises', () => {
    // apps/web/next.config.js aliases `etebase` to require.resolve('etebase').
    const resolved = require.resolve('etebase');
    expect(resolved).toMatch(/etebase[/\\]dist[/\\]lib-cjs[/\\]Etebase\.js$/);
    expect(require('etebase').Account).toBe(Etebase.Account);
  });
});

describe('signup-scoped registration token through the real SDK transport', () => {
  it('sends the token only as a header on the signup POST via XMLHttpRequest', async () => {
    const account = await Etebase.Account.signup(
      { username: 'synthetic-user', email: 'synthetic@example.invalid' },
      PASSWORD,
      SERVER_URL,
      { registrationToken: SYNTHETIC_TOKEN },
    );

    const signups = requestsTo('/authentication/signup/');
    expect(signups).toHaveLength(1);
    expect(signups[0].method).toBe('POST');
    expect(signups[0].url).toBe('https://umbrel.test.invalid/api/v1/authentication/signup/');
    expect(signups[0].headers[REGISTRATION_HEADER]).toBe(SYNTHETIC_TOKEN);
    expect(signups[0].headers['content-type']).toBe('application/msgpack');
    // Client-generated key material still reaches the server unchanged in shape.
    expect(signupBody.salt).toHaveLength(32);
    expect(signupBody.loginPubkey).toHaveLength(32);
    expect(signupBody.pubkey).toHaveLength(32);
    expect(Object.keys(signupBody).sort()).toEqual(['encryptedContent', 'loginPubkey', 'pubkey', 'salt', 'user']);
    expect(account.serverUrl).toBe(SERVER_URL);
    expectNoTokenAnywhereExceptSignupHeader();
  }, 60_000);

  it('sends a bootstrap token in the URL with the sign-up only', async () => {
    const account = await core.signUp(`${SERVER_URL}?bootstrap_token=one-time`, 'synthetic@example.invalid', PASSWORD);
    expect(requestsTo('/authentication/signup/')[0].url).toBe('https://umbrel.test.invalid/api/v1/authentication/signup/?bootstrap_token=one-time');
    expect(account.serverUrl).toBe(SERVER_URL);

    // A session saved before the query was dropped loses it when it is restored.
    account.serverUrl = `${SERVER_URL}?bootstrap_token=one-time`;
    const restored = await core.restoreSession(SERVER_URL, await core.saveSession(account));
    expect(restored.serverUrl).toBe(SERVER_URL);
  }, 60_000);

  it('does not retain the token in the account, saved session, or later operations', async () => {
    const account = await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD, {
      registrationToken: SYNTHETIC_TOKEN,
    });
    expect(requestsTo('/authentication/signup/')[0].headers[REGISTRATION_HEADER]).toBe(SYNTHETIC_TOKEN);

    expect(JSON.stringify(Object.entries(account))).not.toContain(SYNTHETIC_TOKEN);
    const saved = await core.saveSession(account);
    expect(Buffer.from(saved, 'base64').toString('latin1')).not.toContain(SYNTHETIC_TOKEN);

    const restored = await core.restoreSession(SERVER_URL, saved);
    expect(restored.serverUrl).toBe(SERVER_URL);
    await restored.getDashboardUrl();
    await core.changePassword(restored, `${PASSWORD}-changed`);
    await core.logIn(SERVER_URL, 'synthetic@example.invalid', `${PASSWORD}-changed`);
    await core.logout(restored);
    await new Promise((resolve) => setTimeout(resolve, 0));

    for (const suffix of ['/dashboard_url/', '/change_password/', '/login_challenge/', '/login/', '/logout/']) {
      expect(requestsTo(suffix).length).toBeGreaterThan(0);
    }
    expect(requestsTo('/authentication/signup/')).toHaveLength(1);
    expectNoTokenAnywhereExceptSignupHeader();
  }, 120_000);

  it('recognises a password change whose answer was lost and keeps the live session usable', async () => {
    const account = await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
    const token = account.authToken;
    loseChangeAnswer = true;
    await expect(core.changePassword(account, `${PASSWORD}-lost`)).rejects.toMatchObject({ name: 'NetworkError' });
    await expect(core.confirmPasswordChange(account, `${PASSWORD}-lost`)).resolves.toBe(true);
    expect(account.authToken).toBe(token);
    // Only the extra sign-in is ended, and the next change signs with the new password's key.
    expect(requestsTo('/logout/').map((r) => r.headers.authorization)).toEqual(['Token synthetic-auth-token-2']);
    loseChangeAnswer = false;
    await core.changePassword(account, `${PASSWORD}-again`);
    await expect(core.logIn(SERVER_URL, 'synthetic@example.invalid', `${PASSWORD}-again`)).resolves.toBeTruthy();

    requireFactor = true;
    await expect(core.confirmPasswordChange(account, `${PASSWORD}-again`)).resolves.toBe(true);
    loginChallengeStatus = 500;
    await expect(core.confirmPasswordChange(account, `${PASSWORD}-again`)).resolves.toBe(false);
  }, 120_000);

  it('keeps existing signup calls without the option unchanged', async () => {
    await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
    const signups = requestsTo('/authentication/signup/');
    expect(signups).toHaveLength(1);
    expect(signups[0].headers).toEqual({ accept: 'application/msgpack', 'content-type': 'application/msgpack' });
  }, 60_000);

  it('never forwards a token through the SDK login-to-signup fallback', async () => {
    loginChallengeStatus = 401;
    await core.logIn(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
    const signups = requestsTo('/authentication/signup/');
    expect(signups).toHaveLength(1);
    expect(signups[0].headers[REGISTRATION_HEADER]).toBeUndefined();
  }, 60_000);

  it.each([
    ['an empty string', ''],
    ['a value with a line break', 'synthetic\r\nX-Injected: 1'],
    ['a value with spaces', 'synthetic token'],
    ['a non-ASCII value', 'synthetic-tökén'],
    ['an overlong value', 'a'.repeat(513)],
    ['a non-string value', 12345 as unknown as string],
  ])('rejects %s before any network request without echoing it', async (_label, value) => {
    const attempt = core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD, { registrationToken: value });
    await expect(attempt).rejects.toThrow('Invalid registration token');
    await attempt.catch((error: Error) => {
      if (String(value).length > 0) expect(error.message).not.toContain(String(value));
    });
    expect(requests).toHaveLength(0);
  });
});

it('derives the deletion signature from the entered password even with a usable session', async () => {
  const account = await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
  requests.length = 0;
  const operationId = 'c73ebd13-6798-40e9-a40d-b0457028d518';
  const factor = { method: 'totp' as const, code: '123456' };
  const { LoginCryptoManager } = require('etebase/dist/lib-cjs/Crypto.js');
  for (const password of [PASSWORD, 'wrong']) {
    const signed = await core.signAccountDeletion(account, password, operationId, factor);
    expect(codec.msgpackDecode(signed.response)).toEqual({
      username: 'synthetic@example.invalid', host: 'umbrel.test.invalid', challenge,
      action: 'deleteAccount', operationId, mfaMethod: factor.method, mfaCode: factor.code,
    });
    expect(LoginCryptoManager.verifyDetached(signed.response, signed.signature, signupBody.loginPubkey)).toBe(password === PASSWORD);
  }
  expect(requests.map((r) => new URL(r.url).pathname)).toEqual(Array(2).fill('/api/v1/authentication/login_challenge/'));
}, 60_000);

describe('login email change signature through the real SDK', () => {
  it('signs changeLoginEmail with the current login key and only fetches a challenge', async () => {
    const account = await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
    requests.length = 0;

    const signed = await core.signLoginEmailChange(account, 'renamed@example.invalid');

    expect(requests.map((r) => new URL(r.url).pathname)).toEqual(['/api/v1/authentication/login_challenge/']);
    expect(codec.msgpackDecode(requests[0].body!)).toEqual({ username: 'synthetic@example.invalid' });
    const decoded = codec.msgpackDecode(signed.response);
    expect(Object.keys(decoded).sort()).toEqual(['action', 'challenge', 'host', 'newUsername', 'username']);
    expect(decoded).toMatchObject({
      username: 'synthetic@example.invalid',
      host: 'umbrel.test.invalid',
      action: 'changeLoginEmail',
      newUsername: 'renamed@example.invalid',
    });
    expect(Array.from(decoded.challenge)).toEqual(Array.from(new Uint8Array(32)));
    const { LoginCryptoManager } = require('etebase/dist/lib-cjs/Crypto.js');
    expect(LoginCryptoManager.verifyDetached(signed.response, signed.signature, signupBody.loginPubkey)).toBe(true);
    // The account itself is untouched: same login name, still usable.
    expect(account.user.username).toBe('synthetic@example.invalid');

    const body = core.encodeLoginEmailChangeRequest(signed);
    const decodedBody = codec.msgpackDecode(body);
    expect(Object.keys(decodedBody).sort()).toEqual(['response', 'signature']);
    expect(Array.from(decodedBody.response)).toEqual(Array.from(signed.response));
    expect(Array.from(decodedBody.signature)).toEqual(Array.from(signed.signature));
    // Same encoding the SDK itself produces for change_password-style bodies.
    expect(Array.from(body)).toEqual(Array.from(codec.msgpackEncode({ response: signed.response, signature: signed.signature })));
  }, 60_000);

  it('encodes long binary values with the right msgpack length headers', () => {
    for (const size of [10, 300, 70_000]) {
      const response = new Uint8Array(size).fill(7);
      const signature = new Uint8Array(64).fill(9);
      const body = core.encodeLoginEmailChangeRequest({ response, signature });
      expect(Array.from(body)).toEqual(Array.from(codec.msgpackEncode({ response, signature })));
    }
  });
});

// Compare Android's deterministic Ed25519 login signature against the JS SDK
// for the same synthetic challenge. No server, real credentials or new SDKs.
const loginAsset = new URL('../../../../android/app/src/androidTest/assets/web-login.json', import.meta.url);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const bytes = (value: string) => Buffer.from(value, 'base64');

async function loginVector() {
  const username = 'device@example.invalid';
  await core.signUp(SERVER_URL, username, PASSWORD);
  const web = await core.logIn(SERVER_URL, username, PASSWORD);
  const saved = await core.saveSession(web);
  const clone = await core.restoreSession(SERVER_URL, saved);
  clone.authToken = null;
  // Wrap the SDK string like web secure storage. Android's pinned JNI binding
  // cannot reliably restore with an explicit SDK key. Only this synthetic
  // test fixture keeps the envelope key alongside the ciphertext.
  const storageKey = randomBytes(32);
  const iv = randomBytes(12);
  const key = await webcrypto.subtle.importKey('raw', storageKey, 'AES-GCM', false, ['encrypt']);
  const transfer = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(await clone.save()),
  );
  const manager = web.getCollectionManager();
  await manager.upload(await manager.create('etebase.vevent', { name: 'Shared calendar' }, 'from JS'));
  const upload = requestsTo('/collection/').at(-1)!;
  expect(upload.headers.authorization === 'Token synthetic-auth-token-2').toBe(true);

  challenge = randomBytes(32);
  await clone.fetchToken();
  const login = codec.msgpackDecode(requestsTo('/authentication/login/').at(-1)!.body!);
  return {
    saved, transfer: b64(new Uint8Array(transfer)), iv: b64(iv), storageKey: b64(storageKey),
    collection: b64(upload.body!),
    signup: b64(requestsTo('/authentication/signup/')[0].body!), challenge: b64(challenge),
    response: b64(login.response), signature: b64(login.signature),
  };
}

async function checkLoginVector(vector: Awaited<ReturnType<typeof loginVector>>) {
  const web = await core.restoreSession(SERVER_URL, vector.saved);
  const envelopeKey = await webcrypto.subtle.importKey('raw', bytes(vector.storageKey), 'AES-GCM', false, ['decrypt']);
  const plain = await webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(vector.iv) }, envelopeKey, bytes(vector.transfer),
  );
  const device = await core.restoreSession(SERVER_URL, new TextDecoder().decode(plain));
  expect(web.authToken === 'synthetic-auth-token-2' && device.authToken === null).toBe(true);
  expect(device.serverUrl === SERVER_URL && device.user.username === 'device@example.invalid').toBe(true);
  expect(core.getAccountFingerprint(device) === core.getAccountFingerprint(web)).toBe(true);
  signupBody = codec.msgpackDecode(bytes(vector.signup));
  expect(b64(device.getInvitationManager().pubkey) === b64(signupBody.pubkey)).toBe(true);
  const key = createPublicKey({
    format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(signupBody.loginPubkey).toString('base64url') },
  });
  const response = bytes(vector.response);
  expect(verify(null, response, key, bytes(vector.signature))).toBe(true);
  challenge = bytes(vector.challenge);
  await device.fetchToken();
  const signed = codec.msgpackDecode(requestsTo('/authentication/login/').at(-1)!.body!);
  expect(response.equals(signed.response) && bytes(vector.signature).equals(signed.signature)).toBe(true);
}

it('exports a bearer-free account that signs a fresh login challenge', async () => {
  const vector = await loginVector();
  await checkLoginVector(vector);
  if (process.env.UPDATE_WEB_LOGIN_VECTOR === '1' && !process.env.CI) {
    writeFileSync(loginAsset, JSON.stringify(vector, null, 2) + '\n');
  }
}, 60_000);

it('verifies the Android login fixture against the signup key and restored JS account', async () => {
  await checkLoginVector(JSON.parse(readFileSync(loginAsset, 'utf8')));
});

it('binds the web security key action, code and removal target in every SDK build', async () => {
  const { saved, signup } = JSON.parse(readFileSync(loginAsset, 'utf8'));
  signupBody = codec.msgpackDecode(bytes(signup));
  const { LoginCryptoManager } = require('etebase/dist/lib-cjs/Crypto.js');
  const esm = await import('etebase/dist/lib/Etebase.js');
  vi.stubGlobal('self', globalThis);
  const umd = require('etebase/dist/umd/Etebase.js');
  for (const sdk of [Etebase, esm, umd]) {
    await sdk.ready;
    const restored = await sdk.Account.restore(saved);
    const factor = { method: 'totp', code: '012345' } as const;
    for (const action of ['mfaWebauthnRegister', 'mfaWebauthnRemove'] as const) {
      const signed = action === 'mfaWebauthnRemove'
        ? await core.signMfaAction(restored, action, factor, 42)
        : await core.signMfaAction(restored, action, factor);
      const decoded = codec.msgpackDecode(signed.response);
      expect(decoded).toEqual({
        username: 'device@example.invalid', challenge, host: 'umbrel.test.invalid',
        action, mfaMethod: factor.method, mfaCode: factor.code,
        ...(action === 'mfaWebauthnRemove' ? { keyId: 42 } : {}),
      });
      expect(LoginCryptoManager.verifyDetached(signed.response, signed.signature, signupBody.loginPubkey)).toBe(true);
    }
  }
}, 60_000);

it.each([undefined, { method: 'totp', code: '012345' } as const])('signs exactly one backup destination in every SDK build (factor: %o)', async (factor) => {
  const { saved, signup } = JSON.parse(readFileSync(loginAsset, 'utf8'));
  signupBody = codec.msgpackDecode(bytes(signup));
  const { LoginCryptoManager } = require('etebase/dist/lib-cjs/Crypto.js');
  const esm = await import('etebase/dist/lib/Etebase.js');
  vi.stubGlobal('self', globalThis);
  const umd = require('etebase/dist/umd/Etebase.js');
  const target = await cloudBackupTargetDigest({
    kind: 'webdav', url: 'https://cloud.example.test', username: 'alice', password: 'synthetic', nextcloud: true,
  });
  for (const sdk of [Etebase, esm, umd]) {
    await sdk.ready;
    const restored = await sdk.Account.restore(saved);
    requests.length = 0;
    const signed = await core.signCloudBackupConnect(restored, target, factor);
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual(['/api/v1/authentication/login_challenge/']);
    expect(codec.msgpackDecode(signed.response)).toStrictEqual({
      username: 'device@example.invalid', challenge, host: 'umbrel.test.invalid', action: 'cloudBackupConnect', target,
      ...(factor ? { mfaMethod: factor.method, mfaCode: factor.code } : {}),
    });
    expect(LoginCryptoManager.verifyDetached(signed.response, signed.signature, signupBody.loginPubkey)).toBe(true);
  }
}, 60_000);

it('retains the password-derived account and renewal grant across the SDK second-factor callback', async () => {
  const account = await core.signUp(SERVER_URL, 'synthetic@example.invalid', PASSWORD);
  requireFactor = true;
  const onMfaRequired = vi.fn(async () => ({ token: 'verified', user: account.user, refreshToken: 'g'.repeat(43) }));
  const verified = await core.logIn(SERVER_URL, account.user.username, PASSWORD, { refreshable: true, onMfaRequired });
  expect(onMfaRequired).toHaveBeenCalledWith(expect.objectContaining({ mfaToken: 'pending', methods: ['totp'] }));
  expect(verified.authToken).toBe('verified');
  expect(core.sessionRefreshToken(verified)).toBe('g'.repeat(43));
  expect(core.getAccountFingerprint(verified)).toBe(core.getAccountFingerprint(account));
}, 60_000);
