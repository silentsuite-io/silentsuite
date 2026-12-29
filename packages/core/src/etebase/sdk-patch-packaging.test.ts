import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The etebase SDK is consumed through a pnpm patch (patches/etebase@0.43.1.patch).
// pnpm refuses a frozen install when a declared patch file is missing, so every
// image that installs dependencies must copy the patches before installing.

const repoRoot = resolve(import.meta.dirname, '../../../..');
const rootManifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
const patchedDependencies: Record<string, string> = rootManifest.pnpm?.patchedDependencies ?? {};

describe('etebase SDK patch packaging contract', () => {
  it('declares the etebase patch and ships the patch file', () => {
    expect(patchedDependencies['etebase@0.43.1']).toBe('patches/etebase@0.43.1.patch');
    for (const patchPath of Object.values(patchedDependencies)) {
      expect(existsSync(resolve(repoRoot, patchPath)), patchPath).toBe(true);
    }
  });

  it('copies patches into Dockerfile.web before the frozen dependency install', () => {
    const lines = readFileSync(resolve(repoRoot, 'Dockerfile.web'), 'utf8').split('\n');
    const install = lines.findIndex((line) => /^RUN pnpm install --frozen-lockfile\b/.test(line));
    expect(install).toBeGreaterThan(-1);
    const depsStage = lines.slice(0, install).filter((line) => /^COPY\s/.test(line));
    for (const patchPath of Object.values(patchedDependencies)) {
      const dir = patchPath.split('/')[0];
      expect(
        depsStage.some((line) => new RegExp(`^COPY\\s+${dir}/?\\s+${dir}/?$`).test(line.trim())),
        `Dockerfile.web must COPY ${dir}/ before pnpm install --frozen-lockfile`,
      ).toBe(true);
    }
  });

  it('rejects redirects and HTML in every transport build', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const file of ['lib/Request.js', 'lib-cjs/Request.js', 'umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, 'dist', file), 'utf8');
      expect(source, file).toContain('.responseURL');
      expect(source, file).toMatch(/redirect: ?"error"/);
      expect(source, file).toContain('xhtml');
    }
  });

  it('patches every shipped SDK build with signLoginEmailChange', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/signLoginEmailChange\(/g)?.length, build).toBe(1);
      expect(source, build).toContain('"changeLoginEmail"');
    }
  });

  it('patches every shipped SDK build with signCloudBackupConnect', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/signCloudBackupConnect\(/g)?.length, build).toBe(1);
      expect(source, build).toContain('"cloudBackupConnect"');
    }
  });

  // Two-factor sign-in and step-up: every build hands a mfa_required login to the caller's
  // callback, signs the factor into changePassword/signLoginEmailChange/signMfaAction/
  // signCloudBackupConnect, and keeps Retry-After on HTTP errors.
  it('patches every shipped SDK build with the 2FA additions', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/"mfa_required"/g)?.length, build).toBe(1);
      expect(source.match(/\.onMfaRequired\(/g)?.length, build).toBe(1);
      expect(source.match(/signMfaAction\(/g)?.length, build).toBe(1);
      expect(source, build).toContain('signAccountDeletion(');
      expect(source, build).toContain('"deleteAccount"');
      expect(source.includes("mfaWebauthnRemove") && source.includes("keyId"), build).toBe(true);
      expect(source.match(/mfaCode: ?\$?m(fa)?\.code/g)?.length, build).toBe(5);
    }
    for (const build of ['dist/lib/OnlineManagers.js', 'dist/lib-cjs/OnlineManagers.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source, build).toMatch(/retryAfter: ?\w+\.retryAfter/);
    }
  });

  // etebase-js #51: the stock setContent wrote a wrong chunk-index header for content with
  // repeated chunks, and every later read of that revision failed or returned wrong text.
  it('patches every shipped SDK build with the chunk-index remap and its read check', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/EncryptedModels.js', 'dist/lib-cjs/EncryptedModels.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      // The header holds the remapped indices (the UMD build minifies msgpackEncode).
      expect(source.match(/\(\[keptIndices\]\)/g)?.length, build).toBe(1);
      expect(source.match(/throw new [\w.]+\("Invalid chunk index"\)/g)?.length, build).toBe(1);
      // The stock duplicate filter, which wrote a dropped chunk's entry into another slot, is gone.
      expect(source, build).not.toMatch(/indices\[i\] = previousIndex|\(e\[g\]=r,!1\)/);
    }
  });

  // A collection's wrapped key is not bound to its uid: every build checks each collection
  // the collection manager hands out (fetch, list, cacheLoad) against its own main item.
  it('patches every shipped SDK build to verify fetched, listed and cache-loaded collections', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/"Fetched collection has a different uid"/g)?.length, build).toBe(1);
      // One verify each in fetch, list and cacheLoad (minified names differ in the UMD build).
      expect(source.match(/\b\w+\.verify\(\)[;,]/g)?.length, build).toBe(3);
    }
  });

  // Session renewal: every build asks for a renewable login, saves and restores the grant with
  // the session, and re-sends a Token request once after a 401 when the app renews it.
  it('patches every shipped SDK build with renewable login and the one-shot renewal', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/refreshToken: ?this\.refreshToken/g)?.length, build).toBe(1);
      expect(source.match(/\.refreshToken ?= ?"string" ?== ?typeof|\.refreshToken = typeof/g)?.length, build).toBe(2);
    }
    for (const build of ['dist/lib/OnlineManagers.js', 'dist/lib-cjs/OnlineManagers.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/refreshable: ?"true"/g)?.length, build).toBe(1);
      expect(source.match(/constructor\.sessionRenewer/g)?.length, build).toBe(1);
    }
  });
});

