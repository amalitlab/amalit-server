/**
 * #7910 (slice 1 of #7906, part of #6153): the owner of every GraphQL field, from the code. Pins that every root
 * field of `/graphql` has exactly one module, that the table agrees with the endpoints `auth` and `core` serve, the
 * owners of the fields the composition writes itself, today's list of upward fields, that a field it cannot
 * attribute fails the script with the field's name, and that two runs agree.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { buildSchema, Kind, parse, type ObjectTypeExtensionNode } from 'graphql';
import '../../src/composition/hooks.js';
import { resolvers } from '../../src/composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../src/composition/api/graphql/schema/typeDefs.js';
import { modules } from '../../src/composition/modules.js';
import { authModule } from '../../src/modules/auth/module.js';
import { coreModule } from '../../src/modules/core/module.js';
import { FOLDERS } from './report-boundaries.mjs';
import { collectOwners, MODULE_ORDER, type Owners } from './graphql-owners.js';

let real: Owners;
beforeAll(async () => {
  real = await collectOwners({ typeDefs, resolvers, manifests: modules });
}, 240_000);

const fieldsOf = (root: string): string[] => Object.keys((buildSchema(typeDefs).getType(root) as unknown as { getFields(): object }).getFields()).sort();
const rootResolverKeys = (graphql: { resolvers: object }, root: string): string[] =>
  Object.keys((graphql.resolvers as Record<string, object | undefined>)[root] ?? {}).sort();

describe('#7910 the client table: root field to module', () => {
  it('has exactly one module for every root field of /graphql, and nothing else', () => {
    for (const root of ['Query', 'Mutation'] as const) {
      expect(Object.keys(real.owners[root]).sort(), root).toEqual(fieldsOf(root));
      for (const [field, module] of Object.entries(real.owners[root])) {
        expect(MODULE_ORDER as readonly string[], `${root}.${field}`).toContain(module);
      }
    }
  });

  it('names the modules in the order the boundary check uses', () => {
    expect([...MODULE_ORDER]).toEqual(FOLDERS.filter((folder: string) => folder !== 'shared' && folder !== 'composition'));
  });

  it("agrees with the endpoints: a root field /auth/v1/graphql serves says auth, /core/v1/graphql says core, and no other does", () => {
    for (const [name, module] of [['auth', authModule], ['core', coreModule]] as const) {
      for (const root of ['Query', 'Mutation'] as const) {
        const says = Object.entries(real.owners[root]).filter(([, owner]) => owner === name).map(([field]) => field).sort();
        const serves = rootResolverKeys(module.graphql, root);
        // serverInfo is written in the composition and would move to auth (it uses auth's sign-in pages), but auth's
        // endpoint does not serve it today: the one field the table says before the endpoint does (#8065: the guard is
        // first, because the comparison below drops serverInfo from `says` and fails first when auth serves it).
        if (name === 'auth' && root === 'Query') {
          expect(says, 'the table says auth for serverInfo').toContain('serverInfo');
          expect(serves, "auth's endpoint serves serverInfo now: drop the exception below").not.toContain('serverInfo');
        }
        expect(says.filter((field) => !(name === 'auth' && root === 'Query' && field === 'serverInfo')), `${name} ${root}`).toEqual(serves);
      }
    }
  });

  it('pins the owner of a field of each module, and of the fields the composition writes itself', () => {
    const q = real.owners.Query;
    const m = real.owners.Mutation;
    expect([q.me, q.memory, q.node, q.agent, q.agentTasks, q.teamChatMessages, q.creditBalance, q.usageActivity, q.specDocument]).toEqual(
      ['auth', 'core', 'core', 'platform', 'proj', 'platform', 'billing', 'analytics', 'specs']);
    expect([m.createMemory, m.createApp, m.createAgentTask, m.allocateSpecNode, m.pushMemoryToGit, m.syncMemory]).toEqual(
      ['core', 'platform', 'proj', 'specs', 'tools/gh', 'tools/gh']);
    // Written in the composition (resolvers.ts, resolvers.serverInfo.ts): listed under the module each would move to.
    expect([q.serverInfo, q.chatTurnLimitMaximums, m.runChatTurn, m.judgeChatReply]).toEqual(['auth', 'platform', 'platform', 'platform']);
    for (const [root, field] of [['Query', 'serverInfo'], ['Query', 'chatTurnLimitMaximums'], ['Mutation', 'runChatTurn'], ['Mutation', 'judgeChatReply']] as const) {
      expect(real.inventory.roots[root][field], `${root}.${field}`).toMatchObject({ composition: true });
    }
    expect(real.inventory.roots.Query.memory.composition).toBeUndefined();
  });
});

describe('#7910 the inventory', () => {
  // #7926: how this list relates to the composition's `extend type` blocks. An upward field is any field whose module is
  // above its type's home, however it got there: a block of `extend type` in `typeDefs.ts` adds fields to a type of a
  // lower module (`Node`, `User`, `Organization`, `Memory`), and the resolvers of `resolvers.types.ts` and a module's
  // `composedResolvers` add the rest (`Agent`, `Worker`, `App`, `AppRun`, `Session`). The list is a literal on purpose:
  // a new upward field is a decision of the slices that move schema text, so it fails here until it is written down.
  // The pin below holds the one link that can be read from the text (#8065: read with the parser, one extension at a
  // time): every field an `extend type` block adds to a type is an upward field of it.
  it('every field an `extend type` of the composition adds to a type is an upward field', () => {
    const upward = new Set(real.inventory.upward.map((u) => `${u.type}.${u.field}`));
    const extensions = parse(typeDefs).definitions.filter((d): d is ObjectTypeExtensionNode => d.kind === Kind.OBJECT_TYPE_EXTENSION && d.name.value !== 'Query' && d.name.value !== 'Mutation');
    expect(extensions.length).toBeGreaterThan(0);
    for (const extension of extensions) {
      expect(extension.fields?.length, `extend type ${extension.name.value}`).toBeGreaterThan(0);
      for (const field of extension.fields ?? []) expect(upward.has(`${extension.name.value}.${field.name.value}`), `extend type ${extension.name.value}: ${field.name.value}`).toBe(true);
    }
  });

  it("pins today's upward fields: a field whose module is above its type's home", () => {
    expect(real.inventory.upward.map((u) => `${u.type}.${u.field}: ${u.module} > ${u.home}`)).toEqual([
      'Agent.registerDefaults: team > platform',
      'Agent.tickerTemplates: team > platform',
      'Agent.viewerMayEditTickerTemplates: team > platform',
      'AgentOrgGrant.agent: platform > core',
      'AgentSubscription.agent: platform > auth',
      'App.chatbotAiConfigId: chatbot > platform',
      'App.sharedMemory: team > platform',
      'AppRun.correctedCostMicroCents: billing > platform',
      'Memory.agent: platform > core',
      'Memory.app: platform > core',
      'Memory.appLinksPage: platform > core',
      'Node.actionUrn: platform > core',
      'Node.eventCodeUrn: platform > core',
      'Node.lintWarnings: platform > core',
      'Node.specLint: specs > core',
      'Organization.agentOrgGrants: platform > auth',
      'Organization.agentOrgGrantsPage: platform > auth', // #9342: a page is its list's (pageOfField)
      'Organization.agents: platform > auth',
      'Organization.agentsPage: platform > auth',
      'Organization.apps: platform > auth',
      'Organization.appsPage: platform > auth',
      'Organization.exchangeConnections: platform > auth',
      'Organization.memories: core > auth',
      'Organization.memoriesPage: core > auth',
      'Organization.subscriptions: core > auth',
      'Organization.subscriptionsPage: core > auth',
      'Session.events: analytics > platform',
      'Session.eventsPage: analytics > platform',
      'User.appMemberships: platform > auth',
      'Worker.leaveAlone: team > platform',
      'Worker.leaveAloneAt: team > platform',
      'Worker.leaveAloneBy: team > platform',
      'Worker.leaveAloneReason: team > platform',
    ]);
  });

  it('puts a field with no resolver with its type, and reports whether the type\'s table agrees', () => {
    const { Memory } = real.inventory.types;
    expect(Memory.home).toBe('core');
    expect(Memory.fields.name).toEqual({ module: 'core', property: true });
    expect(Memory.fields.app).toEqual({ module: 'platform', composition: true });
    expect(Memory.table).toEqual({ model: 'Memory', owner: 'core', agrees: true });
  });

  it('gives every field of every type a module', () => {
    for (const [name, entry] of Object.entries(real.inventory.types)) {
      for (const [field, owner] of Object.entries(entry.fields)) {
        if (entry.home) expect(owner.module, `${name}.${field}`).not.toBe('');
      }
    }
  });

  it('is the same on a second run', async () => {
    const again = await collectOwners({ typeDefs, resolvers, manifests: modules });
    expect(JSON.stringify(again)).toBe(JSON.stringify(real));
  }, 120_000);
});

describe('#7910 a field it cannot attribute fails the script, naming the field', () => {
  const planted = (fields: string, resolverFields: Record<string, unknown>, extra: object = {}) => ({
    typeDefs: `${typeDefs}\nextend type Query { ${fields} }`,
    resolvers: { ...resolvers, Query: { ...resolvers.Query, ...resolverFields } },
    manifests: modules,
    ...extra,
  });

  it('a root field no module exports and the composition does not write', async () => {
    await expect(collectOwners(planted('plantedUnowned7910: String', { plantedUnowned7910: () => 'x' })))
      .rejects.toThrow('The field Query.plantedUnowned7910 is not an export of any module and is not written in the composition');
  });

  it('a root field with no resolver', async () => {
    await expect(collectOwners(planted('plantedNoResolver7910: String', {})))
      .rejects.toThrow('The root field Query.plantedNoResolver7910 has no resolver');
  });

  it('a field two modules both state', async () => {
    const shared = () => 'x';
    const claim = (name: string) => ({ name, composedResolvers: { Query: { plantedTwice7910: shared } } });
    await expect(collectOwners(planted('plantedTwice7910: String', { plantedTwice7910: shared }, { manifests: [...modules, claim('proj'), claim('team')] })))
      .rejects.toThrow('The field Query.plantedTwice7910 is answered by more than one module (proj, team)');
  });
});

describe("#7910 a type's home is the module of most of its fields, the lowest on a tie", () => {
  it('a tie goes to the lower module; a majority wins', async () => {
    const text = 'type Query { planted: Planted tied: Tied }\ntype Planted { a: String b: String c: String }\ntype Tied { a: String b: String }';
    const [qa, qb, pa, pb, pc, ta, tb] = Array.from({ length: 7 }, () => () => 'x');
    const home = await collectOwners({
      typeDefs: text,
      homeless: [],
      resolvers: { Query: { planted: qa, tied: qb }, Planted: { a: pa, b: pb, c: pc }, Tied: { a: ta, b: tb } },
      manifests: [
        { name: 'core', graphql: { typeDefs: '', resolvers: { Query: { planted: qa, tied: qb }, Tied: { b: tb } } } },
        { name: 'platform', composedResolvers: { Planted: { a: pa }, Tied: { a: ta } } },
        { name: 'proj', composedResolvers: { Planted: { b: pb, c: pc } } },
      ],
    });
    expect(home.inventory.types.Planted).toMatchObject({ home: 'proj', counts: { platform: 1, proj: 2 } });
    expect(home.inventory.types.Tied).toMatchObject({ home: 'core', counts: { core: 1, platform: 1 } });
    expect(home.inventory.upward.map((u) => `${u.type}.${u.field}`)).toEqual(['Tied.a']);
  }, 120_000);
});
