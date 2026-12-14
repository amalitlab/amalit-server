/**
 * #6153 — what the task door's create answers when it is asked, in the same call, to list the new task in an Agent's
 * task list (`index`: the Agent and the trigger) and to switch on its skill export (`skill`: a name and a description),
 * at both doors that take them: GraphQL `createTaskNode(input, index, skill)` and MCP `hadron_create_task` (`agent`,
 * `trigger`, `skill`).
 *
 * The two extras are the Agent side's (#4864): the edge to the Agent's tasks index (cor:dmo:050:15), and the enabled
 * `exports.claudeSkill` block the skill lint judges. `core`'s write door called `platform/lib/taskIndexEdge.ts` for both
 * directly: one of `core`'s upward imports (`resolvers.mutation.node.ts`).
 *
 * The golden file beside this one (`taskCreateExtras6153.golden.json`) was recorded in the commit that added this file,
 * on the code as it was. Each case runs at both doors on a fresh loc; each answer is what the create wrote (the node's
 * role, runnable flag and properties, and its edges by target), or the refusal (GraphQL: its code and message; MCP: the
 * tool's text), with the row counts checked unchanged. Ids in a text are written as the name of what they identify.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

/** The answers as recorded on the code before the extras moved behind a slot: `taskCreateExtras6153.golden.json`. */
const GOLDEN = new URL('./taskCreateExtras6153.golden.json', import.meta.url);
const RECORDED = JSON.parse(readFileSync(fileURLToPath(GOLDEN), 'utf8')) as Record<string, unknown>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type Who = 'admin' | 'contrib' | 'stranger';
type Mem = 'sys' | 'other';
interface Case {
  who?: Who;
  mem?: Mem;
  /** `undefined`: the argument is not sent; `null`: sent as null. */
  index?: { agent: string; trigger: string } | null;
  skill?: { name: string; description: string } | null;
  /** More fields of the node input (`properties`, `edges`). */
  extra?: () => Record<string, unknown>;
  /** Run before the case (at both doors' locs), and undone after it. */
  setup?: (locs: string[]) => Promise<void>;
  undo?: () => Promise<void>;
}

let org: { id: string; urn: string };
const users = {} as Record<Who, { id: string }>;
const mems = {} as Record<Mem, { id: string; urn: string }>;
let agent: { id: string; urn: string };
let indexId: string;
let noteId: string;
let hiddenAgentId: string;

const DEPLOY = { name: 'deploy', description: 'Use when deploying the service.' };
/** The Agent is named by a placeholder the doors resolve per run (`refOf`): the cases are written before the fixture exists. */
const index = (trigger = 'when asked to deploy') => ({ agent: 'AGENT', trigger });

const CASES: Record<string, Case> = {
  'neither extra': {},
  'both sent as null': { index: null, skill: null },
  'index: a valid one': { index: index() },
  'index: the Agent by URN, the trigger trimmed': { index: { agent: 'URN', trigger: '  when deploying  ' } },
  'index: a trigger of 200 characters': { index: index('x'.repeat(200)) },
  'index: a blank trigger': { index: index('   ') },
  'index: a trigger of 201 characters': { index: index('x'.repeat(201)) },
  'index: a trigger with a line break': { index: index('when\ndeploying') },
  'index: an Agent that does not exist': { index: { agent: 'UNKNOWN', trigger: 'x' } },
  'index: an Agent named by a malformed ref': { index: { agent: 'no-such-agent', trigger: 'x' } },
  'index: an Agent the caller cannot read': { index: { agent: 'HIDDEN', trigger: 'x' } },
  'index: an Agent with no tasks index': {
    index: index(),
    setup: async () => { await db.agent.update({ where: { id: agent.id }, data: { tasksIndexRef: null } }); },
    undo: async () => { await db.agent.update({ where: { id: agent.id }, data: { tasksIndexRef: indexId } }); },
  },
  'index: the task in another memory than the Agent\'s system memory': { index: index(), mem: 'other' },
  'index: with the caller\'s own edges': { index: index(), extra: () => ({ edges: [{ targetRef: noteId, name: 'see also' }] }) },
  'index: an existing node at the loc': {
    index: index(),
    setup: async (locs) => { await db.node.createMany({ data: locs.map((loc) => ({ id: generateId(), memoryId: mems.sys.id, loc, name: 'old', content: '' })) }); },
  },
  'index: a caller who cannot read the memory': { index: index(), who: 'stranger' },
  'index: a caller who reads but cannot write the memory': { index: index(), who: 'contrib', mem: 'other' },
  'skill: a valid one': { skill: DEPLOY },
  'skill: and index, both valid': { index: index(), skill: DEPLOY },
  'skill: merged over the caller\'s own exports': {
    skill: DEPLOY,
    extra: () => ({ properties: { keep: 'me', exports: { codexSkill: { name: 'c', description: 'Use when c.', enable: true } } } }),
  },
  'skill: the caller already sent a claudeSkill block': {
    skill: DEPLOY,
    extra: () => ({ properties: { exports: { claudeSkill: { name: 'old', description: 'Use when old.', enable: false, extra: 1 } } } }),
  },
  'skill: properties that are text': { skill: DEPLOY, extra: () => ({ properties: 'nope' }) },
  'skill: properties that are an array': { skill: DEPLOY, extra: () => ({ properties: [1] }) },
  'skill: exports that are text': { skill: DEPLOY, extra: () => ({ properties: { exports: 'text' } }) },
  'skill: a description the lint refuses': { skill: { name: 'deploy', description: '<b>bad</b> markup' } },
  'skill: a blank name': { skill: { name: '', description: 'Use when deploying.' } },
  'skill: a blank description': { skill: { name: 'deploy', description: '' } },
  'skill: a caller who cannot read the memory, valid': { skill: DEPLOY, who: 'stranger' },
  'skill: a caller who cannot read the memory, refused by the lint': { skill: { name: 'deploy', description: '<b>bad</b>' }, who: 'stranger' },
  'skill: a caller who reads but cannot write the memory': { skill: DEPLOY, who: 'contrib', mem: 'other' },
  'skill: in another memory than the Agent\'s system memory': { skill: DEPLOY, mem: 'other' },
};

