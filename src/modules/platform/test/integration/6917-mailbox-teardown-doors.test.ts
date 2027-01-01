/**
 * amalit-server#6917 (hrn:node:hadronmemory.com:specs:cor:int:030:03, clauses 1, 2 and 4): every door that ends a mail, calendar or
 * Drive tool connection RECORDS the teardown in `chat_tool_teardown_intents`, in the same transaction as its core row, and the sweep
 * retries it until the tool confirms. The doors: the connection delete, a reconnect that supersedes a tool connection, a connect that
 * fails after the tool minted one, and a person's erasure. And two first connects of one mailbox at once leave one live row and one
 * tool connection: the loser's tool connection is recorded for teardown.
 *
 * Real server and database; only the provider tool client is replaced. Its delete answers "not confirmed", so every intent stays
 * PENDING and can be read.
 */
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
import { createToolConnection } from '../../lib/emailClient.js';
import { chatToolTeardownIdle } from '../../lib/chatToolTeardown.js';
import { erasePersonConnections } from '../../controller/operations/erasePersonData.js';
import { deleteUserAccount } from '../../../auth/controller/operations/deleteUser.js';
import { deleteToolConnection } from '../../lib/emailClient.js';

const provider = 'gmail';
const email = 'doors6917@example.test';
let server: Server;
let base: string;
let orgId: string;
let userId: string;
const saved: Record<string, string | undefined> = {};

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
  vi.mocked(createToolConnection).mockReset();
  vi.mocked(deleteToolConnection).mockClear();
  await cleanDb(db);
  process.env.GMAIL_CLIENT_ID = 'client-6917';
  const user = await db.user.create({ data: { githubId: 6917001, githubUsername: 'doors6917-admin', roles: ['ADMIN'] } });
  userId = user.id;
  orgId = (await db.organization.create({ data: { name: 'Doors 6917', urn: 'doors6917' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
});

async function gql(query: string) {
  const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await signJwt({ sub: userId, roles: ['ADMIN'] })}` }, body: JSON.stringify({ query }) });
  return res.json() as Promise<{ data?: Record<string, unknown>; errors?: unknown }>;
}
/** Start a connect flow and pass its interstitial; returns the flow id and the callback to fire. */
async function beginConnect() {
  const r = await gql('mutation { startConnection(provider: GMAIL, orgRef: "doors6917") { flowId authorizeUrl } }');
  expect(r.errors).toBeUndefined();
  const { flowId, authorizeUrl } = r.data!.startConnection as { flowId: string; authorizeUrl: string };
  const confirm = await confirmConnect(authorizeUrl);
  expect(confirm.status).toBe(302);
  const state = new URL(confirm.headers.get('location')!).searchParams.get('state');
  expect(state).toBeTruthy();
  return { flowId, callback: () => fetch(`${base}/auth/gmail/callback?code=code&state=${state}`, { redirect: 'manual' }) };
}
function tool(id: string, during?: () => Promise<void>) {
  vi.mocked(createToolConnection).mockImplementationOnce(async () => {
    await during?.();
    return { id, provider, mailboxEmail: email, displayName: email } as Awaited<ReturnType<typeof createToolConnection>>;
  });
}
const existingRow = (toolConnectionId: string) => db.exchangeConnection.create({
  data: { organizationId: orgId, userId, provider, mailboxEmail: email, displayName: email, toolConnectionId, syncStatus: 'OK' },
});
/** The recorded intents, after the first attempts the doors started have finished. */
async function intents() {
  await chatToolTeardownIdle();
  return db.chatToolTeardownIntent.findMany({ orderBy: { toolConnectionId: 'asc' } });
}

describe('#6917: every door records the mailbox tool teardown', () => {
  it('the connection delete records one PENDING intent for its tool connection, with the row it deleted', async () => {
    const row = await existingRow('old-tool');
    expect((await gql(`mutation { deleteExchangeConnection(id: "${row.id}") }`)).errors).toBeUndefined();
    expect(await intents()).toEqual([expect.objectContaining({
      kind: provider, provider, toolConnectionId: 'old-tool', connectionId: row.id, state: 'PENDING', attempts: 1,
    })]);
  });

  it('a reconnect records the tool connection it supersedes, and not the one it keeps', async () => {
    const row = await existingRow('old-tool');
    const { callback } = await beginConnect(); tool('new-tool');
    expect((await callback()).status).toBe(200);
    expect(await db.exchangeConnection.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deletedAt: null, toolConnectionId: 'new-tool' });
    expect(await intents()).toEqual([expect.objectContaining({ kind: provider, toolConnectionId: 'old-tool', connectionId: row.id, state: 'PENDING' })]);
  });

  it('a connect refused after the tool minted a connection records that tool connection, and writes no row', async () => {
    const { callback } = await beginConnect();
    // The initiator loses ADMIN while the tool call is in flight: the in-transaction re-judge refuses the write.
    tool('minted-tool', async () => {
      await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId } }, data: { role: 'READER' } });
      await db.user.update({ where: { id: userId }, data: { roles: [] } });
    });
    expect((await callback()).status).toBe(200);
    expect(await db.exchangeConnection.count()).toBe(0);
    expect(await intents()).toEqual([expect.objectContaining({ kind: provider, toolConnectionId: 'minted-tool', connectionId: null, state: 'PENDING' })]);
  });

  it('a person\'s erasure records one intent per tool connection it deletes, in its own transaction', async () => {
    await existingRow('erased-tool');
    await db.exchangeConnection.create({ data: { organizationId: orgId, userId, provider: 'google-cal', mailboxEmail: email, displayName: email, toolConnectionId: 'erased-cal', syncStatus: 'OK' } });
    const after = await db.$transaction((tx) => erasePersonConnections(tx, userId));
    expect(await db.exchangeConnection.count()).toBe(0);
    expect((await db.chatToolTeardownIntent.findMany()).map((i) => [i.kind, i.toolConnectionId, i.state]).sort()).toEqual([
      ['gmail', 'erased-tool', 'PENDING'], ['google-cal', 'erased-cal', 'PENDING'],
    ]);
    await after();
    expect((await intents()).every((i) => i.state === 'PENDING')).toBe(true);
  });

  it('an erasure that rolls back records nothing', async () => {
    await existingRow('kept-tool');
    await expect(db.$transaction(async (tx) => { await erasePersonConnections(tx, userId); throw new Error('rollback'); })).rejects.toThrow('rollback');
    expect(await db.exchangeConnection.count()).toBe(1);
    expect(await intents()).toEqual([]);
  });

  it('a recorded teardown never names a tool connection a live row holds', async () => {
    const { callback } = await beginConnect(); tool('fresh-tool');
    expect((await callback()).status).toBe(200);
    expect(await db.exchangeConnection.findFirstOrThrow()).toMatchObject({ deletedAt: null, toolConnectionId: 'fresh-tool' });
    expect(await intents()).toEqual([]);
  });
});

/** A commit that fails AFTER every statement ran (a deferred constraint trigger on the connection rows), then the trigger is dropped. */
async function withFailingCommit(run: () => Promise<void>) {
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION fail_commit_9351() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused (#9351)'; END $$`);
  await db.$executeRawUnsafe('CREATE CONSTRAINT TRIGGER fail_commit_9351 AFTER INSERT OR UPDATE ON exchange_connections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit_9351()');
  try { await run(); } finally {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_commit_9351 ON exchange_connections');
    await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS fail_commit_9351()');
  }
}

