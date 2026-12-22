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
import { hostOfKeyForRecord } from '../../../lib/hostOperations/hostKey.js';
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
let baseline = 0;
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

  it('11: a key that never held host:operate, and a person, record nothing', async () => {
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
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, count: 1 } })).rejects.toThrow();
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, refusedCode: 'NOT_FOUND' } })).rejects.toThrow();
    await expect(db.hostKeyUse.create({ data: { id: generateId(), ...base, action: 'nonsense' } })).rejects.toThrow();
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
});
