/**
 * hadron-server#6360 — a node write names the role task it followed (`authoredWith`), and the record keeps it as
 * `updatedUsing`.
 *
 * Over real HTTP against the assembled server, because the refusal codes, `extensions.warnings` and the worker a
 * request acts as all exist only on the wire.
 *
 * Fixture: `holder` (org ADMIN) holds a worker of Agent `eng`, whose system memory lists two runnable tasks. `notes`
 * is the memory the writes land in. `reader` reads `notes` and not the Agent's system memory.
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
import { createTestableMcpServer } from '../mcp/server.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MISSING = 'node.write.task-used-missing';
const ORG = 'tu6360.example';

let http: Server;
let base: string;
let holderKey: string;
let holderId: string;
let readerKey: string;
let sessionId: string;
let notesId: string;
let sysId: string;
/** A runnable task in the Agent's system memory: in its effective list. */
let listedId: string;
/** A runnable node in `notes`: readable to both users, in no Agent's list. */
let unlistedId: string;
/** A node in `notes` that is not runnable. */
let plainId: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

const savedEnforcement = process.env.TASK_USED_ENFORCEMENT;
afterEach(() => {
  if (savedEnforcement === undefined) delete process.env.TASK_USED_ENFORCEMENT;
  else process.env.TASK_USED_ENFORCEMENT = savedEnforcement;
});
const enforce = (mode: 'accept' | 'warn' | 'refuse') => { process.env.TASK_USED_ENFORCEMENT = mode; };

async function userKey(handle: string, orgId: string, role: 'ADMIN' | 'READER') {
  const user = await db.user.create({ data: { handle, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role } });
  const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4) } });
  return { user, raw };
}

beforeEach(async () => {
  delete process.env.TASK_USED_ENFORCEMENT;
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Task used', urn: ORG } });
  const holder = await userKey('tu6360-holder', org.id, 'ADMIN');
  holderKey = holder.raw;
  holderId = holder.user.id;
  readerKey = (await userKey('tu6360-reader', org.id, 'READER')).raw;
  sysId = (await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'eng system', urn: `${ORG}:eng-system` } })).id;
  notesId = (await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'notes', urn: `${ORG}:notes` } })).id;
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'eng', urn: `${ORG}:eng`, visibility: 'ORGANIZATION', systemMemoryId: sysId } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${ORG}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: holder.user.id },
  });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: app.id, userId: holder.user.id, workerId: worker.id, agentId: agent.id } })).id;
  const node = async (memoryId: string, loc: string, isRunnable: boolean) =>
    (await db.node.create({ data: { memoryId, loc, name: loc, content: 'steps', isRunnable } })).id;
  listedId = await node(sysId, 'tasks:build', true);
  unlistedId = await node(notesId, 'other-task', true);
  plainId = await node(notesId, 'plain', false);
});

