/**
 * #6153 — what the task door's create answers when it is asked, in the same call, to list the new task in an Agent's
 * task list (`index`: the Agent and the trigger) and to switch on its skill export (`skill`: a name and a description),
 * at both doors that take them: GraphQL `createTaskNode(input, index, skill)` and MCP `amalit_create_task` (`agent`,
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
 *
 * Since the door asks `core`'s slot `taskCreateExtras` (`core/needs.ts`) for both extras, and `platform` fills it, the
 * tests below the table hold what the slot's contract states: who fills it, that the door asks it only when an extra is
 * sent and only on the task door, that what it answers is what is written, what a fault does, and what a server
 * composed without the Agent side answers: a create that sends either extra is refused `TASK_EXTRA_UNAVAILABLE` and
 * writes nothing (Holger, 2026-12-14, turn 205: "A"), at the places where the extras were judged before.
 */
import { readRenamedEnv } from '../../shared/lib/renamedEnv.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { NeedsNotComposedError, NeedsSlotTakenError, uncomposeNeedsForTests, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, type TaskCreateExtras } from '../../modules/core/needs.js';
import { TASK_EXTRA_UNAVAILABLE, withTaskSkillExport } from '../../modules/core/lib/taskCreateExtras.js';
import { agentTaskCreateExtras } from '../../modules/platform/lib/taskCreateExtras.js';
import { provideCoreNeeds } from '../hooks.js';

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
  // A later pass's locs carry its number (`askAll`); written as the first pass's, so every pass compares to the table.
  return text.replace(/\b[0-9a-f]{32}\b/g, (id) => names.get(id) ?? '<id>').replace(/\b(tasks:c\d+[gm])r\d+\b/g, '$1');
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
  const text = await createTestableMcpServer({ workerCredential: null, userId: u.id, roles: [], clientId: `user:${u.id}` }).callToolText('amalit_create_task', params);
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

/** How many passes `askAll` has made in this file: each pass after the first writes at locs of its own. */
let passes = 0;
/** The locs of the last case `askAll` ran, GraphQL's then MCP's. */
let lastLocs: string[] = [];

/** What both doors answer for every case (or for the cases named). Each case gets its own locs, in each pass. */
async function askAll(names: string[] = Object.keys(CASES)): Promise<Record<string, { graphql: unknown; mcp: unknown }>> {
  const seen: Record<string, { graphql: unknown; mcp: unknown }> = {};
  for (const name of names) {
    const c = CASES[name]!;
    const n = Object.keys(CASES).indexOf(name);
    const pass = passes === 0 ? '' : `r${passes}`;
    const locs = [`tasks:c${n}g${pass}`, `tasks:c${n}m${pass}`];
    lastLocs = locs;
    await c.setup?.(locs);
    try {
      seen[name] = { graphql: await graphql(c, locs[0]!), mcp: await mcp(c, locs[1]!) };
    } finally {
      await c.undo?.();
    }
  }
  passes += 1;
  return seen;
}

