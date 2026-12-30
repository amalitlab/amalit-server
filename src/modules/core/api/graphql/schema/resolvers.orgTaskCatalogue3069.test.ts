import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, getNamedType, isLeafType, isNonNullType, isObjectType, parse, validate, type GraphQLObjectType } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

/**
 * #3069 (R208 A, cor:api:060:04): the org Task Nodes list and the org skill export leave out App-owned memories,
 * install memories included, and keep an Agent's own system memory (#1689).
 *
 * The rule lands in the portal (seam 3): `orgTaskMemoryIds` drops every id whose `appId` is set from
 * `memories(orgId, [system])`. The server doesn't apply the rule to a named memory set, on purpose: a caller who may
 * reference an install memory still gets it. That list is how a manager finds an install record, retained ones included
 * (#2044 pin in installMemory.lifecycle.test.ts, R45), and a named set is legitimate input to findNodes and createScope.
 *
 * Test-only. These pins hold what the portal's composition relies on: the org system list carries `appId`, and the
 * filtered set gives the catalogue the rule asks for. The permissive block says why the filter must exist.
 */
const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const ORG = resolvers.Organization as any;

let orgId: string;
let orgMemoryId: string;
let agentMemoryId: string;
let agentRowId: string;
let installMemoryId: string;
const users: Record<string, string> = {};

// `admin` is an org READER who is also a platform ADMIN, the caller the issue's side observation names.
const context = (who: 'owner' | 'admin'): Context =>
  ({ db, userId: users[who], roles: who === 'admin' ? ['ADMIN'] : ['READER'] }) as Context;

/** The two halves of the portal's org memory set, as `orgTaskMemoryIds` requests them. */
async function portalHalves(who: 'owner' | 'admin') {
  const ctx = context(who);
  const org = await Q.organization({}, { ref: orgId }, ctx);
  const own = ((await ORG.memories(org, {}, ctx)) as { id: string }[]).map(m => m.id);
  const system = (await Q.memories({}, { orgRef: orgId, filter: { memoryClasses: ['system'] }, limit: 50 }, ctx)).items as { id: string; appId: string | null }[];
  return { own, system };
}

/** The set before the fix: every system id joins. */
const unfilteredSet = async (who: 'owner' | 'admin') => {
  const { own, system } = await portalHalves(who);
  return [...own, ...system.map(m => m.id)];
};

/** The set after the fix: an id that carries an App stays out. */
const orgTaskSet = async (who: 'owner' | 'admin') => {
  const { own, system } = await portalHalves(who);
  return [...own, ...system.filter(m => m.appId == null).map(m => m.id)];
};

const listed = async (who: 'owner' | 'admin', memoryIds: string[]) => {
  const result = await Q.findNodes({}, { filter: { memoryRefs: memoryIds, isRunnable: true } }, context(who));
  return (result.hits as { node: { loc: string } }[]).map(h => h.node.loc).sort();
};

const exported = async (who: 'owner' | 'admin', memoryRefs: string[]) => {
  const ctx = context(who);
  const scope = await M.createScope({}, { input: { name: `org-export-${who}`, organizationRef: orgId, memoryRefs } }, ctx);
  const plan = await Q.skillPlan({}, { input: { intent: 'EXPORT', host: 'claudeSkill', scopeRef: scope.id } }, ctx);
  return (plan.entries as { urn: string }[]).map(e => e.urn.split(':').slice(-2).join(':')).sort();
};

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), urn: 'catalogue3069.example', name: 'Catalogue' } })).id;
  for (const who of ['owner', 'admin'] as const) {
    users[who] = (await db.user.create({ data: { id: generateId(), handle: `catalogue3069-${who}`, roles: who === 'admin' ? ['ADMIN'] : ['READER'] } })).id;
    await db.orgMember.create({ data: { userId: users[who], organizationId: orgId, role: who === 'owner' ? 'OWNER' : 'READER' } });
  }
  const appId = (await db.app.create({ data: { id: generateId(), urn: 'catalogue3069.example:app', name: 'App', organizationId: orgId } })).id;
  agentMemoryId = (await db.memory.create({ data: { id: generateId(), urn: 'catalogue3069.example:agent-system', name: 'Agent system', class: 'system', organizationId: orgId } })).id;
  const agentId = (await db.agent.create({ data: { id: generateId(), urn: 'catalogue3069.example:agent', name: 'Agent', organizationId: orgId, systemMemoryId: agentMemoryId } })).id;
  agentRowId = agentId;
  await db.appAgent.create({ data: { appId, agentId } });
  orgMemoryId = (await db.memory.create({ data: { id: generateId(), urn: 'catalogue3069.example:org', name: 'Org tasks', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgId } })).id;
  installMemoryId = (await db.memory.create({ data: { id: generateId(), urn: 'catalogue3069.example:install', name: 'Install', class: 'system', organizationId: orgId, appId, isInstallMemory: true, installOfAgentId: agentId } })).id;
  const task = (memoryId: string, loc: string) => db.node.create({
    data: {
      id: generateId(), memoryId, loc, name: loc, content: `# ${loc}`, isRunnable: true,
      properties: { exports: { claudeSkill: { name: loc.replace(':', '-'), description: `Run ${loc}. Use when asked.`, enable: true } } },
    },
  });
  await task(orgMemoryId, 'tasks:org-task');
  await task(agentMemoryId, 'tasks:agent-task');
  await task(installMemoryId, 'tasks:install-task');
});