type Who = 'worker' | 'person' | 'reader';
async function gql(who: Who, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${who === 'reader' ? readerKey : holderKey}`,
      ...(who === 'worker' ? { 'x-hadron-session': sessionId } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

const USED = 'updatedUsing { taskRef taskRevision reason }';
const CREATE = `mutation($input: CreateNodeInput!) { createNode(input: $input) { id content ${USED} } }`;
const UPDATE = `mutation($input: UpdateNodeInput!) { updateNode(input: $input) { id content ${USED} } }`;
const READ = `query($ref: ID!) { node(ref: $ref) { id ${USED} } }`;

const claim = (task: string, extra: Record<string, unknown> = {}) => ({ task, revision: 1, ...extra });
const none = (reason: string) => ({ task: 'none', reason });
const create = (who: Who, loc: string, authoredWith?: unknown) =>
  gql(who, CREATE, { input: { memoryRef: notesId, loc, name: loc, content: 'body', ...(authoredWith ? { authoredWith } : {}) } });
const update = (who: Who, loc: string, extra: Record<string, unknown>) => gql(who, UPDATE, { input: { memoryRef: notesId, loc, ...extra } });
const stored = (loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: notesId } } });
const codeOf = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;
const warningCodes = (r: any): string[] => (r.extensions?.warnings ?? []).map((w: { code: string }) => w.code);
const listedUrn = () => `hrn:node:${ORG}:eng-system:tasks:build`;

describe('#6360 a claim is checked even where no rule governs', () => {
  it.each<[string, () => unknown, string]>([
    ['a task outside the worker\'s list', () => claim(unlistedId), 'TASK_USED_NOT_IN_LIST'],
    ['a node that is not runnable', () => claim(plainId), 'TASK_USED_NOT_IN_LIST'],
    ['a ref that names nothing', () => claim(generateId()), 'TASK_USED_NOT_IN_LIST'],
    ['none with no reason', () => ({ task: 'none' }), 'TASK_USED_NONE_NEEDS_REASON'],
    ['none with a blank reason', () => none('   '), 'TASK_USED_NONE_NEEDS_REASON'],
    ['a reason over 500 characters', () => none('x'.repeat(501)), 'BAD_USER_INPUT'],
    ['a task with no revision', () => ({ task: listedId }), 'BAD_USER_INPUT'],
  ])('a worker session naming %s is refused and writes nothing', async (_case, authoredWith, code) => {
    const r = await create('worker', 'a', authoredWith());
    expect(codeOf(r)).toBe(code);
    expect(warningCodes(r)).toEqual([]);
    expect(await stored('a')).toBeNull();
  });

  it('the refusal message names no node, memory or Agent, and never echoes the reason', async () => {
    for (const authoredWith of [claim(unlistedId), none(`secret-${'x'.repeat(501)}`)]) {
      const r = await create('worker', 'a', authoredWith);
      expect(['TASK_USED_NOT_IN_LIST', 'BAD_USER_INPUT']).toContain(codeOf(r));
      const message = r.errors[0].message as string;
      for (const leak of [unlistedId, 'other-task', 'notes', 'eng', ORG, 'secret-']) expect(message).not.toContain(leak);
    }
  });
});

describe('#6360 who may name what', () => {
  it('a person may name any runnable task they can read, listed or not', async () => {
    const r = await create('person', 'a', claim(unlistedId));
    expect(r.errors).toBeUndefined();
    expect(await stored('a')).toMatchObject({ updatedUsing: unlistedId, updatedUsingRevision: 1, updatedUsingReason: null });
  });

  it('a person may send none with a reason', async () => {
    expect((await create('person', 'a', none('a typo'))).errors).toBeUndefined();
    expect(await stored('a')).toMatchObject({ updatedUsing: null, updatedUsingReason: 'a typo' });
  });

  // A worker's list holds only runnable tasks, so the runnable rule is visible only for a writer with no list.
  it('a person naming a readable node that is not runnable is refused', async () => {
    const r = await create('person', 'a', claim(plainId));
    expect(codeOf(r)).toBe('TASK_USED_NOT_IN_LIST');
    expect(await stored('a')).toBeNull();
  });

  it('a person naming a task they cannot read is refused', async () => {
    const elsewhere = await db.organization.create({ data: { name: 'Elsewhere', urn: 'elsewhere-tu6360.example' } });
    const memory = await db.memory.create({ data: { class: 'knowledge', organizationId: elsewhere.id, name: 'theirs', urn: `${elsewhere.urn}:theirs` } });
    const hidden = await db.node.create({ data: { memoryId: memory.id, loc: 'task', name: 'task', content: 'steps', isRunnable: true } });
    const r = await create('person', 'a', claim(hidden.id));
    expect(codeOf(r)).toBe('TASK_USED_NOT_IN_LIST');
    expect(await stored('a')).toBeNull();
  });

  it.each(['warn', 'refuse', 'accept'] as const)('a person naming nothing is accepted with no warning under %s', async (mode) => {
    enforce(mode);
    const r = await create('person', 'a');
    expect(r.errors).toBeUndefined();
    expect(warningCodes(r)).toEqual([]);
  });
});

describe('#6652 the claimed task is re-checked inside the write transaction', () => {
  // A gate that reads everything, so only the task lookup can refuse.
  const ctx = { readsAuthorTask: async () => true } as never;

  it('a task deleted between the resolve and the re-check is refused', async () => {
    const { withTaskUsed, assertTaskUsed } = await import('../../modules/core/lib/taskUsed.js');
    await expect(withTaskUsed(ctx, claim(listedId), null, () => db.$transaction(async (tx) => {
      let reads = 0;
      const racing = {
        node: {
          findFirst: async (args: Parameters<typeof tx.node.findFirst>[0]) => {
            const found = await tx.node.findFirst(args);
            if (reads++ === 0) await tx.node.update({ where: { id: listedId }, data: { deletedAt: new Date() } });
            return found;
          },
        },
      };
      try {
        await assertTaskUsed(racing as unknown as typeof tx);
      } finally {
        expect(reads).toBe(2); // the resolve, then the re-check that refuses
      }
    }))).rejects.toMatchObject({ extensions: { code: 'TASK_USED_NOT_IN_LIST' } });
  });

  it('a task in a deleted memory is refused', async () => {
    const { withTaskUsed, assertTaskUsed } = await import('../../modules/core/lib/taskUsed.js');
    await db.memory.update({ where: { id: sysId }, data: { deletedAt: new Date() } });
    await expect(withTaskUsed(ctx, claim(listedId), null, () => db.$transaction((tx) => assertTaskUsed(tx))))
      .rejects.toMatchObject({ extensions: { code: 'TASK_USED_NOT_IN_LIST' } });
  });
});

describe('#6360 the record', () => {
  it('stores task, revision and reason, and shows the task only to a reader of its memory', async () => {
    const r = await create('worker', 'a', claim(listedUrn(), { reason: 'followed it' }));
    expect(r.errors).toBeUndefined();
    expect(r.data.createNode.updatedUsing).toEqual({ taskRef: listedUrn(), taskRevision: 1, reason: 'followed it' });
    expect(await stored('a')).toMatchObject({ updatedUsing: listedId, updatedUsingRevision: 1, updatedUsingReason: 'followed it' });
    const other = await gql('reader', READ, { ref: r.data.createNode.id });
    expect(other.data.node.updatedUsing).toEqual({ taskRef: null, taskRevision: null, reason: 'followed it' });
  });

  it('records the claim of the edit on its revision row, and a later write without one clears the live claim', async () => {
    const { data } = await create('worker', 'a', claim(listedId));
    await update('worker', 'a', { content: 'second', authoredWith: none('small fix') });
    const revisions = await db.nodeRevision.findMany({ where: { nodeId: data.createNode.id }, orderBy: { revNo: 'asc' } });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ content: 'body', updatedUsing: null, updatedUsingReason: 'small fix' });
    await update('person', 'a', { content: 'third' });
    expect(await stored('a')).toMatchObject({ updatedUsing: null, updatedUsingRevision: null, updatedUsingReason: null });
  });

  it('a save that changes only the claim makes no revision and moves neither the stamp nor the clock', async () => {
    // A governed role, so the create mints a real stamp.
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: notesId } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: listedId, authorTaskRequired: true } });
    expect((await gql('worker', CREATE, { input: { memoryRef: notesId, loc: 'a', name: 'a', role: 'guide', content: 'body', authoredWith: claim(listedId) } })).errors).toBeUndefined();
    const before = (await stored('a'))!;
    const r = await update('worker', 'a', { content: 'body', authoredWith: none('re-read it') });
    expect(r.errors).toBeUndefined();
    const after = (await stored('a'))!;
    expect(after).toMatchObject({ updatedUsing: null, updatedUsingReason: 're-read it', authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1 });
    expect(after.authoredAt).toEqual(before.authoredAt);
    expect(after.revSeq).toBe(before.revSeq);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await db.nodeRevision.count({ where: { nodeId: before.id } })).toBe(0);
  });

  it('a save that changes nothing and names nothing leaves the claim as it was', async () => {
    await create('worker', 'a', claim(listedId));
    enforce('accept');
    await update('worker', 'a', { content: 'body' });
    expect(await stored('a')).toMatchObject({ updatedUsing: listedId });
  });
});

describe('#6360 a governed node', () => {
  const govern = async () => {
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: notesId } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: listedId, authorTaskRequired: true } });
  };
  const guide = (who: Who, authoredWith?: unknown) =>
    gql(who, CREATE, { input: { memoryRef: notesId, loc: 'g', name: 'g', role: 'guide', content: 'body', ...(authoredWith ? { authoredWith } : {}) } });

  it.each<[string, () => unknown, string]>([
    ['no claim', () => undefined, 'AUTHORING_ATTESTATION_MISSING'],
    ['none', () => none('no task fits'), 'AUTHORING_ATTESTATION_MISSING'],
    ['the wrong task', () => claim(unlistedId), 'AUTHORING_ATTESTATION_WRONG_TASK'],
    ['a stale revision', () => ({ task: listedId, revision: 2 }), 'AUTHORING_ATTESTATION_STALE'],
  ])('answers %s as before', async (_case, authoredWith, code) => {
    await govern();
    enforce('refuse');
    expect(codeOf(await guide('worker', authoredWith()))).toBe(code);
    expect(await stored('g')).toBeNull();
  });

  it('#6652: a save that changes nothing records a claim the role rule would refuse, and leaves the stamp', async () => {
    await govern();
    expect((await guide('worker', claim(listedId))).errors).toBeUndefined();
    const before = await stored('g');
    // A stale revision: the authoring check would answer AUTHORING_ATTESTATION_STALE to a write that changed content.
    const r = await update('worker', 'g', { content: 'body', authoredWith: { task: listedId, revision: 2 } });
    expect(r.errors).toBeUndefined();
    expect(await stored('g')).toMatchObject({
      updatedUsing: listedId, updatedUsingRevision: 2, revSeq: before!.revSeq, authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1,
      authoredAt: before!.authoredAt, updatedAt: before!.updatedAt,
    });
  });

  it('mints the stamp for a passing claim and records it too', async () => {
    await govern();
    expect((await guide('worker', claim(listedId))).errors).toBeUndefined();
    expect(await stored('g')).toMatchObject({ authorshipKind: 'TASK', authoredByTask: listedId, updatedUsing: listedId });
  });
});

describe('#6360 TASK_USED_ENFORCEMENT for a worker session naming nothing', () => {
  it.each([undefined, 'warn', 'nonsense'])('warns by default and for %s: the same data, one warning per operation', async (mode) => {
    if (mode !== undefined) process.env.TASK_USED_ENFORCEMENT = mode;
    const r = await create('worker', 'a');
    expect(r.errors).toBeUndefined();
    expect(r.data.createNode).toMatchObject({ content: 'body', updatedUsing: null });
    expect(r.extensions.warnings).toEqual([{
      path: 'createNode',
      code: MISSING,
      text: 'This write names no role task. Pass the task you followed, or none with a reason; find one with `amalit agent tasks list <agent> --phrase "<what you see>"`',
      register: { state: 'unmapped' },
    }]);
  });

  it('a refused write carries no warning', async () => {
    await create('person', 'a');
    const r = await create('worker', 'a');
    expect(codeOf(r)).toBe('NodeLocConflictError');
    expect(warningCodes(r)).toEqual([]);
  });

  it('refuses under refuse, and says nothing under accept', async () => {
    enforce('refuse');
    expect(codeOf(await create('worker', 'a'))).toBe('TASK_USED_REQUIRED');
    expect(await stored('a')).toBeNull();
    enforce('accept');
    const r = await create('worker', 'a');
    expect(r.errors).toBeUndefined();
    expect(warningCodes(r)).toEqual([]);
  });
});

/** A draft spec corpus holding one spec, and the spec's row. */
async function draftSpec(content = 'cat') {
  const made = await gql('person', 'mutation($org: ID!) { createMemory(orgRef: $org, name: "specs-draft", draftCorpus: true) { id } }', { org: ORG });
  const memoryId: string = made.data.createMemory.id;
  const spec = await gql('person', 'mutation($input: CreateNodeInput!) { createSpecNode(input: $input) { id } }', { input: {
    memoryRef: memoryId, loc: 't:010:01', name: 'spec', role: 'spec', content: `# Title\n\n${content}`, abstract: 'About it.', tags: ['spec'],
  } });
  expect(spec.errors).toBeUndefined();
  return { memoryId, specId: spec.data.createSpecNode.id as string };
}
const byId = (id: string) => db.node.findUniqueOrThrow({ where: { id } });

