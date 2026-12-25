/**
 * #5989 (cor:agt:070:07, QCM: "one call is one use; a nested field read is not its own use"; QOA A: a host key's use record is
 * an audit record, one entry per call): `agentTasks { clonedFrom }` over N cloned tasks wrote 1 + N `host_key_uses` rows,
 * because `AgentTask.clonedFrom` ran `withReadableTask`, whose key arm records a call of its own, outside the parent door's
 * async context. The field is now part of the operation that selected it: it records nothing when a door of the operation
 * recorded, before or after the field ran (#6147's rule), and at most one null-count row for the operation when none did.
 *
 * Every probe goes over HTTP through the real server with a host key as the bearer, because the settlement is the
 * operation's end (`willSendResponse`), which a direct resolver call never reaches.
 *
 * Not constructible with a key: a write door that ADMITS the key and returns an AgentTask. No App key is admitted to a task
 * write (`resolveTaskActor` needs a user), so `cloneAgentTask { clonedFrom }` is refused before the field runs and pin 5's
 * "mutation operation" shape reduces to the refusal control (4). The ordering is pinned with two doors in one operation.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { markHostKeyDoorRecorded, requestHostKeyUseStorage } from '../../../../../shared/lib/requestHostKeyUse.js';
import { operationFieldReadCall, settleSigningFieldUse } from '../../../../core/api/graphql/schema/signingKeyUse5815.js';
import { hostOfKeyForRecord, recordHostKeyUse, recordHostKeyUseApart, recordedKeyCall } from '../../../lib/hostOperations/hostKey.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let server: Server;
let base: string;
let w: World;
let manager: { id: string };
let rawHostKey: string;
let hostKeyId: string;
let otherAppId: string;
let source: string;
let clones: string[];
/** `host_key_uses` is append-only (a trigger refuses delete), so a step reads the rows written since the last {@link rebase}. */
let baseline = 0;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
  await cleanDb(db);
  await dropTestActions();
});

async function mkTask(appId: string, title: string, clonedFromId?: string): Promise<string> {
  const made = await M.createAgentTask({}, { input: { appRef: appId, title, closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
  const id = made.id ?? made.task?.id;
  if (clonedFromId) await db.agentTask.update({ where: { id }, data: { clonedFromId } });
  return id;
}

async function mkHostKey(label: string, host: string | null): Promise<{ raw: string; id: string }> {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const key = await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
  if (host) {
    await joinHostForKey(db, key.id, host);
    await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: host }, { db, userId: manager.id, roles: ['READER'] } as Context);
  }
  return { raw, id: key.id };
}

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  baseline = 0;
  await cleanDb(db);
  w = await seedWorld();
  manager = { id: w.userId };
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager.id, role: 'ADMIN' } });
  const host = await mkHostKey('orca1', 'orca1');
  rawHostKey = host.raw;
  hostKeyId = host.id;
  otherAppId = (await db.app.create({ data: { organizationId: w.orgId, name: 'Other', urn: `${w.orgUrn}:other5989` }, select: { id: true } })).id;
  source = await mkTask(w.appId, 'source');
  clones = [await mkTask(w.appId, 'clone-1', source), await mkTask(w.appId, 'clone-2', source), await mkTask(w.appId, 'clone-3', source)];
});

const post = (query: string, variables: Record<string, unknown> = {}, bearer = rawHostKey) =>
  fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ query, variables }) });
const run = async (query: string, variables: Record<string, unknown> = {}, bearer?: string) => {
  const res = await post(query, variables, bearer);
  expect(res.status).toBe(200);
  return (await res.json()) as { data?: any; errors?: Array<{ extensions?: { code?: string } }> };
};
const allRows = async (keyId = hostKeyId) =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] })).map((r) => [r.action, r.count, r.refusedCode]);
const rows = async (keyId = hostKeyId) => (await allRows(keyId)).slice(baseline);
const rebase = async () => { baseline = (await allRows()).length; };

