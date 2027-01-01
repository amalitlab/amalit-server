/**
 * hadron-server#7267 — pins for #7086's test gaps (items 1-4) and the NUL-byte refusal of `authoredWith` (item 5),
 * cor:dmo:060:16 as built.
 *
 * Over real HTTP against the assembled server, like `updateNodesAuthoredWith7040.test.ts`, whose fixture this repeats:
 * `holder` (org ADMIN) holds a worker of Agent `eng`, whose system memory lists one runnable task (`listed`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MISSING = 'node.write.task-used-missing';
const ORG = 'tu7267.example';
const NUL = '\u0000';

let http: Server;
let base: string;
let holderKey: string;
let sessionId: string;
let notesId: string;
let listedId: string;
let unlistedId: string;
let aId: string;
let bId: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

const savedEnforcement = process.env.TASK_USED_ENFORCEMENT;
afterEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS tu7267_drop_task ON nodes');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS tu7267_drop_task()');
  if (savedEnforcement === undefined) delete process.env.TASK_USED_ENFORCEMENT;
  else process.env.TASK_USED_ENFORCEMENT = savedEnforcement;
});
const enforce = (mode: 'accept' | 'warn' | 'refuse') => { process.env.TASK_USED_ENFORCEMENT = mode; };

beforeEach(async () => {
  delete process.env.TASK_USED_ENFORCEMENT;
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Task used pins', urn: ORG } });
  const holder = await db.user.create({ data: { handle: 'tu7267-holder', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: holder.id, oauthScopes: [], keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4) } });
  holderKey = raw;
  const sysId = (await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'eng system', urn: `${ORG}:eng-system` } })).id;
  notesId = (await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'notes', urn: `${ORG}:notes` } })).id;
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'eng', urn: `${ORG}:eng`, visibility: 'ORGANIZATION', systemMemoryId: sysId } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${ORG}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: holder.id },
  });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: app.id, userId: holder.id, workerId: worker.id, agentId: agent.id } })).id;
  const node = async (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
    (await db.node.create({ data: { memoryId, loc, name: loc, content: 'body', ...extra } as never })).id;
  listedId = await node(sysId, 'tasks:build', { isRunnable: true });
  unlistedId = await node(notesId, 'other-task', { isRunnable: true });
  aId = await node(notesId, 'a', { nodeType: 'note' });
  bId = await node(notesId, 'b', { nodeType: 'note' });
});

async function gql(query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${holderKey}`, 'x-hadron-session': sessionId },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

const BATCH = `mutation($input: UpdateNodesInput!) { updateNodes(input: $input) { dryRun results { ref status reason revision } } }`;
const SINGLE = `mutation($input: UpdateNodeInput!) { updateNode(input: $input) { id } }`;
const batch = (nodes: string[], extra: Record<string, unknown> = {}) =>
  gql(BATCH, { input: { nodes, patch: { nodeType: 'doc' }, reason: 'retype', ...extra } });
const single = (authoredWith: Record<string, unknown>) =>
  gql(SINGLE, { input: { ref: aId, content: 'changed', reason: 'edit', authoredWith } });
const claim = (task: string) => ({ task, revision: 1 });
const codeOf = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;
const warningCodes = (r: any): string[] => (r.extensions?.warnings ?? []).map((w: { code: string }) => w.code);
const statuses = (r: any): string[] => r.data.updateNodes.results.map((x: { status: string }) => x.status);
const typeOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).nodeType;

describe('#7267 item 1: a dry run with no claim under warn', () => {
  it('reports what the real call would, writes nothing and files no warning', async () => {
    enforce('warn');
    const r = await batch([aId, bId], { dryRun: true });
    expect(r.errors).toBeUndefined();
    expect(statuses(r)).toEqual(['WOULD_UPDATE', 'WOULD_UPDATE']);
    expect(warningCodes(r)).toEqual([]);
    expect(await typeOf(aId)).toBe('note');
    expect(await typeOf(bId)).toBe('note');
    expect(await db.nodeRevision.count({ where: { nodeId: { in: [aId, bId] } } })).toBe(0);
    // The control: the same batch for real warns once, so the empty list above is the dry run's own.
    const real = await batch([aId, bId]);
    expect(statuses(real)).toEqual(['UPDATED', 'UPDATED']);
    expect(warningCodes(real)).toEqual([MISSING]);
  });
});

describe('#7267 item 2: the task list changes after the door judged the claim', () => {
  it('the node written before the change is UPDATED, the next is SKIPPED with TASK_USED_NOT_IN_LIST, and the call succeeds', async () => {
    // The change lands inside the first node's own write (a trigger, so it is deterministic): the listed task is deleted
    // once `a` is updated, which is after the door's check and before `b`'s own transaction judges the claim again.
    await db.$executeRawUnsafe(`
      CREATE FUNCTION tu7267_drop_task() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN UPDATE nodes SET deleted_at = now() WHERE id = '${listedId}'; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER tu7267_drop_task AFTER UPDATE ON nodes FOR EACH ROW WHEN (NEW.id = '${aId}') EXECUTE FUNCTION tu7267_drop_task()`);
    const r = await batch([aId, bId], { authoredWith: claim(listedId) });
    expect(r.errors).toBeUndefined();
    expect(statuses(r)).toEqual(['UPDATED', 'SKIPPED']);
    expect(r.data.updateNodes.results[1].reason).toBe('TASK_USED_NOT_IN_LIST');
    expect(await typeOf(aId)).toBe('doc');
    expect(await typeOf(bId)).toBe('note');
  });
});

describe('#7267 item 4: the claim is judged before any node is resolved', () => {
  it('a bad claim wins over a first reference that refuses on resolution (an ambiguous old address)', async () => {
    const old = `${ORG}:notes:old-address`;
    for (const id of [aId, bId]) await db.urnAlias.create({ data: { urn: old, entityType: 'NODE', entityId: id, reason: 'RENAME' } });
    const control = await batch([old, aId], { authoredWith: claim(listedId) });
    expect(JSON.stringify(control.errors)).toContain('AMBIGUOUS_LEGACY_URN'); // the address does refuse on resolution
    const r = await batch([old, aId], { authoredWith: claim(unlistedId) });
    expect(codeOf(r)).toBe('TASK_USED_NOT_IN_LIST');
    expect(await typeOf(aId)).toBe('note');
  });
});

describe('#7267 item 5: a NUL byte in authoredWith is the caller\'s fault, refused BAD_USER_INPUT before any read', () => {
  it.each([
    ['reason, task none', { task: 'none', reason: `triage${NUL}` }],
    ['reason, a listed task', { task: 'LISTED', revision: 1, reason: `why${NUL}` }],
    ['task', { task: `x${NUL}y`, revision: 1 }],
  ])('updateNodes: a NUL in the %s', async (_name, claimIn) => {
    const authoredWith = claimIn.task === 'LISTED' ? { ...claimIn, task: listedId } : claimIn;
    for (const dryRun of [false, true]) {
      const r = await batch([aId], { authoredWith, dryRun });
      expect(codeOf(r)).toBe('BAD_USER_INPUT');
    }
    expect(await typeOf(aId)).toBe('note');
  });

  it.each([
    ['reason, task none', { task: 'none', reason: `triage${NUL}` }],
    ['task', { task: `x${NUL}y`, revision: 1 }],
  ])('updateNode: a NUL in the %s', async (_name, authoredWith) => {
    const r = await single(authoredWith);
    expect(codeOf(r)).toBe('BAD_USER_INPUT');
    expect((await db.node.findUniqueOrThrow({ where: { id: aId } })).content).toBe('body');
  });

  it('the refusal comes before the batch reads anything: a missing node does not change the answer', async () => {
    const r = await batch([generateId(), aId], { authoredWith: { task: 'none', reason: `a${NUL}` } });
    expect(codeOf(r)).toBe('BAD_USER_INPUT');
  });
});