interface Door { name: string; setup: () => Promise<{ call: (authoredWith: unknown) => Promise<any>; target: () => Promise<{ updatedUsing: string | null } | null> }> }

const nodeMutation = (name: string, inputType: string, input: (authoredWith: unknown) => Record<string, unknown>) =>
  (authoredWith: unknown) => gql('worker', `mutation($input: ${inputType}!) { ${name}(input: $input) { id } }`, {
    input: { ...input(authoredWith), ...(authoredWith ? { authoredWith } : {}) },
  });

const typedDoors: Door[] = [['Review', { role: 'review' }], ['Task', {}]].flatMap(([kind, extra]) => [
  { name: `create${kind as string}Node`, setup: async () => ({
    call: nodeMutation(`create${kind as string}Node`, 'CreateNodeInput', () => ({ memoryRef: notesId, loc: 'typed', name: 't', content: 'body', ...(extra as object) })),
    target: () => stored('typed'),
  }) },
  { name: `update${kind as string}Node`, setup: async () => {
    const made = await nodeMutation(`create${kind as string}Node`, 'CreateNodeInput', () => ({ memoryRef: notesId, loc: 'typed', name: 't', content: 'body', ...(extra as object) }))(claim(listedId));
    expect(made.errors).toBeUndefined();
    await db.node.updateMany({ where: { memoryId: notesId, loc: 'typed' }, data: { updatedUsing: null } });
    return { call: nodeMutation(`update${kind as string}Node`, 'UpdateNodeInput', () => ({ memoryRef: notesId, loc: 'typed', content: 'edited' })), target: () => stored('typed') };
  } },
]);

