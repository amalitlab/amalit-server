/**
 * hadron-internal#129 (cor:acl:010:01 `system` row, cor:dmo:050:17; QAON = no, QMX): the App lens shows an installed
 * Agent's definition only to the App's participants and to whoever manages the Agent.
 *
 * The lens (`appMemoryScope`, `appNodes`, `appNodesPage`) still admits an organization READER who is not in the App, who
 * keeps the knowledge memories they read in their own right. The definitions are not theirs: the system memory, its
 * nodes, its place in each total, and a base memory that is in scope only through it. A platform administrator with no
 * role that makes them a participant gets none either (the platform role opens no Agent's instructions, QMX).
 *
 * One case per row of the gate's caller table, on all three entry points, and the same answer as the shared gate
 * (`getAccessibleMemoryIds`) for the READER.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const Q = resolvers.Query as any;

let n: number;
let appId: string;
const user: Record<string, string> = {};
const roles: Record<string, string[]> = {};
const mem: Record<string, string> = {};

const ctx = (who: string): Context => ({ workerCredential: null, db, userId: user[who], roles: (roles[who] ?? ['READER']) as Context['roles'] });

/** The definitions in this App: two installed Agents' system memories and the base the second one inherits. */
const DEFINITIONS = ['sysAlpha', 'sysBeta', 'sysBase'] as const;

async function systemMemory(orgId: string, orgUrn: string, key: string) {
  const sys = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: `${key} system`, urn: `${orgUrn}:${key.toLowerCase()}-system` } });
  await db.node.create({ data: { memoryId: sys.id, loc: `notes:${key.toLowerCase()}`, name: key, content: key } });
  mem[`sys${key}`] = sys.id;
  return sys.id;
}

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Lens', urn: `lens129-${n}.example` }, select: { id: true, urn: true } });
  const people: Array<[string, string[], 'READER' | 'CONTRIBUTOR' | 'ADMIN' | null, boolean]> = [
    // name, platform roles, organization role, App member
    ['reader', ['READER'], 'READER', false],
    ['readerMember', ['READER'], 'READER', true],
    ['contributor', ['READER'], 'CONTRIBUTOR', false],
    ['orgAdmin', ['READER'], 'ADMIN', false],
    ['platformAdmin', ['ADMIN'], null, false],
    ['platformAdminReader', ['ADMIN'], 'READER', false],
  ];
  appId = (await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } })).id;
  for (const [who, platformRoles, orgRole, appMember] of people) {
    user[who] = (await db.user.create({ data: { handle: `lens129-${who.toLowerCase()}-${n}`, roles: platformRoles as never } })).id;
    roles[who] = platformRoles;
    if (orgRole) await db.orgMember.create({ data: { organizationId: org.id, userId: user[who]!, role: orgRole } });
    if (appMember) await db.appMember.create({ data: { appId, userId: user[who]!, role: 'member' } });
  }

  // Alpha installed first; Beta (extends Base, which is not installed) second.
  const agent = async (key: string, extendsAgentId: string | null = null) => (await db.agent.create({
    data: {
      organizationId: org.id, name: key, urn: `${org.urn}:${key.toLowerCase()}`, visibility: 'ORGANIZATION',
      systemMemoryId: await systemMemory(org.id, org.urn, key), extendsAgentId,
    },
  })).id;
  const base = await agent('Base');
  const alpha = await agent('Alpha');
  const beta = await agent('Beta', base);
  const t0 = Date.now();
  for (const [i, agentId] of [alpha, beta].entries()) {
    await db.appAgent.create({ data: { appId, agentId, createdAt: new Date(t0 + i * 1000) } });
  }

  // A knowledge memory Alpha links, which an organization READER reads in their own right.
  mem.KnowA = (await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'KnowA', urn: `${org.urn}:knowa` } })).id;
  await db.node.create({ data: { memoryId: mem.KnowA, loc: 'notes:knowa', name: 'KnowA', content: 'KnowA' } });
  await db.agentMemoryItem.create({ data: { agentId: alpha, memoryId: mem.KnowA, role: 'read' } });
});

const keyOf = (id: string) => Object.entries(mem).find(([, v]) => v === id)?.[0] ?? id;
const definitionsIn = (memoryIds: Iterable<string>) =>
  [...new Set([...memoryIds].map(keyOf))].filter((k) => (DEFINITIONS as readonly string[]).includes(k)).sort();

async function lens(who: string) {
  const scope = await Q.appMemoryScope({}, { appRef: appId, limit: 100, offset: 0 }, ctx(who));
  const nodes = await Q.appNodes({}, { appRef: appId, limit: 100 }, ctx(who));
  const page = await Q.appNodesPage({}, { appRef: appId, limit: 100, offset: 0 }, ctx(who));
  return {
    scope: scope.items.map((r: { memoryId: string }) => r.memoryId) as string[],
    scopeTotal: scope.total as number,
    nodes: nodes.map((x: { memoryId: string }) => x.memoryId) as string[],
    page: page.items.map((x: { memoryId: string }) => x.memoryId) as string[],
    pageTotal: page.total as number,
  };
}

const ALL = [...DEFINITIONS].sort();

describe('hadron-internal#129: the App lens shows definitions to participants and managers only', () => {
  it.each([
    ['reader', 'an organization READER not in the App', []],
    ['readerMember', 'an organization READER who is an App member', ALL],
    ['contributor', 'an organization CONTRIBUTOR', ALL],
    ['orgAdmin', 'an ADMIN of the Agent\'s organization', ALL],
    ['platformAdmin', 'a platform administrator with no other role', []],
    ['platformAdminReader', 'a platform administrator who is only an organization READER', []],
  ] as const)('%s (%s): appMemoryScope, appNodes and appNodesPage agree on the definitions', async (who, _label, expected) => {
    const got = await lens(who);
    expect(definitionsIn(got.scope)).toEqual(expected);
    expect(definitionsIn(got.nodes)).toEqual(expected);
    expect(definitionsIn(got.page)).toEqual(expected);
    // Its place in each total: the totals count exactly the rows listed.
    expect(got.scopeTotal).toBe(got.scope.length);
    expect(got.pageTotal).toBe(got.page.length);
  });

  it('admission stays: the READER still opens the lens and keeps the knowledge memory they read themselves', async () => {
    const got = await lens('reader');
    expect(got.scope.map(keyOf)).toEqual(['KnowA']);
    expect(new Set(got.nodes.map(keyOf))).toEqual(new Set(['KnowA']));
    expect(got.pageTotal).toBe(1);
  });

  it('the lens and the shared gate give the READER the same answer about the definitions', async () => {
    const shared = await getAccessibleMemoryIds(ctx('reader'));
    expect(definitionsIn(shared)).toEqual([]);
    expect(definitionsIn((await lens('reader')).scope)).toEqual(definitionsIn(shared));
  });

  it('a participant sees every installed Agent\'s definition, each from its own Agent, and the base through the one that extends it', async () => {
    const rows = (await Q.appMemoryScope({}, { appRef: appId, limit: 100, offset: 0 }, ctx('contributor'))).items as Array<{ memoryId: string; sources: Array<{ kind: string }> }>;
    const kinds = (key: string) => rows.find((r) => r.memoryId === mem[key])?.sources.map((s) => s.kind);
    expect(kinds('sysAlpha')).toEqual(['AGENT_SYSTEM']);
    expect(kinds('sysBeta')).toEqual(['AGENT_SYSTEM']);
    expect(kinds('sysBase')).toEqual(['INHERITED_BASE']);
  });
});