const as = (who: Who): Context => ({ db, userId: users[who].id, roles: [], clientId: `user:${users[who].id}` }) as unknown as Context;

/** The ref a case names, by its placeholder. */
function refOf(ref: string): string {
  return ref === 'AGENT' ? agent.id : ref === 'URN' ? `hrn:agent:${agent.urn}` : ref === 'UNKNOWN' ? UNKNOWN_AGENT : ref === 'HIDDEN' ? hiddenAgentId : ref;
}
const UNKNOWN_AGENT = generateId();

/** Ids written as the name of what they identify, so a text recorded once compares on every run. */
function named(text: string): string {
  const names = new Map<string, string>([
    [agent.id, '<agent>'], [hiddenAgentId, '<hidden agent>'], [UNKNOWN_AGENT, '<unknown agent>'], [indexId, '<tasks index>'], [noteId, '<note>'],
    [mems.sys.id, '<system memory>'], [mems.other.id, '<other memory>'], [org.id, '<org>'],
    ...(Object.entries(users).map(([who, u]) => [u.id, `<${who}>`]) as Array<[string, string]>),
  ]);
  return text.replace(/\b[0-9a-f]{32}\b/g, (id) => names.get(id) ?? '<id>');
}

const totals = async () => ({ nodes: await db.node.count(), edges: await db.edge.count() });

/** What the create left at `loc`: the node's role, runnable flag and properties, and its edges by target; or nothing. */
async function written(memoryId: string, loc: string): Promise<unknown> {
  const row = await db.node.findFirst({ where: { memoryId, loc, deletedAt: null }, select: { id: true, role: true, isRunnable: true, properties: true } });
  if (!row) return null;
  const edges = await db.edge.findMany({ where: { sourceId: row.id, deletedAt: null }, select: { targetId: true, name: true }, orderBy: { name: 'asc' } });
  return {
    role: row.role,
    isRunnable: row.isRunnable,
    properties: JSON.stringify(row.properties),
    edges: edges.map((e) => ({ to: e.targetId === indexId ? 'tasks index' : e.targetId === noteId ? 'note' : named(e.targetId), name: e.name })),
  };
}

function refusalOf(e: unknown): { code: string; message: string } {
  if (e instanceof GraphQLError) return { code: String(e.extensions?.code ?? 'NO_CODE'), message: named(e.message) };
  return { code: `THROWN ${(e as Error).name}`, message: named((e as Error).message) };
}

/** Runs one door; answers what it wrote, or its refusal with the counts checked unchanged. */
async function graphql(c: Case, loc: string): Promise<unknown> {
  const mem = mems[c.mem ?? 'sys'];
  const args: Record<string, unknown> = { input: { memoryRef: mem.id, loc, name: loc, content: 'steps', isRunnable: true, ...(c.extra?.() ?? {}) } };
  if (c.index !== undefined) args.index = c.index && { ...c.index, agent: refOf(c.index.agent) };
  if (c.skill !== undefined) args.skill = c.skill;
  const before = await totals();
  try {
    const out = await M.createTaskNode!({}, args, as(c.who ?? 'admin'));
    const row = await written(mem.id, loc);
    expect((row as { role?: string } | null)?.role).toBe('task');
    expect(out.id).toBe((await db.node.findFirstOrThrow({ where: { memoryId: mem.id, loc, deletedAt: null } })).id);
    return { wrote: row };
  } catch (e) {
    expect(await totals()).toEqual(before);
    return { refused: refusalOf(e) };
  }
}