describe('#9351: a commit that fails after the teardown was recorded leaves no trace of it', () => {
  it('the connection delete: the row stays, no intent is recorded and the tool is asked nothing', async () => {
    const row = await existingRow('kept-tool');
    await withFailingCommit(async () => {
      expect((await gql(`mutation { deleteExchangeConnection(id: "${row.id}") }`)).errors).toBeDefined();
    });
    expect(await db.exchangeConnection.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deletedAt: null, toolConnectionId: 'kept-tool' });
    expect(await intents()).toEqual([]);
    expect(vi.mocked(deleteToolConnection)).not.toHaveBeenCalled();
  });

  it('a reconnect: the row keeps its tool connection, the superseded one is not recorded, and the one the failed connect minted is', async () => {
    const row = await existingRow('old-tool');
    const { callback } = await beginConnect(); tool('new-tool');
    await withFailingCommit(async () => { expect((await callback()).status).toBe(200); });
    expect(await db.exchangeConnection.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ toolConnectionId: 'old-tool' });
    expect(await intents()).toEqual([expect.objectContaining({ toolConnectionId: 'new-tool', connectionId: null, state: 'PENDING' })]);
  });
});

describe('#9351: more than the first connect', () => {
  it('a second reconnect records the tool connection the first reconnect made live, and never the one it keeps', async () => {
    const row = await existingRow('old-tool');
    const one = await beginConnect(); tool('mid-tool');
    expect((await one.callback()).status).toBe(200);
    const two = await beginConnect(); tool('last-tool');
    expect((await two.callback()).status).toBe(200);
    expect(await db.exchangeConnection.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ toolConnectionId: 'last-tool' });
    expect((await intents()).map((i) => i.toolConnectionId)).toEqual(['mid-tool', 'old-tool']);
  });

  it('a connect that reuses the tool connection the row already holds records nothing', async () => {
    await existingRow('same-tool');
    const { callback } = await beginConnect(); tool('same-tool');
    expect((await callback()).status).toBe(200);
    expect(await intents()).toEqual([]);
  });
});

