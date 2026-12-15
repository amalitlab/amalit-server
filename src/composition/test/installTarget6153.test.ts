/**
 * #6153 — what the node doors answer when a write names an App's install memory (`install: { appRef, agentRef }`)
 * instead of a memory, at the four doors that take it: GraphQL `createNode(input.install)` and
 * `updateNode(input.install)`, and MCP `hadron_create_node` and `hadron_update_node` (`install: { app, agent }`), which
 * delegate to the two GraphQL operations.
 *
 * The install memory is the App/Agent side's (#2044, cor:agt:040:06): the App's participant and manager gates, the
 * authority anchors, the live installation and its licence, the lazy creation on the first customisation, all in
 * `platform/api/graphql/schema/installMemory.ts`. `core`'s write door called it directly: one of `core`'s upward imports
 * (`resolvers.mutation.node.ts`).
 *
 * The golden file beside this one (`installTarget6153.golden.json`) was recorded in the commit that added this file, on
 * the code as it was. Each case runs at the two doors of its operation (GraphQL, then MCP where the case can be sent
 * there), each on a loc of its own and with its own setup; each answer is what the write left (the node and the memory
 * it is in, and whether that memory was created by the write), or the refusal (GraphQL: its code and message; MCP: the
 * tool's text), with the memory, node and revision counts checked unchanged. Ids in a text are written as the name of
 * what they identify.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentImport, createDbAgentOrgGrant, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

/** The answers as recorded on the code before the `install:` arm moved behind a slot: `installTarget6153.golden.json`. */
const GOLDEN = new URL('./installTarget6153.golden.json', import.meta.url);
const RECORDED = JSON.parse(readFileSync(fileURLToPath(GOLDEN), 'utf8')) as Record<string, unknown>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type Who = 'manager' | 'member' | 'stranger' | 'run' | 'appkey';
/** The Apps of the fixture: `row` installs the Agent by a row and is customised; `fresh` installs it and is not yet;
 * `derived` holds it through an import, licensed, customised; `unlicensed` through an import with no licence; `absent`
 * does not hold it. */
type AppName = 'row' | 'fresh' | 'derived' | 'unlicensed' | 'absent';

interface Case {
  op: 'create' | 'update';
  who?: Who;
  app?: AppName | 'URN' | 'UNKNOWN' | 'MALFORMED';
  agent?: 'AGENT' | 'URN' | 'UNKNOWN' | 'MALFORMED';
  /** More fields of the GraphQL input (`memoryRef`, `ref`, `loc`, …); such a case is not sent to MCP. */
  graphqlOnly?: (loc: string) => Record<string, unknown>;
  /** The node already at the case's loc in the App's install memory, before the write. */
  existing?: boolean;
  /** The loc written, when not the case's own (`<own>` is replaced by it). */
  loc?: string;
}

const CASES: Record<string, Case> = {
  'create: a manager, a customised App': { op: 'create' },
  'create: a manager, the first customisation creates the memory': { op: 'create', app: 'fresh' },
  'create: a manager, the first customisation refused by the writer leaves no memory': { op: 'create', app: 'fresh', loc: 'Bad Loc!' },
  'create: a manager, an Agent held through a licensed import': { op: 'create', app: 'derived' },
  'create: a manager, the App and the Agent by URN': { op: 'create', app: 'URN', agent: 'URN' },
  'create: a live node at the loc': { op: 'create', existing: true },
  'create: an App member who does not manage it': { op: 'create', who: 'member' },
  'create: a caller who is not in the App': { op: 'create', who: 'stranger' },
  'create: an Agent the App does not hold': { op: 'create', app: 'absent' },
  'create: an Agent held through an import with no licence': { op: 'create', app: 'unlicensed' },
  'create: an App that does not exist': { op: 'create', app: 'UNKNOWN' },
  'create: an App named by a malformed ref': { op: 'create', app: 'MALFORMED' },
  'create: an Agent that does not exist': { op: 'create', agent: 'UNKNOWN' },
  'create: an Agent named by a malformed ref': { op: 'create', agent: 'MALFORMED' },
  'create: a caller who is not in the App, naming an unknown Agent': { op: 'create', who: 'stranger', agent: 'UNKNOWN' },
  'create: a run': { op: 'create', who: 'run' },
  'create: an App key': { op: 'create', who: 'appkey' },
  'create: install and memoryRef both': { op: 'create', graphqlOnly: () => ({ memoryRef: mems.plain.id }) },
  'update: a manager, a customised App': { op: 'update', existing: true },
  'update: a manager, an Agent held through a licensed import': { op: 'update', app: 'derived', existing: true },
  'update: a manager, an App not yet customised': { op: 'update', app: 'fresh' },
  'update: no node at the loc': { op: 'update' },
  'update: an App member who does not manage it': { op: 'update', who: 'member', existing: true },
  'update: a caller who is not in the App': { op: 'update', who: 'stranger', existing: true },
  'update: an Agent the App does not hold': { op: 'update', app: 'absent' },
  'update: an Agent held through an import with no licence': { op: 'update', app: 'unlicensed' },
  'update: an App that does not exist': { op: 'update', app: 'UNKNOWN' },
  'update: an Agent that does not exist': { op: 'update', agent: 'UNKNOWN', existing: true },
  'update: a run': { op: 'update', who: 'run', existing: true },
  'update: install and memoryRef both': { op: 'update', existing: true, graphqlOnly: () => ({ memoryRef: mems.plain.id }) },
  'update: install and ref both': { op: 'update', existing: true, graphqlOnly: (loc) => ({ ref: `hrn:node:${mems.row.urn}:${loc}` }) },
};

