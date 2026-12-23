/**
 * #7866 (cor:agt:070:07; QVZ answered, Holger, 2026-12-21): a host key's ANSWERED root fields that no door recorded are recorded
 * centrally at the request settle (`settleRequestHostKeyUses`), as one `call` use each, in the request's one row. A refusal is
 * never recorded centrally (it stays each door's job), a root a door records is covered (one call, one use, no row changes), a
 * nested field is not a use of its own, and only a key that holds or held `host:operate` records. Every probe goes through the
 * real server over HTTP with the key as the bearer, because the row is written at the operation's end.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { hostOfKeyForRecord, recordHostKeyUseApart, settleRequestHostKeyUses } from '../../../lib/hostOperations/hostKey.js';
import { markHostKeyUsesHeld, requestHostKeyUseStorage, withRootFieldOrdinals } from '../../../../../shared/lib/requestHostKeyUse.js';
import { answeredRoots } from '../hostKeyUsePlugin.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const R = resolvers as any;

let server: Server;
let base: string;
let w: World;
let managerId: string;
let rawHostKey: string;
let hostKeyId: string;
let otherAppId: string;
let tasks: string[];
let nodeId: string;
/** `host_key_uses` is append-only, so a step reads the rows written since the last {@link rebase}. */
let baseline = 0;

beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); // the signing field of the nested-field tests
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await closeServerIfStarted(server);
  await cleanDb(db);
  await dropTestActions();
});

const asManager = () => ({ db, userId: managerId, roles: ['READER'] }) as Context;

async function mkTask(appId: string, title: string): Promise<string> {
  const made = await R.Mutation.createAgentTask({}, { input: { appRef: appId, title, closeSessionWhenDone: false } }, asManager());
  return made.id ?? made.task?.id;
}

async function mkKey(label: string, host: string | null): Promise<{ raw: string; id: string }> {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const key = await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
  if (host) {
    await joinHostForKey(db, key.id, host);
    await R.Mutation.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: host }, asManager());
    await R.Mutation.grantAppKeyScope({}, { id: key.id, scope: 'attention:deliver' }, asManager()); // acknowledgeWakes asks for it
  }
  return { raw, id: key.id };
}

beforeEach(async () => {
  baseline = 0;
  await cleanDb(db);
  w = await seedWorld();
  managerId = w.userId;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  const host = await mkKey('orca1', 'orca1');
  rawHostKey = host.raw;
  hostKeyId = host.id;
  otherAppId = (await db.app.create({ data: { organizationId: w.orgId, name: 'Other', urn: `${w.orgUrn}:other6234` }, select: { id: true } })).id;
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: w.orgId, urn: `${w.orgUrn}:central-mem`, name: 'centralmem', class: 'app', appId: w.appId } });
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'policy', name: 'Policy', content: 'Body' } })).id;
  tasks = [await mkTask(w.appId, 't1'), await mkTask(w.appId, 't2'), await mkTask(w.appId, 't3')];
});

const post = (query: string, variables: Record<string, unknown> = {}, bearer = rawHostKey) =>
  fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ query, variables }) });
const run = async (query: string, variables: Record<string, unknown> = {}, bearer?: string) => {
  const res = await post(query, variables, bearer);
  expect(res.status).toBe(200);
  return (await res.json()) as { data?: any; errors?: Array<{ path?: string[]; extensions?: { code?: string } }> };
};
type Row = { action: string; actions: string[] | null; count: number | null; refusedCode: string | null; operationId: string | null; operationIds: string[] | null };
/** `host_key_uses` is append-only (a trigger refuses delete), so a step reads the rows written since the last {@link rebase}. */
const allRows = async (keyId = hostKeyId): Promise<Row[]> =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] }))
    .map((r) => ({ action: r.action, actions: r.actions, count: r.count, refusedCode: r.refusedCode, operationId: r.operationId, operationIds: r.operationIds }));
const rows = async (keyId = hostKeyId) => (await allRows(keyId)).slice(baseline);
const rebase = async () => { baseline = (await allRows()).length; };
const shape = (r: Row) => [r.action, r.actions, r.count, r.refusedCode];
/** The code a root field of a request was refused with, read from the response (never guessed). */
const codeAt = (body: { errors?: Array<{ path?: string[]; extensions?: { code?: string } }> }, field: string) =>
  body.errors?.find((e) => e.path?.[0] === field)?.extensions?.code;