describe('#3069 what the portal filter relies on', () => {
  it('the portal can select appId on that list: the document it needs validates against the schema', () => {
    const document = parse('query($orgRef: ID!) { memories(orgRef: $orgRef, filter: { memoryClasses: [system] }) { items { id appId } total } }');
    expect(validate(buildSchema(typeDefs), document)).toEqual([]);
  });

  it('the org system list carries appId: set on the install memory, null on the Agent system memory', async () => {
    const { system } = await portalHalves('owner');
    expect(Object.fromEntries(system.map(m => [m.id, m.appId != null]))).toEqual({ [installMemoryId]: true, [agentMemoryId]: false });
  });

  it('an org OWNER: the filtered set lists the org and Agent tasks and omits the install task', async () => {
    expect(await listed('owner', await orgTaskSet('owner'))).toEqual(['tasks:agent-task', 'tasks:org-task']);
  });

  it('an org OWNER: the skill export of the filtered set omits the install task', async () => {
    expect(await exported('owner', await orgTaskSet('owner'))).toEqual(['tasks:agent-task', 'tasks:org-task']);
  });

  // #6715 (QMX A; Peter's ruling B on #6826, https://github.com/amalitlab/hadron-server/pull/6826#issuecomment-7756927858):
  // turned round. A platform ADMIN who is only an org READER no longer reads the Agent's instructions, but keeps the
  // record read (the gate's point 4), so the unfiltered org system list still names the Agent's system memory, and
  // createScope refuses a set holding it, as for any memory the caller cannot read. Leaving it out is the portal's job
  // (hadron-portal#3343); without it the export holds the org task.
  it('a platform-ADMIN org member: the list still names the Agent\'s system memory; createScope refuses a set holding it; without it, the org task exports', async () => {
    const set = await orgTaskSet('admin');
    expect(set).toContain(agentMemoryId);
    await expect(exported('admin', set)).rejects.toThrow('No match for memoryRef.');
    expect(await exported('admin', set.filter((id) => id !== agentMemoryId))).toEqual(['tasks:org-task']);
  });

  // The ruling rests on this (the gate's point 4): the record this caller opens returns no node text. Every field of the
  // record that takes no argument, and of its Agent, is read from the schema, so a field added later is covered too.
  it('a platform-ADMIN org member: no field of the Agent\'s system memory record, or of its Agent, returns node text', async () => {
    await db.node.updateMany({ where: { memoryId: agentMemoryId }, data: { content: 'SECRET-INSTRUCTION-3069', abstract: 'SECRET-ABSTRACT-3069' } });
    const schema = buildSchema(typeDefs);
    const leafFields = (typeName: string) => {
      const type = schema.getType(typeName) as GraphQLObjectType;
      return Object.values(type.getFields())
        .filter((f) => f.args.every((arg) => !isNonNullType(arg.type)) && isLeafType(getNamedType(f.type)))
        .map((f) => f.name);
    };
    // #7039 BLIND P2-6 (Jamir; ruling 7782280237): and every argument-free OBJECT field of each, one level down with its
    // own leaf fields (an abstract type by its typename), so a nested node list or boot prompt is read too.
    // #7039 BLIND delta P3 3 (Jamir at 6eb3b0ee): what the selection does not read is collected and named below, so a skip
    // is never silent: a field with a required argument, an object field below the first level, and the members of an
    // abstract type (read by its typename only).
    const skipped: string[] = [];
    const selection = (typeName: string, depth: number): string => {
      const type = schema.getType(typeName) as GraphQLObjectType;
      return Object.values(type.getFields())
        .filter((f) => {
          const free = f.args.every((arg) => !isNonNullType(arg.type));
          if (!free) skipped.push(`${typeName}.${f.name} (required argument)`);
          return free;
        })
        .map((f) => {
          const named = getNamedType(f.type);
          if (isLeafType(named)) return f.name;
          if (depth === 0) { skipped.push(`${typeName}.${f.name} (below the first level)`); return null; }
          if (!isObjectType(named)) { skipped.push(`${typeName}.${f.name} (abstract ${named.name}: typename only)`); return `${f.name} { __typename }`; }
          const inner = selection(named.name, depth - 1);
          return inner ? `${f.name} { ${inner} }` : `${f.name} { __typename }`;
        })
        .filter((x): x is string => x !== null)
        .join(' ');
    };
    expect(leafFields('Memory').length).toBeGreaterThan(0);
    const query = `query($ref: ID!) { memory(ref: $ref) { ${selection('Memory', 1)} agent { ${selection('Agent', 1)} } } }`;
    // Nothing is skipped for a required argument or as an abstract type's members; what stops is the object fields of
    // these types at the second level (Agent's own are read in full through the outer `agent` selection).
    // App.agentInstallation(agentRef:) (#3464) is reached through Agent.apps and returns only `usable` and an enum `reason`, no node text.
    expect(skipped.filter((x) => !x.endsWith('(below the first level)') && !x.startsWith('App.agentInstallation '))).toEqual([]);
    // #9342: and the pages of the lists (each one level below its list's parent, read to their leaf fields).
    expect([...new Set(skipped.map((x) => x.split('.')[0]))].sort()).toEqual([
      'Agent', 'AgentAppAgentsPage', 'AgentExtensionPage', 'AgentImport', 'AgentImportedByPage', 'AgentImportsPage', 'AgentMemoryItem',
      'AgentMemoryItemsPage', 'AgentOfferReadiness', 'AgentOrgGrant', 'AgentOrgGrantsPage', 'AgentTickerTemplate', 'App', 'AppAgent',
      'BootPromptServeOutcome', 'MemoryAppLinksPage', 'MemoryConfig', 'MemoryMember', 'MemoryShare', 'MemorySharesPage', 'MemorySubscription',
      'MemorySubscriptionsPage', 'Organization',
    ]);
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    const res = await api.executeOperation({ query, variables: { ref: agentMemoryId } }, { contextValue: context('admin') });
    const body = (res.body.kind === 'single' ? res.body.singleResult : null) as { data?: { memory?: { id?: string } | null } | null } | null;
    // Execution succeeded (no error in any field read) and the record is the Agent's own system memory, with its Agent (#6931 item 1).
    expect((body as { errors?: unknown } | null)?.errors).toBeUndefined();
    expect(body?.data?.memory?.id).toBe(agentMemoryId); // the record opens: the point 4 read
    expect((body?.data?.memory as { agent?: { id?: string } | null } | undefined)?.agent?.id).toBe(agentRowId);
    expect(JSON.stringify(body)).not.toMatch(/SECRET-(INSTRUCTION|ABSTRACT)-3069|tasks:agent-task/);
  });
});

describe('#3069 a named set is taken as named, for a caller who may reference it, so the filter is the portal\'s job', () => {
  it('an org OWNER: the unfiltered set still reaches the install task, in the list and the export', async () => {
    const set = await unfilteredSet('owner');
    expect(set).toContain(installMemoryId);
    expect(await listed('owner', set)).toContain('tasks:install-task');
    expect(await exported('owner', set)).toContain('tasks:install-task');
  });

  it('a platform-ADMIN org member: createScope refuses the unfiltered set on the install memory', async () => {
    const set = await unfilteredSet('admin');
    expect(set).toContain(installMemoryId);
    await expect(exported('admin', set)).rejects.toThrow('No match for memoryRef.');
  });

  it('control: passing orgId narrows the unfiltered set on the list path alone', async () => {
    const result = await Q.findNodes({}, { orgRef: orgId, filter: { memoryRefs: await unfilteredSet('owner'), isRunnable: true } }, context('owner'));
    expect((result.hits as { node: { loc: string } }[]).map(h => h.node.loc).sort()).toEqual(['tasks:agent-task', 'tasks:org-task']);
  });
});