describe('#6153 the task create\'s two Agent extras: what each door answers', () => {
  // About sixty creates through the two doors: far more than vitest's 5 s on a slow runner.
  it('createTaskNode and amalit_create_task answer every case as recorded', async () => {
    const seen = await askAll();
    if (readRenamedEnv('6153_RECORD') === '1' && !process.env.CI) {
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

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/**
 * Put a record (or nothing) in the slot for one test, with every other slot filled as the composition fills it. The
 * register lets the provider that holds a slot provide again, so the stand-in goes in under the composition's name.
 */
function fillWith(extras: TaskCreateExtras | null): void {
  restore?.(); // a second stand-in in one test replaces the first; the fillers of the setup come back after the test
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('taskCreateExtras', 'platform', () => extras);
}

/** A stand-in that records every ask and answers the platform's record's answer, or what `answer` says. */
function recording(answer: Partial<TaskCreateExtras> = {}): { asked: Array<[string, unknown[]]>; extras: TaskCreateExtras } {
  const asked: Array<[string, unknown[]]> = [];
  return {
    asked,
    extras: {
      indexEdge: async (...args) => { asked.push(['indexEdge', args.slice(1)]); return (answer.indexEdge ?? agentTaskCreateExtras.indexEdge)(...args); },
      withSkillExport: async (...args) => { asked.push(['withSkillExport', args]); return (answer.withSkillExport ?? agentTaskCreateExtras.withSkillExport)(...args); },
    },
  };
}

describe('#6153 who answers the task create\'s two Agent extras', () => {
  it('the composition names `platform` and its record, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers().taskCreateExtras).toEqual(['platform']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().taskCreateExtras).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().taskCreateExtras).toEqual(['platform']);
    expect(coreNeeds.use('taskCreateExtras')()).toBe(agentTaskCreateExtras);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('taskCreateExtras', 'another', () => null)).toThrow(NeedsSlotTakenError);
  });
});

describe('#6153 the door asks the slot, only for what is sent, and writes what it answers', () => {
  it('asks nothing for a create that sends neither extra, or sends both as null', async () => {
    const r = recording();
    fillWith(r.extras);
    const got = await askAll(['neither extra', 'both sent as null']);
    expect(got).toEqual({ 'neither extra': RECORDED['neither extra'], 'both sent as null': RECORDED['both sent as null'] });
    expect(r.asked).toEqual([]);
  }, 60_000);

  it('asks `indexEdge` once per create with the memory and the index as sent, and `withSkillExport` once with the bag, the skill and the node', async () => {
    const r = recording();
    fillWith(r.extras);
    expect(await askAll(['skill: and index, both valid'])).toEqual({ 'skill: and index, both valid': RECORDED['skill: and index, both valid'] });
    const skill = { name: 'deploy', description: 'Use when deploying the service.' };
    const sent = { agent: agent.id, trigger: 'when asked to deploy' };
    expect(r.asked).toEqual([
      ['withSkillExport', [undefined, skill, { loc: lastLocs[0], content: 'steps' }]],
      ['indexEdge', [mems.sys.id, sent]],
      ['withSkillExport', [undefined, skill, { loc: lastLocs[1], content: 'steps' }]],
      ['indexEdge', [mems.sys.id, sent]],
    ]);
  }, 60_000);

  it('the review and spec doors never ask, whatever a direct call sends', async () => {
    const r = recording();
    fillWith(r.extras);
    for (const door of ['createReviewNode', 'createSpecNode']) {
      await M[door]!({}, { input: { memoryRef: mems.sys.id, loc: `x:${door}`, name: door, content: 'c' }, index: { agent: agent.id, trigger: 't' }, skill: DEPLOY }, as('admin')).catch(() => undefined);
    }
    expect(r.asked).toEqual([]);
  }, 60_000);

  it('the edge and the bag the slot answers are what is written', async () => {
    fillWith(recording({
      indexEdge: async () => ({ targetId: noteId, name: 'listed elsewhere' }),
      withSkillExport: async (properties) => ({ ...(properties as object), answered: true }),
    }).extras);
    const out = await graphql({ index: index(), skill: DEPLOY, extra: () => ({ properties: { keep: 'me' } }) }, 'tasks:answered');
    expect(out).toEqual({ wrote: { role: 'task', isRunnable: true, properties: JSON.stringify({ keep: 'me', answered: true }), edges: [{ to: 'note', name: 'listed elsewhere' }] } });
  }, 60_000);

  it('a fault the filler throws reaches the caller, and nothing is written', async () => {
    const fault = new TypeError('a fault, not an answer');
    for (const member of ['indexEdge', 'withSkillExport'] as const) {
      fillWith(recording({ [member]: async () => { throw fault; } }).extras);
      const before = await totals();
      await expect(M.createTaskNode!({}, { input: { memoryRef: mems.sys.id, loc: `tasks:fault-${member}`, name: 'f', content: 's' }, index: { agent: agent.id, trigger: 't' }, skill: DEPLOY }, as('admin'))).rejects.toBe(fault);
      expect(await totals()).toEqual(before);
    }
  }, 60_000);
});

describe('#6153 with nothing filling the slot', () => {
  it('the server still starts, and the slot answers its stated default: none', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).not.toContain('core.taskCreateExtras');
    expect(coreNeeds.use('taskCreateExtras')()).toBeNull();
  });

  it('a process that did not load the composition is refused at the ask', async () => {
    restore = uncomposeNeedsForTests();
    await expect(withTaskSkillExport({}, DEPLOY, { loc: 'tasks:x', content: '' })).rejects.toThrow(NeedsNotComposedError);
    await expect(withTaskSkillExport({}, DEPLOY, { loc: 'tasks:x', content: '' })).rejects.toThrow(/core\.taskCreateExtras/);
  });
});

/** The cases whose recorded answer stands on a server without the Agent side, at both doors or at MCP only: the create
 * sends no extra, or a refusal comes before the place the extra is asked (the memory's gates and the existing node
 * inside the writer, for `index`; the MCP door's own argument and memory checks, before it calls the resolver). */
const STANDS_BOTH = ['neither extra', 'both sent as null', 'index: an existing node at the loc', 'index: a caller who cannot read the memory', 'index: a caller who reads but cannot write the memory'];
const STANDS_MCP = ['index: a blank trigger', 'skill: a caller who cannot read the memory, valid', 'skill: a caller who cannot read the memory, refused by the lint'];

const UNAVAILABLE = {
  index: 'Listing a task in an Agent\'s task list is not available on this server: it has no Agents. Create the task without it.',
  skill: 'Switching on a task\'s skill export is not available on this server: it has no Agents. Create the task without it.',
};

describe('#6153 a server composed without the Agent side', () => {
  it('refuses every create that sends an extra, TASK_EXTRA_UNAVAILABLE, writes nothing, and answers the rest as recorded', async () => {
    fillWith(null);
    const got = await askAll();
    for (const [name, recorded] of Object.entries(RECORDED) as Array<[string, { graphql: unknown; mcp: unknown }]>) {
      const c = CASES[name]!;
      // The skill is asked before the write, so a create that sends it is refused for it; an index alone, inside the writer.
      const field = c.skill ? 'skill' : 'index';
      const graphqlStands = STANDS_BOTH.includes(name);
      const mcpStands = graphqlStands || STANDS_MCP.includes(name);
      expect({ [name]: got[name]!.graphql }).toEqual({ [name]: graphqlStands ? recorded.graphql : { refused: { code: TASK_EXTRA_UNAVAILABLE, message: UNAVAILABLE[field] } } });
      expect({ [name]: got[name]!.mcp }).toEqual({ [name]: mcpStands ? recorded.mcp : { refused: `[task_extra_unavailable] ${UNAVAILABLE[field]}` } });
    }
  }, 300_000);

  it('the refusal names the extra it is about, so a client can drop that one and send the create again', async () => {
    fillWith(null);
    for (const [args, field] of [[{ index: { agent: agent.id, trigger: 't' } }, 'index'], [{ skill: DEPLOY }, 'skill']] as const) {
      const e = await M.createTaskNode!({}, { input: { memoryRef: mems.sys.id, loc: `tasks:named-${field}`, name: 'n', content: 's' }, ...args }, as('admin')).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(GraphQLError);
      expect((e as GraphQLError).extensions).toEqual({ code: TASK_EXTRA_UNAVAILABLE, field });
    }
  }, 60_000);
});