describe('#9351: the account deletion', () => {
  it('records one intent per tool connection in its transaction, and the first attempt asks the tool after the commit', async () => {
    const row = await existingRow('account-tool');
    await deleteUserAccount(db, { targetUserId: userId, actorUserId: userId });
    expect(await db.exchangeConnection.count({ where: { id: row.id } })).toBe(0);
    expect(await intents()).toEqual([expect.objectContaining({ kind: provider, toolConnectionId: 'account-tool', connectionId: row.id, state: 'PENDING', attempts: 1 })]);
    expect(vi.mocked(deleteToolConnection).mock.calls.map((c) => c[1])).toEqual(['account-tool']);
  });
});

describe('#9351: a connect that waits for the mailbox lock longer than its transaction allows', () => {
  it('fails like any write failure: no row, and the tool connection it minted is recorded for teardown', async () => {
    const { callback } = await beginConnect(); tool('timed-out-tool');
    // The same advisory key the connect takes; held by a transaction of this test, so the connect waits on it.
    const hold = await holdInTransaction(db, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mailbox-connect'), hashtext(${orgId} || '/' || ${provider} || '/' || ${email}))`;
    }, { timeoutMs: 30_000 });
    // The connect's own transaction (the one with the 30 s timeout) gets a short one here; every other transaction runs as it is.
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, '$transaction').mockImplementation(((fn: unknown, options?: { timeout?: number }) =>
      real(fn, options?.timeout === 30_000 ? { ...options, timeout: 400, maxWait: 5_000 } : options)) as never);
    const dl = deadline(20_000);
    try {
      const pending = callback();
      await new Promise((r) => setTimeout(r, 1_500)); // past the shortened timeout, still holding the lock
      hold.release();
      expect((await within(dl, 'timed-out connect', pending)).status).toBe(200);
    } finally { hold.release(); spy.mockRestore(); }
    expect(await db.exchangeConnection.count()).toBe(0);
    expect(await intents()).toEqual([expect.objectContaining({ toolConnectionId: 'timed-out-tool', connectionId: null, state: 'PENDING' })]);
  }, 60_000);
});

describe('#6917: two first connects of one mailbox at once', () => {
  it('leave one live row and one tool connection: the loser\'s tool connection is recorded for teardown', async () => {
    const first = await beginConnect();
    const second = await beginConnect();
    tool('first-tool'); tool('second-tool');
    // Hold the first connect after its upsert and before its commit: its flow row is the last thing it writes in the transaction.
    const hold = await holdInTransaction(db, async (tx) => {
      await tx.$queryRaw`SELECT id FROM connection_flows WHERE id = ${first.flowId} FOR UPDATE`;
    }, { timeoutMs: 30_000 });
    const dl = deadline(20_000);
    const firstPending = first.callback();
    let secondPending: Promise<Response> | undefined;
    try {
      const firstWaiter = await waitBlocked(db, dl, { blockedBy: [hold.pid] });
      secondPending = second.callback();
      // The second connect must now wait on the first one (whatever it waits on), never pass it.
      await waitBlocked(db, dl, { blockedBy: [firstWaiter.pid] });
    } finally { hold.release(); }
    expect((await within(dl, 'first connect', firstPending)).status).toBe(200);
    expect((await within(dl, 'second connect', secondPending!)).status).toBe(200);
    const rows = await db.exchangeConnection.findMany({ where: { deletedAt: null } });
    expect(rows).toHaveLength(1);
    const kept = rows[0]!.toolConnectionId;
    const lost = kept === 'first-tool' ? 'second-tool' : 'first-tool';
    expect(await intents()).toEqual([expect.objectContaining({ kind: provider, toolConnectionId: lost, state: 'PENDING' })]);
  }, 60_000);
});
