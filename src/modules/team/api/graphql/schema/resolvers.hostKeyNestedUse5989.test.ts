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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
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
/** `host_key_uses` is append-only (a trigger refuses delete), so a step reads the rows written since the last {@link rows} call's baseline. */
let baseline = 0;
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

  it('5: order: two doors in one operation leave one row each and the nested fields add none, whichever resolves first', async () => {
    const body = await run('query($a:ID!,$t:ID!){first:agentTask(ref:$t){id clonedFrom{id}} list:agentTasks(appRef:$a){id clonedFrom{id}}}', { a: w.appId, t: clones[1] });
    expect(body.errors).toBeUndefined();
    expect((await rows()).map((r) => r[0])).toEqual(['read', 'read']); // one per root door (several root doors is #6234), none for the 1 + 3 clonedFrom reads
  });

  it('6: control: a key that never held host:operate records nothing', async () => {
    const plain = await mkHostKey('plain', null);
    const body = await run('query($a:ID!){agentTasks(appRef:$a){id clonedFrom{id}}}', { a: w.appId }, plain.raw);
    expect(body.errors).toBeUndefined();
    expect(await db.hostKeyUse.count()).toBe(0);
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
