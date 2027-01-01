/**
 * amalit-server#8929 (S9, item 5, and the mount pins of item 9) — the push route is fed's one HTTP mount: the composition mounts every
 * route fed's manifest names, after the request frame (so the JSON parser has run), and a request reaches it with no session and no cookie.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { moduleManifests } from '../modules.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { joinFake, leaveFake } from '../../modules/fed/test/registryFixture.js';

const server_ts = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../server.ts'), 'utf8');

describe('fed\'s manifest and the composition', () => {
  it('server.ts mounts every route fed names, and only after the request frame', () => {
    const names = Object.keys(moduleManifests.fed.routes ?? {});
    expect(names).toEqual(['push', 'link']);
    for (const name of names) expect(server_ts, name).toMatch(new RegExp(`moduleManifests\\.fed\\.routes\\.${name}\\(app\\)`));
    expect(server_ts.indexOf('mountRequestFrame(app')).toBeLessThan(server_ts.indexOf('moduleManifests.fed.routes.push(app)'));
  });
});

describe('POST /fed/push on the running app', () => {
  let http: Server;
  let base: string;
  beforeAll(async () => {
    http = createHttpServer(await createServerOnCleanDb());
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  });
  afterAll(async () => { await closeServerIfStarted(http); });
  afterEach(() => { leaveFake(); });

  it('is reached with no session and no cookie, and the JSON parser has read the body', async () => {
    await joinFake();
    const empty = await fetch(`${base}/fed/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: [] }) });
    expect(empty.status).toBe(400); // the route's own answer for no tokens: not a 401 from a session gate, not a 404
    const noBody = await fetch(`${base}/fed/push`, { method: 'POST' });
    expect(noBody.status).toBe(400);
  });
});