const seeded = async (loc: string, content = 'cat') =>
  (await db.node.create({ data: { id: generateId(), memoryId: notesId, loc, name: loc, content } })).id;

const DOORS: Door[] = [
  { name: 'createNode', setup: async () => ({
    call: nodeMutation('createNode', 'CreateNodeInput', () => ({ memoryRef: notesId, loc: 'd', name: 'd', content: 'body' })), target: () => stored('d'),
  }) },
  { name: 'updateNode', setup: async () => {
    await seeded('d');
    return { call: nodeMutation('updateNode', 'UpdateNodeInput', () => ({ memoryRef: notesId, loc: 'd', content: 'dog' })), target: () => stored('d') };
  } },
  { name: 'updateNodeData', setup: async () => {
    const id = await seeded('d');
    return { call: (authoredWith) => gql('worker', 'mutation($id: ID!, $a: AuthoredWithInput) { updateNodeData(nodeRef: $id, data: { k: 1 }, authoredWith: $a) { id } }', { id, a: authoredWith ?? null }), target: () => stored('d') };
  } },
  { name: 'updateNodeProperties', setup: async () => {
    const id = await seeded('d');
    return { call: (authoredWith) => gql('worker', 'mutation($id: ID!, $a: AuthoredWithInput) { updateNodeProperties(nodeRef: $id, properties: { k: 1 }, authoredWith: $a) { id } }', { id, a: authoredWith ?? null }), target: () => stored('d') };
  } },
  { name: 'importNode', setup: async () => ({
    call: (authoredWith) => gql('worker', 'mutation($input: ImportNodeInput!) { importNode(input: $input) { __typename } }', {
      input: { memoryRef: notesId, loc: 'd', name: 'd', content: '# Imported', contentType: 'text/markdown', ...(authoredWith ? { authoredWith } : {}) },
    }),
    target: () => stored('d'),
  }) },
  { name: 'mergeNodes', setup: async () => {
    const source = await seeded('source', 'from');
    const target = await seeded('d');
    return { call: nodeMutation('mergeNodes', 'MergeNodesInput', () => ({ source, target })), target: () => stored('d') };
  } },
  { name: 'searchReplaceInNodes', setup: async () => {
    const id = await seeded('d');
    return {
      call: (authoredWith) => gql('worker', 'mutation($input: SearchReplaceInNodesInput!) { searchReplaceInNodes(input: $input) { nodesChanged } }', {
        input: { nodeRefs: [id], fields: ['content'], oldText: 'cat', newText: 'dog', ...(authoredWith ? { authoredWith } : {}) },
      }),
      target: () => stored('d'),
    };
  } },
  { name: 'searchReplaceInSpecNodes', setup: async () => {
    const { memoryId, specId } = await draftSpec();
    const input = { memoryRef: memoryId, nodeRefs: [specId], fields: ['content'], oldText: 'cat', newText: 'dog' };
    const run = (extra: Record<string, unknown>) =>
      gql('worker', 'mutation($input: SpecSearchReplaceInput!) { searchReplaceInSpecNodes(input: $input) { plan } }', { input: { ...input, ...extra } });
    const preview = await run({ dryRun: true });
    expect(preview.errors).toBeUndefined();
    const expectedPlan = preview.data.searchReplaceInSpecNodes.plan;
    return { call: (authoredWith) => run({ expectedPlan, ...(authoredWith ? { authoredWith } : {}) }), target: () => byId(specId) };
  } },
  { name: 'createSpecNode', setup: async () => {
    const { memoryId } = await draftSpec();
    return {
      call: nodeMutation('createSpecNode', 'CreateNodeInput', () => ({
        memoryRef: memoryId, loc: 't:010:02', name: 'spec two', role: 'spec', content: '# Two\n\nBody.', abstract: 'Two.', tags: ['spec'],
      })),
      target: () => db.node.findFirst({ where: { memoryId, loc: 't:010:02' } }),
    };
  } },
  { name: 'updateSpecNode', setup: async () => {
    const { memoryId, specId } = await draftSpec();
    return { call: nodeMutation('updateSpecNode', 'UpdateNodeInput', () => ({ memoryRef: memoryId, loc: 't:010:01', abstract: 'Edited.' })), target: () => byId(specId) };
  } },
  { name: 'retireSpec', setup: async () => {
    const { specId } = await draftSpec();
    const expectedRevision = (await byId(specId)).revSeq;
    return {
      call: (authoredWith) => gql('worker', 'mutation($input: RetireSpecInput!) { retireSpec(input: $input) { node { id } } }', {
        input: { ref: specId, form: 'RESCIND', expectedRevision, reason: 'no longer', summary: 'Old.', ...(authoredWith ? { authoredWith } : {}) },
      }),
      target: () => byId(specId),
    };
  } },
  ...typedDoors,
];