describe('#7866 the central recorder', () => {
  it('1: a root field no door records, answered, leaves one `call` row: no count, no refusal, no operation', async () => {
    const body = await run('{ serverInfo { __typename } }');
    expect(body.errors).toBeUndefined();
    const got = await db.hostKeyUse.findMany({ where: { appKeyId: hostKeyId } });
    expect(got.map((r) => [r.action, r.actions, r.count, r.refusedCode, r.operationId, r.operationIds])).toEqual([['call', ['call'], null, null, null, []]]);
  });

  it.each(['serverInfo { __typename }', 'apps { __typename }', 'agents { __typename }', 'channels { __typename }', 'registerEntries { __typename }', 'aiModelPrices { __typename }', 'myApp { id }'])('2: %s answers and leaves one call row', async (field) => {
    const body = await run(`{ ${field} }`);
    expect(codeAt(body, field.split(' ')[0]!)).toBeUndefined();
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('3: an answer that carries nothing is answered too', async () => {
    const body = await run('{ channels(limit: 0) { __typename } }');
    expect(body.errors).toBeUndefined();
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('4: two uncovered answered roots are one row, one `call` action (one request is one use)', async () => {
    await run('{ a: serverInfo { __typename } b: apps { __typename } c: myApp { id } }');
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('5: a root a door already records is covered: its row is exactly what it was, with no `call` added', async () => {
    await run('query($a:ID!){agentTask(ref:$a){id}}', { a: tasks[0] });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 1, null]]);
  });

  it('6: a covered root beside an uncovered one: one row, actions in root order, the count only the door\'s', async () => {
    await run('query($a:ID!){t: agentTask(ref:$a){id} s: serverInfo { __typename }}', { a: tasks[0] });
    expect((await rows()).map(shape)).toEqual([['read', ['read', 'call'], 1, null]]);
    await rebase();
    await run('query($a:ID!){s: serverInfo { __typename } t: agentTask(ref:$a){id}}', { a: tasks[0] });
    expect((await rows()).map(shape)).toEqual([['call', ['call', 'read'], 1, null]]);
  });

  it('7: an answered root, a covered root and a refused root: one row; the refused one adds only its door\'s code', async () => {
    const body = await run('query($a:ID!,$o:ID!){s: serverInfo { __typename } t: agentTask(ref:$a){id} x: agentTasks(appRef:$o){id}}', { a: tasks[0], o: otherAppId });
    expect(codeAt(body, 'x')).toBe('APP_NOT_FOUND');
    expect((await rows()).map(shape)).toEqual([['call', ['call', 'read'], 1, 'APP_NOT_FOUND']]);
  });

  it('8: a refused root no door records leaves no row, aliased or not (a refusal is not recorded centrally)', async () => {
    const body = await run('{ r: agent(ref:"nope") { id } }');
    expect(body.errors?.some((e) => e.path?.[0] === 'r')).toBe(true);
    expect(await rows()).toEqual([]);
    const plain = await run('{ agent(ref:"nope") { id } }');
    expect(plain.errors?.some((e) => e.path?.[0] === 'agent')).toBe(true);
    expect(await rows()).toEqual([]);
  });

  it('9: a refusal beside an answered root: the answered one is recorded, the refused alias is not (alias keys the response)', async () => {
    const body = await run('{ ok: serverInfo { __typename } r: agent(ref:"nope") { id } }');
    expect(body.errors?.some((e) => e.path?.[0] === 'r')).toBe(true);
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('10: a nested field of an answered root is not a use of its own', async () => {
    await run('{ myApp { id name urn } }');
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('11: a key that never held host:operate records nothing, and nothing is even tried', async () => {
    const plain = await mkKey('plain', null);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined); // a write that was tried and refused would be logged
    expect((await run('{ serverInfo { __typename } apps { __typename } }', {}, plain.raw)).errors).toBeUndefined();
    expect(await db.hostKeyUse.count()).toBe(0);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('12: a key whose host:operate scope was revoked still records under its latest host', async () => {
    await R.Mutation.revokeAppKeyScope({}, { id: hostKeyId, scope: 'host:operate' }, asManager());
    await run('{ serverInfo { __typename } }');
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });

  it('13: the row passes both CHECKs; a `call` row with a count or a refusal does not', async () => {
    const hostId = (await hostOfKeyForRecord(db, { appKeyId: hostKeyId, appId: w.appId }))!;
    const base = { appKeyId: hostKeyId, appId: w.appId, hostId, action: 'call' };
    await db.hostKeyUse.create({ data: { id: generateId(), ...base } });
    await db.hostKeyUse.create({ data: { id: generateId(), ...base, actions: ['call'] } });
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, count: 1 } })).rejects.toThrow(/chk_host_key_uses_shape/);
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, refusedCode: 'NOT_FOUND' } })).rejects.toThrow(/chk_host_key_uses_shape/);
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, action: 'nonsense' } })).rejects.toThrow(/chk_host_key_uses_shape/);
  });

  it('14: a failed central write is logged and the answer stands', async () => {
    const spy = vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('boom'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const body = await run('{ serverInfo { __typename } }');
    expect(body.errors).toBeUndefined();
    expect(body.data.serverInfo.__typename).toBeTruthy();
    expect(quiet).toHaveBeenCalled();
    spy.mockRestore(); quiet.mockRestore();
  });

  it('15: a nested signing field of a ONE-root request covers that root: one `read` row, no `call` (#6520)', async () => {
    const body = await run('query($n:ID!){node(ref:$n){signatureStatus{state}}}', { n: nodeId });
    expect(body.errors).toBeUndefined();
    expect((await rows()).map(shape)).toEqual([['read', ['read'], null, null]]);
  });

  it('16: the same field beside a second root cannot be placed: the row lists `call` AND `read` (the stated limit, never a missing use)', async () => {
    const body = await run('query($n:ID!){node(ref:$n){signatureStatus{state}} serverInfo{__typename}}', { n: nodeId });
    expect(body.errors).toBeUndefined();
    const [row] = await rows();
    expect([...row!.actions!].sort()).toEqual(['call', 'read']);
    expect(await rows()).toHaveLength(1);
  });

  it('17: a mutation root a door records (a wake ack) is covered: its own row, no `call`', async () => {
    const body = await run('mutation{ acknowledgeWakes(proofs:[]){__typename} }');
    expect(body.errors).toBeUndefined();
    expect((await rows()).map((r) => r.actions)).toEqual([['wake_ack']]); // covered: the door's own row, no call
  });
});