/** The web app ships the umd build, which expects a page and gets a bare one of its own here. */
function loadBuild(build: string) {
  const load = createRequire(import.meta.url);
  if (build !== 'umd') return load(`etebase/dist/${build}/Etebase`);
  const page: Record<string, unknown> = {
    console, setTimeout, clearTimeout, TextEncoder, TextDecoder, URL, WebAssembly, atob, btoa, crypto, document: {},
    location: { href: 'https://app.example.invalid/', hostname: 'app.example.invalid' },
    fetch: () => Promise.reject(new Error('blocked')),
  };
  page.self = page.window = page;
  runInContext(readFileSync(load.resolve('etebase/dist/umd/Etebase'), 'utf8'), createContext(page));
  return page.Etebase as typeof import('etebase');
}

describe('the replaceable SDK transport', () => {
  it('is in every shipped SDK build', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      expect(readFileSync(resolve(sdkRoot, build), 'utf8').match(/static setRequestTransport\(/g)?.length, build).toBe(1);
    }
    for (const build of ['dist/lib/OnlineManagers.js', 'dist/lib-cjs/OnlineManagers.js', 'dist/umd/Etebase.js']) {
      expect(readFileSync(resolve(sdkRoot, build), 'utf8').match(/await ?\(\w+\.transport ?\|\| ?/g)?.length, build).toBe(1);
    }
  });

  it.each(['lib-cjs', 'umd'])('takes every request of the %s build until it is removed', async (build) => {
    const { Account, NetworkError } = loadBuild(build);
    const calls: string[] = [];
    Account.setRequestTransport(async (url: string, options: RequestInit) => {
      calls.push(`${options.method ?? 'get'} ${url}`);
      return { status: 200, ok: true, body: new Uint8Array() };
    });
    try {
      await expect(Account.isEtebaseServer('https://sync.example.invalid/work/')).resolves.toBe(true);
      expect(calls).toEqual(['get https://sync.example.invalid/work/api/v1/authentication/is_etebase/']);
      Account.setRequestTransport(async () => { throw new TypeError('Network request failed'); });
      await expect(Account.isEtebaseServer('https://sync.example.invalid/')).rejects.toBeInstanceOf(NetworkError);
    } finally {
      Account.setRequestTransport(null);
    }
  });
});