async function mcp(c: Case, loc: string): Promise<unknown> {
  const mem = mems[c.mem ?? 'sys'];
  const params: Record<string, unknown> = { urn: `hrn:node:${mem.urn}:${loc}`, name: loc, content: 'steps', ...(c.extra?.() ?? {}) };
  if (c.index) Object.assign(params, { agent: refOf(c.index.agent), trigger: c.index.trigger });
  if (c.skill !== undefined) params.skill = c.skill;
  const u = users[c.who ?? 'admin'];
  const before = await totals();
  const text = await createTestableMcpServer({ userId: u.id, roles: [], clientId: `user:${u.id}` }).callToolText('hadron_create_task', params);
  // The tool answers in text either way: it wrote when the counts moved (a node already at the loc is not its write).
  const after = await totals();
  if (after.nodes !== before.nodes || after.edges !== before.edges) return { wrote: await written(mem.id, loc) };
  return { refused: named(text) };
}

beforeAll(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'tce-org', urn: 'tce-org' }, select: { id: true, urn: true } });
  users.admin = await db.user.create({ data: { githubId: 615301, githubUsername: 'tce-admin', handle: 'tce-admin' } });
  users.contrib = await db.user.create({ data: { githubId: 615302, githubUsername: 'tce-contrib', handle: 'tce-contrib' } });
  users.stranger = await db.user.create({ data: { githubId: 615303, githubUsername: 'tce-stranger', handle: 'tce-stranger' } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: users.admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: users.contrib.id, role: 'READER' },
  ] });
  mems.sys = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: org.id, name: 'eng system', urn: `${org.urn}:eng-system` }, select: { id: true, urn: true } });
  mems.other = await db.memory.create({ data: { id: generateId(), class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  agent = await db.agent.create({
    data: { organizationId: org.id, name: 'eng', urn: `${org.urn}:eng`, visibility: 'ORGANIZATION', systemMemoryId: mems.sys.id },
    select: { id: true, urn: true },
  });
  indexId = (await db.node.create({ data: { id: generateId(), memoryId: mems.sys.id, loc: 'tasks', name: 'tasks', content: '' } })).id;
  noteId = (await db.node.create({ data: { id: generateId(), memoryId: mems.sys.id, loc: 'notes:n', name: 'n', content: '' } })).id;
  await db.agent.update({ where: { id: agent.id }, data: { tasksIndexRef: indexId } });
  hiddenAgentId = (await db.agent.create({
    data: { name: 'hidden', urn: 'tce-hidden', visibility: 'PERSONAL', ownerUserId: users.stranger.id, systemMemoryId: mems.sys.id, tasksIndexRef: indexId },
  })).id;
}, 120_000);
afterAll(async () => { await cleanDb(db); });

/** What both doors answer for every case (or for the cases named). Each case gets its own locs. */
async function askAll(names: string[] = Object.keys(CASES)): Promise<Record<string, { graphql: unknown; mcp: unknown }>> {
  const seen: Record<string, { graphql: unknown; mcp: unknown }> = {};
  for (const name of names) {
    const c = CASES[name]!;
    const n = Object.keys(CASES).indexOf(name);
    const locs = [`tasks:c${n}g`, `tasks:c${n}m`];
    await c.setup?.(locs);
    try {
      seen[name] = { graphql: await graphql(c, locs[0]!), mcp: await mcp(c, locs[1]!) };
    } finally {
      await c.undo?.();
    }
  }
  return seen;
}

describe('#6153 the task create\'s two Agent extras: what each door answers', () => {
  // About sixty creates through the two doors: far more than vitest's 5 s on a slow runner.
  it('createTaskNode and hadron_create_task answer every case as recorded', async () => {
    const seen = await askAll();
    if (process.env.HADRON_6153_RECORD === '1' && !process.env.CI) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(fileURLToPath(GOLDEN), `${JSON.stringify(seen, null, 2)}\n`);
    }
    expect(seen).toEqual(RECORDED);
  }, 300_000);

  it('the table holds the cases that tell the extras apart: an edge to the tasks index, an enabled skill block, and the refusals', () => {
    const r = RECORDED as Record<string, { graphql: any; mcp: any }>;
    for (const door of ['graphql', 'mcp'] as const) {
      expect(r['index: a valid one']![door].wrote.edges).toEqual([{ to: 'tasks index', name: 'when asked to deploy' }]);
      expect(JSON.parse(r['skill: a valid one']![door].wrote.properties).exports.claudeSkill).toEqual({ ...DEPLOY, enable: true });
      expect(r['neither extra']![door].wrote.edges).toEqual([]);
      expect(r['index: an Agent with no tasks index']![door].refused).toBeDefined();
    }
    expect(r['index: an Agent with no tasks index']!.graphql.refused.code).toBe('TASKS_INDEX_NOT_SET');
    expect(r['index: the task in another memory than the Agent\'s system memory']!.graphql.refused.code).toBe('TASKS_INDEX_OUT_OF_SCOPE');
    expect(r['skill: a description the lint refuses']!.graphql.refused.code).toBe('BAD_USER_INPUT');
  });
});