describe('#6360 every GraphQL node write refuses without a claim and records one', () => {
  it.each(DOORS)('$name', async ({ setup }) => {
    const door = await setup();
    const before = await door.target();
    enforce('refuse');
    const refused = await door.call(undefined);
    expect(codeOf(refused)).toBe('TASK_USED_REQUIRED');
    expect(await door.target()).toEqual(before);
    const written = await door.call(claim(listedId));
    expect(written.errors).toBeUndefined();
    expect((await door.target())!.updatedUsing).toBe(listedId);
  });

  it.each(DOORS)('$name warns once a committed write names nothing', async ({ name, setup }) => {
    const door = await setup();
    const r = await door.call(undefined);
    expect(r.errors).toBeUndefined();
    expect(r.extensions?.warnings).toEqual([expect.objectContaining({ path: name, code: MISSING })]);
  });

  // #7403: the warning is answered for the response key the write was sent under, `mcp` included. Green before the change too:
  // the filed key `mcp` was read as "a tool call" and answered with no key, which names `mcp` again. This holds it so.
  it.each([['createNode', 'createNode'], ['probe', 'probe: createNode'], ['mcp', 'mcp: createNode']])(
    'a committed write that names nothing warns under the response key %s', async (key, field) => {
      const r = await gql('worker', CREATE.replace('createNode(', `${field}(`), {
        input: { memoryRef: notesId, loc: `key-${key}`, name: key, content: 'body' },
      });
      expect(r.errors).toBeUndefined();
      expect(r.extensions?.warnings).toEqual([expect.objectContaining({ path: key, code: MISSING })]);
    },
  );

  it('an identical save that names nothing warns nothing: no write committed (George F2)', async () => {
    await seeded('d', 'cat');
    enforce('warn');
    const r = await update('worker', 'd', { content: 'cat' });
    expect(r.errors).toBeUndefined();
    expect(warningCodes(r)).toEqual([]);
  });

  it('a retry in a new transaction is judged afresh (blind P2, George F1)', async () => {
    const { withTaskUsed, assertTaskUsed, recordTaskUsed } = await import('../../modules/core/lib/taskUsed.js');
    let readable = true;
    const ctx = { readsAuthorTask: async () => readable } as never;
    await withTaskUsed(ctx, claim(listedId), null, async () => {
      const aborted = new Error('aborted');
      // #6652 — the first attempt passes, stores the claim, and its transaction is really rolled back.
      await expect(db.$transaction(async (tx) => {
        await assertTaskUsed(tx);
        await recordTaskUsed(tx, plainId);
        expect((await tx.node.findUniqueOrThrow({ where: { id: plainId } })).updatedUsing).toBe(listedId);
        throw aborted;
      })).rejects.toBe(aborted);
      expect((await db.node.findUniqueOrThrow({ where: { id: plainId } })).updatedUsing).toBeNull();
      // The read is refused before the retry.
      readable = false;
      await db.$transaction(async (tx) => {
        await expect(assertTaskUsed(tx)).rejects.toMatchObject({ extensions: { code: 'TASK_USED_NOT_IN_LIST' } });
      });
    });
  });
});