describe('#7866 answeredRoots reads the response and never throws', () => {
  const ctx = (errors: unknown, extra: Record<string, unknown> = {}, kind = 'single') =>
    ({ contextValue: { appKeyId: 'k', appId: 'a', ...extra }, response: { body: { kind, singleResult: { errors } } } }) as never;
  it('an error AT the root refuses it, alias included; a deeper error is a partial answer, not a refusal', () => {
    const got = answeredRoots(ctx([{ path: ['x'] }, { path: ['myApp', 'name'] }, { path: ['agent', 0, 'id'] }]));
    expect([...got!.refused]).toEqual(['x']);
  });
  it('an error with no path refuses nothing', () => {
    expect([...answeredRoots(ctx([{ message: 'boom' }]))!.refused]).toEqual([]);
  });
  it('a request with no App key (a person) records nothing centrally, and nothing is even tried (the `!answer.key` guard)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], uses: [], rootFields: [{ ordinal: 0, key: 'serverInfo' }] }, async () => {
      await settleRequestHostKeyUses(db, { key: null, refused: new Set() });
    });
    expect(await db.hostKeyUse.count()).toBe(0);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });
  it('the same request with the key writes its `call` row (the control for the guard above)', async () => {
    const key = { appKeyId: hostKeyId, appId: w.appId };
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], uses: [], rootFields: [{ ordinal: 0, key: 'serverInfo' }] }, async () => {
      await settleRequestHostKeyUses(db, { key, refused: new Set() });
    });
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });
  /** The id of a transaction that COMMITTED, or of one that ROLLED BACK: what a door's held use names under `xid`. */
  const xidOfTx = async (commit: boolean): Promise<string> => {
    let xid = '';
    try {
      await db.$transaction(async (tx) => {
        xid = (await tx.$queryRaw<[{ xid: string }]>`SELECT pg_current_xact_id()::text AS xid`)[0].xid;
        if (!commit) throw new Error('roll back');
      });
    } catch { /* the rollback is the point */ }
    return xid;
  };
  const settleWithDoorUse = async (xid: string) => {
    const hostId = (await hostOfKeyForRecord(db, { appKeyId: hostKeyId, appId: w.appId }))!;
    const door = { root: 0, seq: 0, appKeyId: hostKeyId, appId: w.appId, hostId, action: 'read', operationId: null, count: 2, refusedCode: null, xid };
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], uses: [door], rootFields: [{ ordinal: 0, key: 'serverInfo' }] }, async () => {
      await settleRequestHostKeyUses(db, { key: { appKeyId: hostKeyId, appId: w.appId }, refused: new Set() });
    });
  };
  it('a door whose transaction ROLLED BACK does not cover its root: the answered root gets its `call` and the dropped use leaves nothing', async () => {
    await settleWithDoorUse(await xidOfTx(false));
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });
  it('control: a door whose transaction COMMITTED covers its root: its own row, no `call`', async () => {
    await settleWithDoorUse(await xidOfTx(true));
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 2, null]]);
  });
  it('a person (a user id) or no key names no key', () => {
    expect(answeredRoots(ctx([], { userId: 'u' }))!.key).toBeNull();
    expect(answeredRoots(ctx([], { appKeyId: undefined }))!.key).toBeNull();
    expect(answeredRoots(ctx([]))!.key).toEqual({ appKeyId: 'k', appId: 'a' });
  });
  it('incremental delivery, a missing response and a throwing context all give undefined', () => {
    expect(answeredRoots(ctx([], {}, 'incremental'))).toBeUndefined();
    expect(answeredRoots({ contextValue: {} } as never)).toBeUndefined();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const boom = { get appKeyId(): string { throw new Error('boom'); } };
    expect(answeredRoots({ contextValue: boom, response: { body: { kind: 'single', singleResult: { errors: [] } } } } as never)).toBeUndefined();
    spy.mockRestore();
  });
});

