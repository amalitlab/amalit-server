import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(),
  deleteToolConnection: vi.fn(async () => false),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

import { createServer } from '../../../../composition/server.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { signJwt } from '../../../auth/auth/index.js';
import { holdInTransaction } from '../../../../shared/test/lockHold.js';
import { deadline, waitBlocked, within } from '../../../../shared/test/lockObserver.js';
import { createToolConnection, deleteToolConnection } from '../../lib/emailClient.js';
import { chatToolTeardownIdle } from '../../lib/chatToolTeardown.js';

const provider = 'gmail';
const email = 'race2620@example.test';
let server: Server;
let base: string;
let orgId: string;
let userId: string;
let connectionId: string;
const saved: Record<string, string | undefined> = {};

function barrier() {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  return { entered, reached, proceed, release };
}

beforeAll(async () => {
  for (const key of ['GMAIL_CLIENT_ID', 'BASE_URL']) saved[key] = process.env[key];
  await cleanDb(db);
  server = createHttpServer(await createServer());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.BASE_URL = base;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  await cleanDb(db);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(createToolConnection).mockReset();
  vi.mocked(deleteToolConnection).mockClear();
  await cleanDb(db);
  process.env.GMAIL_CLIENT_ID = 'client-2620';
  const user = await db.user.create({ data: { githubId: 2620001, githubUsername: 'race2620-admin', roles: ['ADMIN'] } });
  userId = user.id;
  orgId = (await db.organization.create({ data: { name: 'Race 2620', urn: 'race2620' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
  connectionId = (await db.exchangeConnection.create({ data: { organizationId: orgId, userId, provider, mailboxEmail: email, displayName: email, toolConnectionId: 'old-tool', syncStatus: 'OK' } })).id;
});
async function gql(query: string) {
  const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await signJwt({ sub: userId, roles: ['ADMIN'] })}` }, body: JSON.stringify({ query }) });
  return res.json() as Promise<{ data?: Record<string, unknown>; errors?: unknown }>;
}
async function beginConnect() {
  const r = await gql('mutation { startConnection(provider: GMAIL, orgRef: "race2620") { authorizeUrl } }');
  expect(r.errors).toBeUndefined();
  const { authorizeUrl } = r.data!.startConnection as { authorizeUrl: string };
  const confirm = await confirmConnect(authorizeUrl);
  expect(confirm.status).toBe(302);
  const state = new URL(confirm.headers.get('location')!).searchParams.get('state');
  expect(state).toBeTruthy();
  return () => fetch(`${base}/auth/gmail/callback?code=code&state=${state}`, { redirect: 'manual' });
}
function tool(id: string) {
  vi.mocked(createToolConnection).mockResolvedValueOnce({ id, provider, mailboxEmail: email, displayName: email } as Awaited<ReturnType<typeof createToolConnection>>);
}
async function remove() { return gql(`mutation { deleteExchangeConnection(id: "${connectionId}") }`); }
const row = () => db.exchangeConnection.findUniqueOrThrow({ where: { id: connectionId } });
/** #6917: the tool delete is the recorded intent's first attempt, after the commit; wait for the attempts before reading the calls. */
const deletedIds = async () => { await chatToolTeardownIdle(); return vi.mocked(deleteToolConnection).mock.calls.map((call) => call[1]); };

describe('#2620 delete and reconnect serialization', () => {
  it('delete reads the connection after a reconnect commits', async () => {
    const callback = await beginConnect(); tool('new-tool');
    const gate = barrier();
    const original = db.exchangeConnection.findFirst.bind(db.exchangeConnection);
    const spy = vi.spyOn(db.exchangeConnection, 'findFirst').mockImplementationOnce((async (args: unknown) => {
      const result = await original(args as never); gate.entered(); await gate.proceed; return result;
    }) as never);
    const deleting = remove();
    try {
      await within(deadline(10_000), 'pre-transaction read', gate.reached);
      expect((await callback()).status).toBe(200);
    } finally { gate.release(); }
    const result = await deleting; spy.mockRestore();
    expect(result.errors).toBeUndefined();
    expect((await row()).deletedAt).not.toBeNull();
    expect(await deletedIds()).toContain('new-tool');
  }, 30_000);

  it('reconnect after delete does not tear down the new tool', async () => {
    const callback = await beginConnect(); tool('new-tool');
    const gate = barrier();
    const original = db.exchangeConnection.findUnique.bind(db.exchangeConnection);
    const spy = vi.spyOn(db.exchangeConnection, 'findUnique').mockImplementationOnce((async (args: unknown) => {
      const result = await original(args as never); gate.entered(); await gate.proceed; return result;
    }) as never);
    const reconnecting = callback();
    try {
      await within(deadline(10_000), 'pre-transaction read', gate.reached);
      expect((await remove()).errors).toBeUndefined();
    } finally { gate.release(); }
    expect((await reconnecting).status).toBe(200); spy.mockRestore();
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'new-tool' });
    expect(await deletedIds()).not.toContain('new-tool');
    expect(await deletedIds()).toContain('old-tool');
  }, 30_000);

  it('a delayed reconnect tears down the intervening reconnect after a delete', async () => {
    const first = await beginConnect(); const second = await beginConnect();
    tool('first-tool'); tool('second-tool');
    const gate = barrier();
    const original = db.exchangeConnection.findUnique.bind(db.exchangeConnection);
    const spy = vi.spyOn(db.exchangeConnection, 'findUnique').mockImplementationOnce((async (args: unknown) => {
      const result = await original(args as never); gate.entered(); await gate.proceed; return result;
    }) as never);
    const firstPending = first();
    try {
      await within(deadline(10_000), 'pre-transaction read', gate.reached);
      expect((await remove()).errors).toBeUndefined();
      expect((await second()).status).toBe(200);
    } finally { gate.release(); }
    expect((await firstPending).status).toBe(200); spy.mockRestore();
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'first-tool' });
    expect(await deletedIds()).toContain('second-tool');
    expect(await deletedIds()).not.toContain('first-tool');
  }, 30_000);

  it('two reconnects leave only the last committed tool connection', async () => {
    const first = await beginConnect(); const second = await beginConnect();
    tool('first-tool'); tool('second-tool');
    const gate = barrier();
    const original = db.exchangeConnection.findUnique.bind(db.exchangeConnection);
    const spy = vi.spyOn(db.exchangeConnection, 'findUnique').mockImplementationOnce((async (args: unknown) => {
      const result = await original(args as never); gate.entered(); await gate.proceed; return result;
    }) as never);
    const firstPending = first();
    try { await within(deadline(10_000), 'pre-transaction read', gate.reached); expect((await second()).status).toBe(200); } finally { gate.release(); }
    expect((await firstPending).status).toBe(200); spy.mockRestore();
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'first-tool' });
    expect(await deletedIds()).toContain('second-tool');
    expect(await deletedIds()).not.toContain('first-tool');
  }, 30_000);

  it('delete waits for a row lock and tears down the committed replacement', async () => {
    const hold = await holdInTransaction(db, async (tx) => {
      await tx.$queryRaw`SELECT id FROM exchange_connections WHERE id = ${connectionId} FOR UPDATE`;
      await tx.exchangeConnection.update({ where: { id: connectionId }, data: { toolConnectionId: 'replacement-tool' } });
    });
    const dl = deadline(10_000);
    const deleting = remove();
    try { await waitBlocked(db, dl, { blockedBy: [hold.pid] }); } finally { hold.release(); }
    expect((await within(dl, 'delete after row wait', deleting)).errors).toBeUndefined();
    expect((await row()).deletedAt).not.toBeNull();
    expect(await deletedIds()).toEqual(['replacement-tool']);
  }, 30_000);

  it('reconnect waits for a row lock and tears down the committed replacement', async () => {
    const callback = await beginConnect(); tool('new-tool');
    const hold = await holdInTransaction(db, async (tx) => {
      await tx.$queryRaw`SELECT id FROM exchange_connections WHERE id = ${connectionId} FOR UPDATE`;
      await tx.exchangeConnection.update({ where: { id: connectionId }, data: { toolConnectionId: 'replacement-tool' } });
    });
    const dl = deadline(10_000);
    const reconnecting = callback();
    try { await waitBlocked(db, dl, { blockedBy: [hold.pid] }); } finally { hold.release(); }
    expect((await within(dl, 'reconnect after row wait', reconnecting)).status).toBe(200);
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'new-tool' });
    expect(await deletedIds()).toEqual(['replacement-tool']);
  }, 30_000);

  it('reconnect locks a tombstone before reading its tool identity', async () => {
    await db.exchangeConnection.update({ where: { id: connectionId }, data: { deletedAt: new Date() } });
    const callback = await beginConnect(); tool('new-tool');
    const hold = await holdInTransaction(db, async (tx) => {
      await tx.$queryRaw`SELECT id FROM exchange_connections WHERE id = ${connectionId} FOR UPDATE`;
      await tx.exchangeConnection.update({ where: { id: connectionId }, data: { toolConnectionId: 'replacement-tool' } });
    });
    const dl = deadline(10_000);
    const reconnecting = callback();
    try { await waitBlocked(db, dl, { blockedBy: [hold.pid] }); } finally { hold.release(); }
    expect((await within(dl, 'reconnect after tombstone row wait', reconnecting)).status).toBe(200);
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'new-tool' });
    expect(await deletedIds()).toEqual(['replacement-tool']);
  }, 30_000);

  it('ordinary reconnect tears down the old tool', async () => {
    const callback = await beginConnect(); tool('new-tool');
    expect((await callback()).status).toBe(200);
    expect((await row())).toMatchObject({ deletedAt: null, toolConnectionId: 'new-tool' });
    expect(await deletedIds()).toEqual(['old-tool']);
  });
  it('ordinary delete tears down once and a second delete is refused', async () => {
    expect((await remove()).errors).toBeUndefined();
    expect((await row()).deletedAt).not.toBeNull();
    expect(await deletedIds()).toEqual(['old-tool']);
    expect((await remove()).errors).toBeDefined();
    expect(await deletedIds()).toEqual(['old-tool']);
  });
});