describe('#6360 MCP node writes', () => {
  const mcp = () => createTestableMcpServer({ workerCredential: null, userId: holderId, roles: ['READER'], clientId: `user:${holderId}` });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp().callTool(name, { ...args, session: sessionId }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: r.isError === true, text: r.content.map((c) => c.text).join('\n') };
  };
  const urn = (loc: string) => `hrn:node:${ORG}:notes:${loc}`;

  interface Tool { name: string; setup: () => Promise<{ args: Record<string, unknown>; target: () => Promise<{ updatedUsing: string | null } | null> }> }
  const made = async (name: string, args: Record<string, unknown>) => {
    const r = await tool(name, { ...args, authoredWith: claim(listedId) });
    expect(r).toMatchObject({ isError: false });
    await db.node.updateMany({ where: { memoryId: notesId }, data: { updatedUsing: null } });
  };

  const TOOLS: Tool[] = [
    { name: 'amalit_create_node', setup: async () => ({ args: { urn: urn('d'), name: 'd', content: 'body' }, target: () => stored('d') }) },
    { name: 'amalit_update_node', setup: async () => { await seeded('d'); return { args: { urn: urn('d'), content: 'dog' }, target: () => stored('d') }; } },
    { name: 'amalit_create_parent_node', setup: async () => ({ args: { urn: urn('section'), name: 'Section' }, target: () => stored('section') }) },
    { name: 'amalit_update_node_data', setup: async () => { await seeded('d'); return { args: { nodeUrn: urn('d'), data: { k: 1 } }, target: () => stored('d') }; } },
    { name: 'amalit_replace_text', setup: async () => { await seeded('d'); return { args: { nodeUrns: [urn('d')], fields: ['content'], oldText: 'cat', newText: 'dog' }, target: () => stored('d') }; } },
    { name: 'amalit_create_task', setup: async () => ({ args: { urn: urn('typed'), name: 't', content: 'body' }, target: () => stored('typed') }) },
    { name: 'amalit_update_task', setup: async () => {
      await made('amalit_create_task', { urn: urn('typed'), name: 't', content: 'body' });
      return { args: { urn: urn('typed'), content: 'edited' }, target: () => stored('typed') };
    } },
    { name: 'amalit_create_review', setup: async () => ({ args: { urn: urn('typed'), name: 'r', content: 'body' }, target: () => stored('typed') }) },
    { name: 'amalit_update_review', setup: async () => {
      await made('amalit_create_review', { urn: urn('typed'), name: 'r', content: 'body' });
      return { args: { urn: urn('typed'), content: 'edited' }, target: () => stored('typed') };
    } },
    { name: 'amalit_retire_spec', setup: async () => {
      const { specId } = await draftSpec();
      const expectedRevision = (await byId(specId)).revSeq;
      return { args: { ref: specId, form: 'rescind', expectedRevision, reason: 'no longer', summary: 'Old.' }, target: () => byId(specId) };
    } },
  ];

  it.each(TOOLS)('$name refuses without a claim and records one', async ({ name, setup }) => {
    const { args, target } = await setup();
    const before = await target();
    enforce('refuse');
    const refused = await tool(name, args);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('[task_used_required]');
    expect(await target()).toEqual(before);
    const written = await tool(name, { ...args, authoredWith: claim(listedId) });
    expect(written).toMatchObject({ isError: false });
    expect(written.text).not.toContain(MISSING);
    expect((await target())!.updatedUsing).toBe(listedId);
  });

  it.each(TOOLS)('$name appends the warning after its own text', async ({ name, setup }) => {
    const { args } = await setup();
    const r = await tool(name, args);
    expect(r).toMatchObject({ isError: false });
    expect(r.text.split(MISSING)).toHaveLength(2);
  });

  it.each<[string, string]>([['outside the list', '[task_used_not_in_list]'], ['none with no reason', '[task_used_none_needs_reason]']])(
    'a claim %s is refused in the fixed words', async (kind, code) => {
      const r = await tool('amalit_create_node', { urn: urn('d'), name: 'd', authoredWith: kind === 'outside the list' ? claim(unlistedId) : { task: 'none' } });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(code);
      expect(r.text).not.toContain(unlistedId);
      expect(await stored('d')).toBeNull();
    });

  it.each(['amalit_update_node', 'amalit_create_parent_node'])('%s records the claim of a save that changes nothing', async (name) => {
    const args = name === 'amalit_update_node' ? { urn: urn('d'), content: 'cat' } : { urn: urn('d'), name: 'd' };
    await made(name === 'amalit_update_node' ? 'amalit_create_node' : name, name === 'amalit_update_node' ? { urn: urn('d'), name: 'd', content: 'cat' } : args);
    const before = (await stored('d'))!;
    expect(await tool(name, { ...args, authoredWith: none('looked again') })).toMatchObject({ isError: false });
    const after = (await stored('d'))!;
    expect(after).toMatchObject({ updatedUsing: null, updatedUsingReason: 'looked again', revSeq: before.revSeq });
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('an identical save that names nothing warns nothing', async () => {
    await seeded('d', 'cat');
    enforce('warn');
    const r = await tool('amalit_update_node', { urn: urn('d'), content: 'cat' });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).not.toContain(MISSING);
  });

  it('a dry run records and warns nothing', async () => {
    await seeded('d');
    const r = await tool('amalit_replace_text', { nodeUrns: [urn('d')], fields: ['content'], oldText: 'cat', newText: 'dog', dryRun: true });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).not.toContain(MISSING);
    expect((await stored('d'))!.updatedUsing).toBeNull();
  });
});

