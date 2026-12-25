/**
 * #6234 (cor:agt:070:07; Holger, 2026-12-08, QEG-QEJ, all A; QOA A: the use record is an audit record, one entry per call):
 * one host-key GraphQL request records ONE use, however many root fields it selects, mutations included. Before, every root
 * door wrote its own `host_key_uses` row (`recordedKeyCall`'s nested suppression covers only code inside one door), so two
 * aliased `agentTask(ref:)` fields left two rows. The one row lists every action (first use first; `action` the first), sums
 * the counts, carries the first refusal code in root-field order, and lists every operation named (Peter, team chat #193317).
 *
 * Every probe goes through the real server over HTTP with a host key as the bearer: the row is written at the operation's
 * end (`hostKeyUsePlugin`, `willSendResponse`), which a direct resolver call never reaches. The ordering, rollback,
 * operation-list and CHECK pins are in `resolvers.hostKeyUseSettle6234.test.ts`.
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

describe('#6234 one host-key GraphQL request records one use', () => {
  it('1: two aliased agentTask(ref:) root fields leave ONE read row, count 2 (was two rows)', async () => {
    const body = await run('query($a:ID!,$b:ID!){a:agentTask(ref:$a){id} b:agentTask(ref:$b){id}}', { a: tasks[0], b: tasks[1] });
    expect(body.errors).toBeUndefined();
    expect(body.data.a.id).toBe(tasks[0]);
    expect(body.data.b.id).toBe(tasks[1]);
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 2, null]]);
  });

  it('2a: a mutation with an admitted wake acknowledgement and a refused task write leaves one row listing both actions, first use first', async () => {
    // A mutation's roots run in order and a refused non-null root stops the ones after it, so the admitted root comes first.
    const body = await run('mutation($a:ID!){b:acknowledgeWakes(proofs:[]){__typename} a:createAgentTask(input:{appRef:$a,title:"x",closeSessionWhenDone:false}){id}}', { a: w.appId });
    const refused = codeAt(body, 'a');
    expect(refused).toMatch(/^[A-Z][A-Z0-9_]+$/); // a key is never admitted to a task write
    expect(codeAt(body, 'b')).toBeUndefined(); // the first root was admitted
    expect((await rows()).map(shape)).toEqual([['wake_ack', ['wake_ack', 'task_write'], 0, refused]]);
  });

  it('2b: two list reads in one request leave one row whose count is the SUM of what each answered', async () => {
    const body = await run('query($a:ID!,$s:String!){t:agentTasks(appRef:$a){id} h:agentTeamHosts(appRef:$s){hostId}}', { a: w.appId, s: w.appId });
    expect(body.errors).toBeUndefined();
    const t = body.data.t.length as number;
    const h = body.data.h.length as number;
    expect(t).toBe(3);
    expect(h).toBeGreaterThan(0);
    expect((await rows()).map(shape)).toEqual([['read', ['read'], t + h, null]]);
  });

  it('3: control: one root field leaves one row with its own count, actions exactly [action]', async () => {
    await run('query($a:ID!){agentTask(ref:$a){id}}', { a: tasks[0] });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 1, null]]);
    await rebase();
    await run('query($a:ID!){agentTasks(appRef:$a){id}}', { a: w.appId });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 3, null]]);
  });

  it('4a: a request whose only root field is refused leaves one row with its refusal code', async () => {
    const body = await run('query($a:ID!){agentTasks(appRef:$a){id}}', { a: otherAppId });
    expect(codeAt(body, 'agentTasks')).toBe('APP_NOT_FOUND');
    expect((await rows()).map(shape)).toEqual([['read', ['read'], null, 'APP_NOT_FOUND']]);
  });

  it('4b: one root admitted and a sibling refused leave one row carrying the refusal and the admitted count', async () => {
    const body = await run('query($a:ID!,$o:ID!){ok:agentTasks(appRef:$a){id} no:agentTasks(appRef:$o){id}}', { a: w.appId, o: otherAppId });
    expect(codeAt(body, 'ok')).toBeUndefined(); // admitted (a refused non-null sibling nulls the whole data, so read the errors)
    expect(codeAt(body, 'no')).toBe('APP_NOT_FOUND');
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 3, 'APP_NOT_FOUND']]);
  });

  it('4c: two refused roots with different codes leave the FIRST code in root-field order', async () => {
    // A query's roots all run (a mutation's stop at the first refused non-null root), so both refusals are recorded.
    const ta = 'agentTasks(appRef:$o){id}';
    const ds = 'hostDesiredState(appRef:$s,hostId:"orca2"){hostId}';
    const one = await run(`query($o:ID!){x:${ta}}`, { o: otherAppId });
    const two = await run(`query($s:String!){x:${ds}}`, { s: w.appId });
    const c1 = codeAt(one, 'x');
    const c2 = codeAt(two, 'x');
    expect(c1).toBeTruthy();
    expect(c2).toBeTruthy();
    expect(c1).not.toBe(c2); // two different codes, or the order could not show
    await rebase();
    await run(`query($o:ID!,$s:String!){p:${ta} q:${ds}}`, { o: otherAppId, s: w.appId });
    await run(`query($o:ID!,$s:String!){q:${ds} p:${ta}}`, { o: otherAppId, s: w.appId });
    expect((await rows()).map((r) => r.refusedCode)).toEqual([c1, c2]);
  });

  it('5: a mutation with several host-key root fields leaves one row (QEJ)', async () => {
    const body = await run('mutation{a:acknowledgeWakes(proofs:[]){__typename} b:acknowledgeWakes(proofs:[]){__typename} c:acknowledgeWakes(proofs:[]){__typename}}');
    expect(body.errors).toBeUndefined();
    expect((await rows()).map(shape)).toEqual([['wake_ack', ['wake_ack'], 0, null]]);
  });

  it('6: control: separate requests leave one row each, and concurrent requests on the same key never share a row', async () => {
    const q = 'query($a:ID!,$b:ID!){a:agentTask(ref:$a){id} b:agentTask(ref:$b){id}}';
    await Promise.all(Array.from({ length: 6 }, () => run(q, { a: tasks[0], b: tasks[1] })));
    await run('query($a:ID!){agentTask(ref:$a){id}}', { a: tasks[2] });
    const got = (await rows()).map(shape);
    expect(got).toHaveLength(7);
    expect(got.filter((r) => r[2] === 2)).toHaveLength(6);
    expect(got.filter((r) => r[2] === 1)).toHaveLength(1);
  });

  it('7: control: a key that never held host:operate, and a person, record nothing', async () => {
    const plain = await mkKey('plain', null);
    const body = await run('query($a:ID!,$b:ID!){a:agentTask(ref:$a){id} b:agentTask(ref:$b){id}}', { a: tasks[0], b: tasks[1] }, plain.raw);
    expect(body.errors).toBeUndefined();
    await R.Query.agentTasks({}, { appRef: w.appId }, asManager());
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('7b: an old-shape row (no lists) reads actions as [action] and operationIds as [operationId]; a request row reads its own lists', async () => {
    const hostId = (await hostOfKeyForRecord(db, { appKeyId: hostKeyId, appId: w.appId }))!;
    const opId = generateId();
    await db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKeyId, appId: w.appId, hostId, action: 'report', operationId: opId } });
    await db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKeyId, appId: w.appId, hostId, action: 'read', count: 2 } });
    const stored = await allRows();
    // A writer that leaves the lists out stores NULL (the client reads a NULL list back as []).
    const nulls = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM host_key_uses WHERE app_key_id = ${hostKeyId} AND actions IS NULL AND operation_ids IS NULL`;
    expect(Number(nulls[0]!.n)).toBe(2);
    expect(stored.map((r) => [r.actions, r.operationIds])).toEqual([[[], []], [[], []]]);
    const page = await R.AppKey.hostUsesPage({ id: hostKeyId, appId: w.appId }, {}, asManager());
    // #7479 (item 9): the lists are the `HostKeyUse` field resolvers', so a reader that returns the raw row gets them too
    const byAction = Object.fromEntries(page.items.map((u: any) => [u.action, [R.HostKeyUse.actions(u), R.HostKeyUse.operationIds(u)]]));
    expect(byAction).toEqual({ report: [['report'], [opId]], read: [['read'], []] });
    const list = await R.AppKey.hostUses({ id: hostKeyId, appId: w.appId }, {}, asManager());
    expect(list.map((u: any) => R.HostKeyUse.actions(u))).toEqual(expect.arrayContaining([['report'], ['read']]));
  });
});
