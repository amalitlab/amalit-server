/**
 * amalit-server#9906 (Xabat condition 9; LOCAL F1 on #9921): `POST /sessions/:id/outcome` is a REST write outside both the GraphQL plugin
 * and the MCP list, so its own refusal is the only guard. Over real HTTP: the key that reads private memory gets 403 READ_ONLY_KEY and
 * the session is not stamped; an ordinary App key of the same App reports on the App's own user-less session (#9957 item 3).
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX } from '../../modules/auth/middleware/auth.js';
import { buildPrivateWorld, makeReadKey, type PrivateWorld } from './privateKeyProbe9906.js';

let server: Server;
let baseUrl: string;
let w: PrivateWorld;
let sessionId: string;
/** #9957 item 3: a session of the App with no person behind it, which an ordinary pure App key of the App may report on. */
let keySessionId: string;

const report = async (raw: string, id = sessionId): Promise<{ status: number; body: { code?: string } }> => {
  const res = await fetch(`${baseUrl}/sessions/${id}/outcome`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${raw}` },
    body: JSON.stringify({ outcome: 0.5 }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as { code?: string } };
};

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb()); // cleans the database first (#3066 guard); the world is built after it
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  w = await buildPrivateWorld();
  sessionId = (await db.session.create({ data: { id: generateId(), type: 'CHATBOT', userId: w.ownerId, appId: w.appId } })).id;
  keySessionId = (await db.session.create({ data: { id: generateId(), type: 'CHATBOT', userId: null, appId: w.appId } })).id;
}, 120000);
afterAll(async () => { await closeServerIfStarted(server); });

describe('#9906 the session-outcome route', () => {
  it('refuses the key that reads private memory with 403 READ_ONLY_KEY and stamps nothing', async () => {
    const k = await makeReadKey(w);
    const r = await report(k.raw);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('READ_ONLY_KEY');
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).outcome).toBeNull();
  });

  it('refuses it on the App\'s own user-less session too, the one an ordinary key may report on', async () => {
    const k = await makeReadKey(w);
    const r = await report(k.raw, keySessionId);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('READ_ONLY_KEY');
    expect((await db.session.findUniqueOrThrow({ where: { id: keySessionId } })).outcome).toBeNull();
  });

  it('lets an ordinary App key of the same App report on that session (#9957 item 3: the positive result, not only another code)', async () => {
    const k = await makeReadKey(w, { prefix: APP_KEY_PREFIX, readsPrivateMemory: false });
    const r = await report(k.raw, keySessionId);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await db.session.findUniqueOrThrow({ where: { id: keySessionId } })).outcome).toBe(0.5);
  });
});