let orgs: Record<'holder' | 'owner' | 'importer' | 'bare', { id: string; urn: string }>;
const users = {} as Record<'manager' | 'member' | 'stranger', { id: string }>;
const apps = {} as Record<AppName, { id: string; urn: string }>;
/** The install memories made by the fixture (`row`, `derived`), and a plain knowledge memory of the holder. */
const mems = {} as Record<'row' | 'derived' | 'plain', { id: string; urn: string }>;
let agent: { id: string; urn: string };
let parent: { id: string };
const UNKNOWN = generateId();

const ctxOf = (who: Who, app: AppName): Context => {
  if (who === 'run') return { db, userId: users.manager.id, roles: ['READER'], clientId: `run:${generateId()}`, appId: apps[app].id } as unknown as Context;
  if (who === 'appkey') return { db, roles: [], appId: apps[app].id, appKeyId: generateId() } as unknown as Context;
  return { db, userId: users[who].id, roles: ['READER'], clientId: `user:${users[who].id}` } as unknown as Context;
};

/** The App and Agent a case names, as refs. */
function targetOf(c: Case): { appRef: string; agentRef: string } {
  const app = c.app ?? 'row';
  const appRef = app === 'URN' ? `hrn:app:${apps.row.urn}` : app === 'UNKNOWN' ? UNKNOWN : app === 'MALFORMED' ? 'no such app!' : apps[app].id;
  const a = c.agent ?? 'AGENT';
  const agentRef = a === 'URN' ? `hrn:agent:${agent.urn}` : a === 'UNKNOWN' ? UNKNOWN : a === 'MALFORMED' ? 'no such agent!' : agent.id;
  return { appRef, agentRef };
}
/** The fixture App a case's install memory belongs to (for its existing node and what it reads back). */
const appOf = (c: Case): AppName => (c.app === 'URN' || c.app === 'UNKNOWN' || c.app === 'MALFORMED' || c.app === undefined ? 'row' : c.app);

/** Ids written as the name of what they identify, so a text recorded once compares on every run. */
function named(text: string): string {
  const names = new Map<string, string>([
    [agent.id, '<agent>'], [parent.id, '<parent agent>'], [UNKNOWN, '<unknown>'],
    ...(Object.entries(apps).map(([k, a]) => [a.id, `<app ${k}>`]) as Array<[string, string]>),
    ...(Object.entries(mems).map(([k, m]) => [m.id, `<memory ${k}>`]) as Array<[string, string]>),
    ...(Object.entries(orgs).map(([k, o]) => [o.id, `<org ${k}>`]) as Array<[string, string]>),
    ...(Object.entries(users).map(([k, u]) => [u.id, `<${k}>`]) as Array<[string, string]>),
  ]);
  // A later pass's locs carry its number (`askAll`); written as the first pass's, so every pass compares to the table.
  return text.replace(/\b[0-9a-f]{32}\b/g, (id) => names.get(id) ?? '<id>').replace(/\b(c\d+[gm])r\d+\b/g, '$1');
}

const totals = async () => ({ memories: await db.memory.count(), nodes: await db.node.count(), revisions: await db.nodeRevision.count() });

const installMemoryOf = (app: AppName) =>
  db.memory.findFirst({ where: { appId: apps[app].id, installOfAgentId: agent.id, deletedAt: null }, select: { id: true } });

/** What the write left at `loc` in the App's install memory: the node and its memory; or nothing. */
async function written(app: AppName, loc: string, before: { memories: number }): Promise<unknown> {
  const memory = await db.memory.findFirst({
    where: { appId: apps[app].id, installOfAgentId: agent.id, deletedAt: null },
    select: { id: true, urn: true, name: true, class: true, visibility: true, isInstallMemory: true, organizationId: true, ownerUserId: true, userId: true, createdBy: true },
  });
  if (!memory) return null;
  const node = await db.node.findFirst({ where: { memoryId: memory.id, loc, deletedAt: null }, select: { name: true, content: true, createdBy: true, updatedBy: true } });
  const created = (await db.memory.count()) - before.memories;
  return {
    memoryCreated: created,
    memory: created ? { ...memory, id: undefined, organizationId: named(memory.organizationId ?? 'null'), createdBy: named(memory.createdBy ?? 'null') } : named(memory.id),
    node: node && { ...node, name: named(node.name), createdBy: named(node.createdBy ?? 'null'), updatedBy: named(node.updatedBy ?? 'null') },
  };
}

