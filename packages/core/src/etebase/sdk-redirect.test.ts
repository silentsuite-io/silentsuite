import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';

const sdk = createRequire(import.meta.url);
function managers() {
  // The SDK selects its transport at module load.
  for (const file of ['OnlineManagers', 'Request']) {
    delete sdk.cache[sdk.resolve(`etebase/dist/lib-cjs/${file}`)];
  }
  return sdk('etebase/dist/lib-cjs/OnlineManagers');
}

it('rejects portal responses on XHR probes and writes but accepts an unchanged query', async () => {
  let target = 'https://example.org/login';
  let type = 'application/msgpack';
  vi.stubGlobal('XMLHttpRequest', class {
    status = 200;
    response = new ArrayBuffer(0);
    responseURL = target;
    onload!: () => void;
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return type; }
    send() { this.onload(); }
  });
  try {
    const { Authenticator, NetworkError } = managers();
    const api = new Authenticator('https://example.org');
    await expect(api.isEtebase()).rejects.toBeInstanceOf(NetworkError);
    const write = () => api.newCall([], { method: 'post' });
    await expect(write()).rejects.toBeInstanceOf(NetworkError);
    target = '';
    type = 'Text/HTML; charset=utf-8';
    await expect(write()).rejects.toThrow('Network request failed');
    type = 'application/msgpack';
    target = 'https://example.org/a?q=1';
    const request = sdk('etebase/dist/lib-cjs/Request').default;
    await expect(request(target + '#fragment')).resolves.toMatchObject({ ok: true });
    await expect(request('https://example.org/a?q=2')).rejects.toThrow('Network request failed');
  } finally {
    vi.unstubAllGlobals();
    managers();
  }
});

it('stops Node redirects before following them and rejects successful HTML', async () => {
  let status = 302;
  let visits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/login') visits++;
    if (status === 302 && req.url !== '/login') res.writeHead(302, { Location: '/login' });
    else res.writeHead(status === 204 ? 204 : 200, { 'Content-Type': 'text/html' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { Authenticator, NetworkError } = managers();
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing port');
    const api = new Authenticator(`http://127.0.0.1:${address.port}`);
    const write = () => api.newCall([], { method: 'post' });
    await expect(api.isEtebase()).rejects.toBeInstanceOf(NetworkError);
    await expect(write()).rejects.toThrow('Network request failed');
    expect(visits).toBe(0);
    status = 200;
    await expect(write()).rejects.toBeInstanceOf(NetworkError);
    status = 204;
    await expect(write()).resolves.toEqual(new Uint8Array());
  } finally {
    server.close();
  }
});