describe('#6652 GraphQL and MCP answer a person\'s claim alike', () => {
  /** Who reads which task, answered by each door for one user key principal. */
  async function answers(userId: string, who: Who, task: string, loc: string): Promise<{ graphql: boolean; mcp: boolean }> {
    const mcp = createTestableMcpServer({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` });
    const g = await gql(who, UPDATE, { input: { memoryRef: notesId, loc, content: 'by graphql', authoredWith: claim(task) } });
    if (g.errors) expect(codeOf(g)).toBe('TASK_USED_NOT_IN_LIST');
    const m = await mcp.callTool('amalit_update_node', {
      urn: `hrn:node:${ORG}:notes:${loc}`, content: 'by mcp', authoredWith: claim(task),
    }) as { isError?: boolean; content: Array<{ text: string }> };
    if (m.isError) expect(m.content.map((c) => c.text).join()).toContain('[task_used_not_in_list]');
    return { graphql: !g.errors, mcp: m.isError !== true };
  }

  it('a task both can read', async () => {
    await seeded('t', 'cat');
    expect(await answers(holderId, 'person', unlistedId, 't')).toEqual({ graphql: true, mcp: true });
  });

  it('a task in a memory the caller cannot read', async () => {
    await seeded('t', 'cat');
    const reader = await db.user.findFirstOrThrow({ where: { handle: 'tu6360-reader' } });
    // ADMIN in this org, so only the other org's memory is out of reach for the caller below.
    expect((await db.orgMember.updateMany({ where: { userId: reader.id }, data: { role: 'ADMIN' } })).count).toBe(1);
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other6652.example' } });
    const memory = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: other.id, name: 'x', urn: 'other6652.example:x' } });
    const hidden = (await db.node.create({ data: { memoryId: memory.id, loc: 'task', name: 'task', content: 's', isRunnable: true } })).id;
    expect(await answers(holderId, 'person', hidden, 't')).toEqual({ graphql: false, mcp: false });
  });

  // `startChat`'s no-App holding, read by the user who created it.
  it('a task in the caller\'s own no-App knowledge holding', async () => {
    await seeded('t', 'cat');
    const agent = await db.agent.findFirstOrThrow({ where: { urn: `${ORG}:eng` } });
    const memory = await db.memory.create({ data: {
      class: 'knowledge', visibility: 'ORGANIZATION', organizationId: agent.organizationId, name: 'holding', urn: `${ORG}:holding`,
      userMemoryOfAgentId: agent.id, createdBy: holderId,
    } });
    const task = (await db.node.create({ data: { memoryId: memory.id, loc: 'task', name: 'task', content: 'steps', isRunnable: true } })).id;
    expect(await answers(holderId, 'person', task, 't')).toEqual({ graphql: true, mcp: true });
  });
});

describe('#6360 the history row of an overwrite carries the claim (Bianca P2-1)', () => {
  const mcp = () => createTestableMcpServer({ workerCredential: null, userId: holderId, roles: ['READER'], clientId: `user:${holderId}` });

  it('the overwrite snapshot of a tombstone (takeOverwriteSnapshot in createNode, and amalit_create_node) carries the claim', async () => {
    const gone = async (loc: string) => {
      const id = await seeded(loc, 'old');
      await db.node.update({ where: { id }, data: { deletedAt: new Date() } });
      return id;
    };
    const idA = await gone('ga');
    const r = await create('worker', 'ga', claim(listedId));
    expect(r.errors).toBeUndefined();
    // #6652 — the row that holds the overwritten content is the snapshot.
    expect(await db.nodeRevision.findMany({ where: { nodeId: idA, content: 'old' } })).toMatchObject([{ updatedUsing: listedId }]);

    const idB = await gone('gb');
    const t = await mcp().callTool('amalit_create_node', { urn: `hrn:node:${ORG}:notes:gb`, name: 'gb', content: 'new', authoredWith: claim(listedId), session: sessionId }) as { isError?: boolean };
    expect(t.isError).not.toBe(true);
    expect(await db.nodeRevision.findMany({ where: { nodeId: idB, content: 'old' } })).toMatchObject([{ updatedUsing: listedId }]);
  });
});

describe('#6360 amalit_move_node is outside the slice (Jamir P2)', () => {
  const move = async (from: string, to: string, extra: Record<string, unknown>) => {
    const mcp = createTestableMcpServer({ workerCredential: null, userId: holderId, roles: ['READER'], clientId: `user:${holderId}` });
    const r = await mcp.callTool('amalit_move_node', {
      urn: `hrn:node:${ORG}:notes:${from}`, targetUrn: `hrn:node:${ORG}:notes:${to}`, session: sessionId, ...extra,
    }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: r.isError === true, text: r.content.map((c) => c.text).join() };
  };

  it('#6652: under a role rule a rename compares the claim and mints the stamp; an address-only move compares nothing and carries it', async () => {
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: notesId } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: listedId, authorTaskRequired: true } });
    await db.node.create({ data: { id: generateId(), memoryId: notesId, loc: 'old', name: 'old', role: 'guide', content: 'x' } });

    const stale = await move('old', 'renamed', { renameToLeaf: true, authoredWith: { task: listedId, revision: 2 } });
    expect(stale).toMatchObject({ isError: true });
    expect(stale.text).toContain('authoring_attestation_stale');

    expect(await move('old', 'renamed', { renameToLeaf: true, authoredWith: { task: listedId, revision: 1 } })).toMatchObject({ isError: false });
    const renamed = await stored('renamed');
    expect(renamed).toMatchObject({ name: 'renamed', authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1, updatedUsing: null });

    expect(await move('renamed', 'again', { authoredWith: { task: unlistedId, revision: 9 } })).toMatchObject({ isError: false });
    expect(await stored('again')).toMatchObject({
      name: 'renamed', authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1, authoredAt: renamed!.authoredAt, updatedUsing: null,
    });
  });

  it('takes the compare-only claim and stores no updatedUsing', async () => {
    await seeded('mv');
    const mcp = createTestableMcpServer({ workerCredential: null, userId: holderId, roles: ['READER'], clientId: `user:${holderId}` });
    const r = await mcp.callTool('amalit_move_node', {
      urn: `hrn:node:${ORG}:notes:mv`, targetUrn: `hrn:node:${ORG}:notes:mv2`, authoredWith: { task: listedId, revision: 1 }, session: sessionId,
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(r.isError, r.content.map((c) => c.text).join()).not.toBe(true);
    expect((await stored('mv2'))!.updatedUsing).toBeNull();
  });

  /**
   * #7023: `loc` is an attributed field, so a move is an authored write; the claim is per write and never carried
   * (`stampTaskUsed`, `shared/integrations/db/client.ts`), so it clears `updatedUsing` on the node AND on the child whose
   * address follows it. The authorship stamp (`authorshipKind`, `authoredBy*`, `authoredAt`) is not an attributed field and
   * stays. The test above starts from no stored claim, so it cannot tell clearing from never storing.
   */
  it('#7023: an address-only move clears a stored updatedUsing on the node and its child and keeps both authorship stamps', async () => {
    const stampedAt = new Date('2026-01-02T03:04:05.000Z');
    const withClaim = (loc: string) => db.node.create({ data: {
      id: generateId(), memoryId: notesId, loc, name: loc, content: 'cat',
      updatedUsing: listedId, updatedUsingRevision: 1, updatedUsingReason: 'followed it',
      authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1, authoredAt: stampedAt,
    } });
    await withClaim('top');
    await withClaim('top:kid');
    const before = [await stored('top'), await stored('top:kid')];
    expect(before.map((n) => n!.updatedUsing)).toEqual([listedId, listedId]);

    const r = await move('top', 'moved', { authoredWith: { task: listedId, revision: 1 } });
    expect(r.isError, r.text).toBe(false);

    for (const [loc, old] of [['moved', before[0]], ['moved:kid', before[1]]] as const) {
      const after = await stored(loc);
      expect(after, loc).toMatchObject({
        id: old!.id, updatedUsing: null, updatedUsingRevision: null, updatedUsingReason: null,
        authorshipKind: 'TASK', authoredByTask: listedId, authoredByRevision: 1,
      });
      expect(after!.authoredAt, loc).toEqual(stampedAt);
    }
    expect(await stored('top')).toBeNull();
    expect(await stored('top:kid')).toBeNull();
  });
});