function refusalOf(e: unknown): { code: string; message: string } {
  if (e instanceof GraphQLError) return { code: String(e.extensions?.code ?? 'NO_CODE'), message: named(e.message) };
  const code = (e as { extensions?: { code?: string }; code?: string }).extensions?.code ?? (e as { code?: string }).code;
  return { code: code ? String(code) : `THROWN ${(e as Error).name}`, message: named((e as Error).message) };
}

/** Put the case's node at `loc` in its App's install memory, if the case wants one; answers the undo. */
async function setup(c: Case, loc: string): Promise<() => Promise<void>> {
  const app = appOf(c);
  const made: string[] = [];
  if (c.existing) {
    const memory = await installMemoryOf(app);
    if (memory) made.push((await db.node.create({ data: { memoryId: memory.id, loc, name: 'before', content: 'before' } })).id);
  }
  return async () => {
    // A write into the `fresh` App created its install memory: take it away, so the next write finds the App uncustomised.
    if (app === 'fresh') {
      const memory = await installMemoryOf('fresh');
      if (memory) {
        await db.nodeRevision.deleteMany({ where: { memoryId: memory.id } });
        await db.node.deleteMany({ where: { memoryId: memory.id } });
        await db.memory.delete({ where: { id: memory.id } });
      }
    }
  };
}

/** Runs the GraphQL door; answers what it wrote, or its refusal with the counts checked unchanged. */
async function graphql(c: Case, own: string): Promise<unknown> {
  const loc = c.loc ?? own;
  const install = targetOf(c);
  const input = c.op === 'create'
    ? { install, loc, name: loc, content: 'body', ...(c.graphqlOnly?.(loc) ?? {}) }
    : { install, loc, content: 'after', ...(c.graphqlOnly?.(loc) ?? {}) };
  const undo = await setup(c, loc);
  const before = await totals();
  try {
    const out = await M[c.op === 'create' ? 'createNode' : 'updateNode']!({}, { input }, ctxOf(c.who ?? 'manager', appOf(c)));
    const row = await written(appOf(c), loc, before);
    expect(out.loc).toBe(loc);
    return { wrote: row };
  } catch (e) {
    expect(await totals()).toEqual(before);
    return { refused: refusalOf(e) };
  } finally {
    await undo();
  }
}

/** Runs the MCP door; the tool answers in text either way: it wrote when the counts moved, or the node's content changed. */
async function mcp(c: Case, own: string): Promise<unknown> {
  if (c.graphqlOnly || c.who === 'run' || c.who === 'appkey') return 'not sent';
  const loc = c.loc ?? own;
  const { appRef, agentRef } = targetOf(c);
  const params = c.op === 'create'
    ? { urn: loc, name: loc, content: 'body', install: { app: appRef, agent: agentRef } }
    : { urn: loc, content: 'after', install: { app: appRef, agent: agentRef } };
  const undo = await setup(c, loc);
  const u = users[(c.who ?? 'manager') as 'manager' | 'member' | 'stranger'];
  const before = await totals();
  try {
    const text = await createTestableMcpServer({ userId: u.id, roles: ['READER'], clientId: `user:${u.id}` }).callToolText(`hadron_${c.op}_node`, params);
    const after = await totals();
    const row = await written(appOf(c), loc, before) as { node?: { content?: string } } | null;
    const moved = after.memories !== before.memories || after.nodes !== before.nodes || after.revisions !== before.revisions;
    if (moved || row?.node?.content === 'after') return { wrote: row, text: named(text) };
    return { refused: named(text) };
  } finally {
    await undo();
  }
}