describe('#7956 an answered MUTATION root no door records is recorded as `call` too', () => {
  // No mutation a host key can have answered lacks a door (probed: createAgentTask, recordAgentTaskProgress, setAgentTaskPriority and
  // acknowledgeDeliveryBatches refuse it; the rest record their own use), so these run the real root wrapper and the real settle over a
  // stub Mutation type, in a request store, exactly as the plugin does. Kills: a central pass that reads only Query roots, or one that
  // covers a mutation root by its position instead of by a use held under it.
  const key = () => ({ appKeyId: hostKeyId, appId: w.appId });
  const info = (field: string) => [{}, {}, {}, { path: { key: field } }] as const;
  const wrapped = () => withRootFieldOrdinals({
    Mutation: {
      bare: async () => ({ ok: true }),
      covered: async () => { await recordHostKeyUseApart(db, key(), 'wake_ack', { count: 1 }); return { ok: true }; },
    },
  }) as { Mutation: Record<'bare' | 'covered', (...a: readonly unknown[]) => Promise<unknown>> };
  const request = async (fields: Array<'bare' | 'covered'>, refused: string[] = []) => {
    const m = wrapped().Mutation;
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, async () => {
      markHostKeyUsesHeld();
      for (const f of fields) await m[f](...info(f)); // a mutation's root fields run in series
      await settleRequestHostKeyUses(db, { key: key(), refused: new Set(refused) });
    });
  };
  it('a lone answered mutation root with no door leaves one `call` row', async () => {
    await request(['bare']);
    expect((await rows()).map(shape)).toEqual([['call', ['call'], null, null]]);
  });
  it('beside a covered mutation root: one row, actions in root order, the count only the door\'s', async () => {
    await request(['covered', 'bare']);
    expect((await rows()).map(shape)).toEqual([['wake_ack', ['wake_ack', 'call'], 1, null]]);
    await rebase();
    await request(['bare', 'covered']);
    expect((await rows()).map(shape)).toEqual([['call', ['call', 'wake_ack'], 1, null]]);
  });
  it('a covered mutation root alone gets no `call`', async () => {
    await request(['covered']);
    expect((await rows()).map(shape)).toEqual([['wake_ack', ['wake_ack'], 1, null]]);
  });
  it('a REFUSED mutation root with no door leaves nothing (a refusal is not recorded centrally)', async () => {
    await request(['bare'], ['bare']);
    expect(await rows()).toEqual([]);
  });
});