describe('#5989 a nested clonedFrom is part of the operation that selected it', () => {
  it('1: one list operation over N cloned tasks leaves one read row (was 1 + N)', async () => {
    const body = await run('query($a:ID!){agentTasks(appRef:$a){id clonedFrom{id}}}', { a: w.appId });
    expect(body.errors).toBeUndefined();
    const withSource = (body.data.agentTasks as Array<{ clonedFrom: { id: string } | null }>).filter((t) => t.clonedFrom?.id === source);
    expect(withSource).toHaveLength(clones.length); // the field really ran for every clone
    expect(await rows()).toEqual([['read', 4, null]]); // the door's own count: source + 3 clones
  });

  it('1b: a single-task door that selects clonedFrom leaves one row, the door\'s own (count 1)', async () => {
    const body = await run('query($t:ID!){agentTask(ref:$t){id clonedFrom{id}}}', { t: clones[0] });
    expect(body.errors).toBeUndefined();
    expect(body.data.agentTask.clonedFrom.id).toBe(source);
    expect(await rows()).toEqual([['read', 1, null]]);
  });

  it('3: control: agentTask(ref:) with no nested selection still leaves one read row, and a ref naming no task one row of count 0', async () => {
    await run('query($t:ID!){agentTask(ref:$t){id}}', { t: clones[0] });
    expect(await rows()).toEqual([['read', 1, null]]);
    await rebase();
    await run('query($t:ID!){agentTask(ref:$t){id clonedFrom{id}}}', { t: generateId() });
    expect(await rows()).toEqual([['read', 0, null]]);
  });

  it('4: control: a refused door still counts, in a write of its own, and a nested clonedFrom under a refused parent adds none', async () => {
    const foreign = await mkTask(otherAppId, 'foreign');
    const body = await run('query($t:ID!){agentTask(ref:$t){id clonedFrom{id}}}', { t: foreign });
    expect(body.data.agentTask).toBeNull(); // concealed as absent: the key's own App only
    expect(await rows()).toEqual([['read', 0, null]]);
    await rebase();
    const refused = await run('query($a:ID!){agentTasks(appRef:$a){id clonedFrom{id}}}', { a: otherAppId });
    expect(refused.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
    expect(await rows()).toEqual([['read', null, 'APP_NOT_FOUND']]);
  });

  it.each([
    ['the single-task door first', 'first:agentTask(ref:$t){id clonedFrom{id}} list:agentTasks(appRef:$a){id clonedFrom{id}}'],
    ['the list door first', 'list:agentTasks(appRef:$a){id clonedFrom{id}} first:agentTask(ref:$t){id clonedFrom{id}}'],
  ])('5: order: two doors in one operation leave ONE row for the request (#6234) and the nested fields add none, %s', async (_order, selection) => {
    const body = await run(`query($a:ID!,$t:ID!){${selection}}`, { a: w.appId, t: clones[1] });
    expect(body.errors).toBeUndefined();
    // #6234 (QEG-QEH A): one request is one use, its count the sum of the doors' own (1 + 4); none for the 1 + 3 clonedFrom reads.
    expect(await rows()).toEqual([['read', 5, null]]);
  });

  it('6: control: a key that never held host:operate records nothing', async () => {
    const plain = await mkHostKey('plain', null);
    const body = await run('query($a:ID!){agentTasks(appRef:$a){id clonedFrom{id}}}', { a: w.appId }, plain.raw);
    expect(body.errors).toBeUndefined();
    expect(await db.hostKeyUse.count({ where: { appKeyId: plain.id } })).toBe(0);
  });

  it('7: a clone source outside the key\'s App answers absent from the field and adds no row of its own', async () => {
    // The parent task lives in the key's App; its clone source is moved to another App, so the field is refused or answers absent.
    const foreignSource = await mkTask(otherAppId, 'foreign-source');
    await db.agentTask.update({ where: { id: clones[0]! }, data: { clonedFromId: foreignSource } });
    const body = await run('query($t:ID!){agentTask(ref:$t){id clonedFrom{id}}}', { t: clones[0] });
    expect(body.data.agentTask.clonedFrom).toBeNull();
    expect(await rows()).toEqual([['read', 1, null]]); // the door's row stands for the operation; the field adds none
  });
});

/**
 * The settlement with NO door in the operation (a field-only read: a nested read the request reaches without a root door that
 * records), through the same helpers the field resolvers use, inside one opened request store.
 */
describe('#5989 the operation\'s one row when no door recorded', () => {
  const ctxFor = (): Context => ({ workerCredential: null, db, appId: w.appId, appKeyId: hostKeyId, organizationId: w.orgId, roles: [] }) as Context;
  const inRequest = <T>(fn: () => Promise<T>) => requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, fn);

  it('two field reads and no door leave exactly one read row with no count', async () => {
    const ctx = ctxFor();
    await inRequest(async () => {
      await operationFieldReadCall(ctx, async () => 'a');
      await operationFieldReadCall(ctx, async () => 'b');
      expect(await rows()).toEqual([]); // parked: a field cannot know whether a door is still to come
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([['read', null, null]]);
  });

  it('a door that records after the fields ran drops the parked row', async () => {
    const ctx = ctxFor();
    await inRequest(async () => {
      await operationFieldReadCall(ctx, async () => 'a');
      markHostKeyDoorRecorded();
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([]);
  });

  it('a door that recorded before the fields ran leaves no row: the field\'s parked row is dropped at settlement', async () => {
    const ctx = ctxFor();
    await inRequest(async () => {
      markHostKeyDoorRecorded();
      await operationFieldReadCall(ctx, async () => 'a');
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([]);
  });

  it('a refused field read with no door records its refusal code as the operation\'s row', async () => {
    const ctx = ctxFor();
    const refusal = Object.assign(new Error('no'), { extensions: { code: 'FORBIDDEN' } });
    await inRequest(async () => {
      await expect(operationFieldReadCall(ctx, () => Promise.reject(refusal))).rejects.toBe(refusal);
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([['read', null, 'FORBIDDEN']]);
  });

  it('a commit check that REJECTS at the operation\'s end is treated as not recorded: the parked row is still written', async () => {
    const ctx = ctxFor();
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [{ ids: ['r1'], count: async () => { throw new Error('count failed'); } }], settles: true }, async () => {
      await operationFieldReadCall(ctx, async () => 'a');
      await expect(settleSigningFieldUse(ctx)).resolves.toBeUndefined();
    });
    expect(await rows()).toEqual([['read', null, null]]);
  });

  it('a commit check that rejects is logged as a fixed line and an error class only, never its message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = ctxFor();
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [{ ids: ['r1'], count: async () => { throw new Error('secret-detail-5989'); } }], settles: true }, async () => {
      await operationFieldReadCall(ctx, async () => 'a');
      await settleSigningFieldUse(ctx);
    });
    expect(log).toHaveBeenCalledTimes(1);
    const logged = log.mock.calls[0]!.map(String).join(' ');
    expect(logged).toContain('[signing-field-use] door check failed');
    expect(logged).not.toContain('secret-detail-5989');
  });

  it('only the FIRST parked outcome of an operation is written: a later field, admitted or refused, changes nothing', async () => {
    const refusal = Object.assign(new Error('no'), { extensions: { code: 'FORBIDDEN' } });
    const ctx = ctxFor();
    await inRequest(async () => {
      await operationFieldReadCall(ctx, () => Promise.reject(refusal)).catch(() => undefined);
      await operationFieldReadCall(ctx, async () => 'b');
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([['read', null, 'FORBIDDEN']]);
    await rebase();
    const ctx2 = ctxFor();
    await inRequest(async () => {
      await operationFieldReadCall(ctx2, async () => 'a');
      await operationFieldReadCall(ctx2, () => Promise.reject(refusal)).catch(() => undefined);
      await settleSigningFieldUse(ctx2);
    });
    expect(await rows()).toEqual([['read', null, null]]);
  });

  it('a caller that is not a key reads clonedFrom as before and writes no use row, inside an operation too', async () => {
    const clone = await db.agentTask.findUniqueOrThrow({ where: { id: clones[0]! } });
    const person = { db, userId: manager.id, roles: ['READER'] } as Context;
    // The table is append-only, so the claim is "no row since here", not "no row": a count of the whole table would also fail on a row an earlier step left.
    const before = await db.hostKeyUse.count();
    await rebase();
    const out = await inRequest(async () => {
      const read = await (resolvers as any).AgentTask.clonedFrom(clone, {}, person);
      await settleSigningFieldUse(person);
      return read;
    });
    expect(out?.id).toBe(source);
    expect(await db.hostKeyUse.count()).toBe(before);
    expect(await rows()).toEqual([]);
  });

  it('a request store with NO settling plugin makes the field record for itself', async () => {
    const clone = await db.agentTask.findUniqueOrThrow({ where: { id: clones[0]! } });
    const out = await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, () => (resolvers as any).AgentTask.clonedFrom(clone, {}, ctxFor()));
    expect(out?.id).toBe(source);
    expect(await rows()).toEqual([['read', 1, null]]);
  });

  it('with no request store the clonedFrom field records for itself: one self-recorded read row', async () => {
    const clone = await db.agentTask.findUniqueOrThrow({ where: { id: clones[0]! } });
    const AT = (resolvers as any).AgentTask;
    const out = await AT.clonedFrom(clone, {}, ctxFor());
    expect(out?.id).toBe(source);
    expect(await rows()).toEqual([['read', 1, null]]);
  });

  /** Each writer of a use row marks the request, so a door's kind (admitted write, apart row, refusal) does not matter to the field. */
  const key = () => ({ appKeyId: hostKeyId, appId: w.appId });
  const fieldThenSettle = async (door: () => Promise<unknown>) => {
    const ctx = ctxFor();
    await inRequest(async () => {
      await operationFieldReadCall(ctx, async () => 'a');
      await door();
      await settleSigningFieldUse(ctx);
    });
    return rows();
  };
  it('a call recorded in its own transaction (recordHostKeyUse) is a door', async () => {
    const got = await fieldThenSettle(async () => { const hostId = (await hostOfKeyForRecord(db, key()))!; await db.$transaction((tx) => recordHostKeyUse(tx, { ...key(), hostId }, 'read', { count: 1 })); });
    expect(got).toEqual([['read', 1, null]]);
  });
  it('a use row written in a transaction that ROLLED BACK is not a door: the field row lands', async () => {
    const got = await fieldThenSettle(async () => {
      const hostId = (await hostOfKeyForRecord(db, key()))!;
      await db.$transaction(async (tx) => { await recordHostKeyUse(tx, { ...key(), hostId }, 'read', { count: 1 }); throw new Error('deadlock'); }).catch(() => undefined);
    });
    expect(got).toEqual([['read', null, null]]);
  });
  it('a use written apart (recordHostKeyUseApart, the recordingRefusal doors) is a door', async () => {
    expect(await fieldThenSettle(() => recordHostKeyUseApart(db, key(), 'read', { refusedCode: 'FORBIDDEN' }))).toEqual([['read', null, 'FORBIDDEN']]);
  });
  it('an admitted recordedKeyCall that writes nothing (countOf null) is not a door: the field\'s row is then the request\'s only record', async () => {
    expect(await fieldThenSettle(() => recordedKeyCall(db, key(), 'task_write', async () => 'ok', null))).toEqual([['read', null, null]]);
  });
  it('a use whose write FAILED does not mark the request, so the parked field row still lands', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const create = vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('down'));
    const got = await fieldThenSettle(() => recordHostKeyUseApart(db, key(), 'read', { count: 1 }));
    expect(create).toHaveBeenCalled();
    expect(got).toEqual([['read', null, null]]);
  });
  it('a batched HTTP request is refused, so one request is one operation and the flag cannot cross operations', async () => {
    const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rawHostKey}` }, body: JSON.stringify([{ query: '{__typename}' }, { query: '{__typename}' }]) });
    expect(res.status).toBe(400);
  });
});