beforeAll(async () => {
  await cleanDb(db);
  const org = (name: string) => db.organization.create({ data: { id: generateId(), name, urn: `ita-${name}.example` }, select: { id: true, urn: true } });
  orgs = { holder: await org('holder'), owner: await org('owner'), importer: await org('importer'), bare: await org('bare') };
  users.manager = await db.user.create({ data: { handle: 'ita-manager', roles: ['READER'] } });
  users.member = await db.user.create({ data: { handle: 'ita-member', roles: ['READER'] } });
  users.stranger = await db.user.create({ data: { handle: 'ita-stranger', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgs.holder.id, userId: users.manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { organizationId: orgs.owner.id, name: 'Target', urn: `${orgs.owner.urn}:target` }, select: { id: true, urn: true } });
  parent = await db.agent.create({ data: { organizationId: orgs.importer.id, name: 'Parent', urn: `${orgs.importer.urn}:parent` }, select: { id: true } });
  await createDbAgentOrgGrant(db, orgs.importer.id, agent.id);
  await createDbAgentImport(db, parent.id, agent.id);
  for (const name of ['row', 'fresh', 'derived', 'unlicensed', 'absent'] as const) {
    apps[name] = await db.app.create({ data: { organizationId: orgs.holder.id, name: `ita ${name}`, urn: `${orgs.holder.urn}:ita-${name}` }, select: { id: true, urn: true } });
    await createDbAppMember(db, apps[name].id, users.member.id, 'member');
    await createDbAppMember(db, apps[name].id, users.manager.id, 'member');
  }
  // `row` and `fresh` hold the Agent by a row; `derived` and `unlicensed` through the parent Agent's import.
  await db.appAgent.createMany({ data: [
    { appId: apps.row.id, agentId: agent.id }, { appId: apps.fresh.id, agentId: agent.id },
    { appId: apps.derived.id, agentId: parent.id }, { appId: apps.unlicensed.id, agentId: parent.id },
  ] });
  // The holder's licence; `unlicensed` lives in an organization that has none.
  await createDbAgentOrgGrant(db, orgs.holder.id, agent.id);
  await db.orgMember.create({ data: { organizationId: orgs.bare.id, userId: users.manager.id, role: 'ADMIN' } });
  await db.app.update({ where: { id: apps.unlicensed.id }, data: { organizationId: orgs.bare.id } });
  for (const name of ['row', 'derived'] as const) {
    mems[name] = await db.memory.create({
      data: { id: generateId(), organizationId: orgs.holder.id, appId: apps[name].id, installOfAgentId: agent.id, isInstallMemory: true, class: 'system', name: `install ${name}`, urn: `${orgs.holder.urn}:install-${name}` },
      select: { id: true, urn: true },
    });
  }
  mems.plain = await db.memory.create({ data: { id: generateId(), class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgs.holder.id, name: 'plain', urn: `${orgs.holder.urn}:plain` }, select: { id: true, urn: true } });
}, 120_000);
afterAll(async () => { await cleanDb(db); });

/** How many passes `askAll` has made in this file: each pass after the first writes at locs of its own. */
let passes = 0;

/** What both doors answer for every case (or for the cases named). Each case gets its own locs, in each pass. */
async function askAll(names: string[] = Object.keys(CASES)): Promise<Record<string, { graphql: unknown; mcp: unknown }>> {
  const seen: Record<string, { graphql: unknown; mcp: unknown }> = {};
  for (const name of names) {
    const c = CASES[name]!;
    const n = Object.keys(CASES).indexOf(name);
    const pass = passes === 0 ? '' : `r${passes}`;
    seen[name] = { graphql: await graphql(c, `c${n}g${pass}`), mcp: await mcp(c, `c${n}m${pass}`) };
  }
  passes += 1;
  return seen;
}

describe('#6153 a write that names an App\'s install memory: what each door answers', () => {
  // About fifty writes through the four doors, each under the App's authority locks: far more than vitest's 5 s on a slow runner.
  it('createNode, updateNode, hadron_create_node and hadron_update_node answer every case as recorded', async () => {
    const seen = await askAll();
    if (process.env.HADRON_6153_RECORD === '1' && !process.env.CI) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(fileURLToPath(GOLDEN), `${JSON.stringify(seen, null, 2)}\n`);
    }
    expect(seen).toEqual(RECORDED);
  }, 300_000);

  it('the table holds the cases that tell the arm apart: a write, a first customisation, and the App side\'s refusals', () => {
    const r = RECORDED as Record<string, { graphql: any; mcp: any }>;
    for (const door of ['graphql', 'mcp'] as const) {
      expect(r['create: a manager, a customised App']![door].wrote.memoryCreated).toBe(0);
      expect(r['create: a manager, the first customisation creates the memory']![door].wrote.memoryCreated).toBe(1);
      expect(r['update: a manager, a customised App']![door].wrote.node.content).toBe('after');
    }
    expect(r['create: an Agent the App does not hold']!.graphql.refused.code).toBe('AGENT_NOT_INSTALLED');
    expect(r['create: an Agent held through an import with no licence']!.graphql.refused.code).toBe('AGENT_ORG_GRANT_REQUIRED');
    expect(r['update: a manager, an App not yet customised']!.graphql.refused.code).toBe('INSTALL_MEMORY_NOT_FOUND');
    expect(r['create: install and memoryRef both']!.graphql.refused.code).toBe('BAD_USER_INPUT');
  });
});
