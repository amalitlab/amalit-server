/**
 * hadron-server#6898 (slice 34 of #6864), pull request 1: `core` states the field resolvers of its own types, and its
 * `Node` leaves the module guarded.
 *
 * Three wrappers guard `Node`, field by field: the install concealment (#2064), the branch guard (#5412) and the
 * inherited projection (#1885). They used to be applied once, by the composition. A second address that serves `core`'s
 * map must not serve it bare, so what is held here is:
 *
 * - `core`'s exported `Node` has every field of the three lists guarded, by itself;
 * - `/graphql` serves those same functions, so nothing is guarded at one address and not at the other;
 * - the fields the composition adds from the modules above pass the same guards, and none is missing;
 * - the slot `memoryInheritance` answers what the projection asked `platform` for directly before.
 *
 * A guard is told from its absence by behaviour: the caller's request makes the guard answer, and its database is a
 * tripwire, so a field that reaches its own resolver either throws or answers the marker the parent carries.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSchema, isObjectType } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { BRANCH_GUARDED_FIELDS, branchGuardedValue } from '../../modules/core/api/graphql/schema/branchNodeFields.js';
import { INSTALL_CONCEALED, INSTALL_CONCEALED_FIELDS, withInstallConcealment } from '../../modules/core/api/graphql/schema/installConcealment.js';
import { guardCoreNodeFields, guardNodeFieldsFromAbove, NODE_FIELDS_FROM_ABOVE } from '../../modules/core/api/graphql/schema/nodeFieldGuards.js';
import { INHERITED_PROJECTION_FIELDS, withInheritedNodeProjection } from '../../modules/core/api/graphql/schema/resolvers.inheritedNode.js';
import { coreTypeResolvers } from '../../modules/core/api/graphql/schema/resolvers.types.js';
import { inheritedEdges, inheritedEndpointInEffect } from '../../modules/core/lib/memoryInheritance.js';
import * as platformInheritance from '../../modules/platform/lib/effectiveSystemMemory.js';

type FieldMap = Record<string, (parent: unknown, args?: unknown, ctx?: unknown, info?: unknown) => unknown>;
const core = coreTypeResolvers as unknown as Record<string, FieldMap>;
const served = resolvers as unknown as Record<string, FieldMap>;

const fromAbove: readonly string[] = NODE_FIELDS_FROM_ABOVE;
const ofCore = (fields: readonly string[]) => fields.filter((f) => !fromAbove.includes(f));
const tripwireDb = new Proxy({}, { get: (_t, key) => { throw new Error(`database touched: ${String(key)}`); } });
const argsOf = (field: string) => (field === 'signingRequestsPage' ? {} : undefined);
const info = (field: string) => ({ fieldName: field, path: { key: field } });
/** What a field answers, or the error it stopped with. */
async function answer(map: FieldMap, field: string, parent: object, ctx: object): Promise<unknown> {
  if (typeof map[field] !== 'function') return 'no resolver';
  try { return await map[field]!(parent, argsOf(field), ctx, info(field)); } catch (e) { return `threw: ${(e as Error).message}`; }
}
const MARKER = 'the resolver itself answered';
/** A parent on which a field with no resolver of its own answers the marker, never an empty value by luck. */
const marked = (fields: readonly string[], more: object) => ({ ...Object.fromEntries(fields.map((f) => [f, MARKER])), id: 'n1', memoryId: 'm1', loc: 'a:b', ...more });

/** The guards of `map` that did not answer, for the fields given: field by field, each wrapper asked in turn. */
async function unguarded(map: FieldMap, has: (field: string) => boolean): Promise<string[]> {
  const wrong: string[] = [];
  const check = async (guard: string, field: string, parent: object, ctx: object, expected: unknown) => {
    const got = await answer(map, field, parent, ctx);
    if (got === MARKER || JSON.stringify([got]) !== JSON.stringify([expected])) wrong.push(`${guard} ${field}: ${JSON.stringify(got)}`);
  };
  const person = { db: tripwireDb, userId: 'u1', roles: [] };
  const concealed = withInstallConcealment({}) as FieldMap;
  for (const field of INSTALL_CONCEALED_FIELDS.filter(has)) {
    const parent = marked(INSTALL_CONCEALED_FIELDS, { [INSTALL_CONCEALED]: true });
    await check('install concealment', field, parent, person, await concealed[field]!(parent, argsOf(field), person));
  }
  for (const field of BRANCH_GUARDED_FIELDS.filter(has)) {
    const parent = marked(BRANCH_GUARDED_FIELDS, { content: '{{> included}}' });
    const key = { db: tripwireDb, appId: 'a1', appKeyId: 'k1', roles: [], branchScopeCache: Promise.resolve(new Map([['m1', ['a']]])) };
    await check('branch guard', field, parent, key, branchGuardedValue(field, parent, argsOf(field)));
  }
  // Three fields project the field's own value (its state stays, its records go), so they need one: below.
  const projected = withInheritedNodeProjection({}) as FieldMap;
  for (const field of INHERITED_PROJECTION_FIELDS.filter((f) => has(f) && !STATE_FIELDS.includes(f))) {
    const parent = marked(INHERITED_PROJECTION_FIELDS, { inheritedFrom: { agentId: 'g', agentUrn: 'o:g' } });
    await check('inherited projection', field, parent, person, await projected[field]!(parent, argsOf(field), person));
  }
  return wrong;
}
const STATE_FIELDS = ['approvalStatus', 'signatureStatus', 'contentValidation'];

describe("core's Node is guarded where core states it", () => {
  it('no field of the three lists is unguarded in the map core exports', async () => {
    expect(await unguarded(core.Node!, (f) => !fromAbove.includes(f))).toEqual([]);
  });

  it('the check sees a missing guard: a bare map fails for every field asked', async () => {
    const all = [...new Set([...INSTALL_CONCEALED_FIELDS, ...BRANCH_GUARDED_FIELDS, ...INHERITED_PROJECTION_FIELDS])];
    const bare = Object.fromEntries(all.map((f) => [f, () => MARKER])) as FieldMap;
    const asked = INSTALL_CONCEALED_FIELDS.length + BRANCH_GUARDED_FIELDS.length + INHERITED_PROJECTION_FIELDS.length - STATE_FIELDS.length;
    expect(await unguarded(bare, () => true)).toHaveLength(asked);
  });

  it('the inherited projection keeps the state and drops the records of the three fields that show a state', async () => {
    const own = guardCoreNodeFields({
      approvalStatus: () => ({ state: 'APPROVED', approval: MARKER }),
      signatureStatus: () => ({ state: 'SIGNED', signatures: [MARKER], integrityProblems: 1 }),
      contentValidation: () => ({ state: 'VALID', latestReport: MARKER }),
    }) as unknown as FieldMap;
    const parent = { id: 'n1', memoryId: 'm1', inheritedFrom: { agentId: 'g', agentUrn: 'o:g' } };
    expect(await Promise.all(STATE_FIELDS.map((f) => answer(own, f, parent, { db: tripwireDb, userId: 'u1' })))).toEqual([
      { state: 'APPROVED', approval: null }, { state: 'SIGNED', signatures: [], integrityProblems: 1 }, { state: 'VALID', latestReport: null },
    ]);
  });

  it("states no field a module above answers, and refuses to: an entry for one would answer the row's plain property", () => {
    expect(Object.keys(core.Node!).filter((f) => fromAbove.includes(f))).toEqual([]);
    expect(() => guardCoreNodeFields({ specLint: () => null })).toThrow(/fields of a module above: specLint/);
  });
});

describe('/graphql serves the functions core states', () => {
  /** What the composition adds to a type of core's, or to Organization: each points to a module above. */
  const ADDED: Record<string, readonly string[]> = { Node: NODE_FIELDS_FROM_ABOVE, Memory: ['agent', 'app', 'appLinksPage'] };

  it('every field resolver core exports is the same function at /graphql', () => {
    const different = Object.entries(core).flatMap(([type, fields]) =>
      Object.keys(fields).filter((f) => served[type]?.[f] !== fields[f]).map((f) => `${type}.${f}`));
    expect(different).toEqual([]);
    expect(Object.keys(core).sort()).toEqual(['Asset', 'Edge', 'GraphEdge', 'Memory', 'MemoryMember', 'MemoryShare', 'MemorySubscription', 'Node', 'NodeRevision', 'Organization']);
  });

  it("a type of core's has at /graphql core's fields and, beyond them, only the ones named here", () => {
    for (const type of Object.keys(core).filter((t) => t !== 'Organization')) {
      expect({ [type]: Object.keys(served[type]!).filter((f) => !(f in core[type]!)).sort() }).toEqual({ [type]: [...(ADDED[type] ?? [])].sort() });
    }
    expect(Object.keys(core.Organization!).sort()).toEqual(['memories', 'memoriesPage', 'subscriptions', 'subscriptionsPage']); // #9342: and their pages
  });

  it('every field of the three lists is guarded in the served Node, the added ones too', async () => {
    expect(await unguarded(served.Node!, () => true)).toEqual([]);
    const listed = new Set([...INSTALL_CONCEALED_FIELDS, ...BRANCH_GUARDED_FIELDS, ...INHERITED_PROJECTION_FIELDS]);
    expect(ofCore([...listed]).filter((f) => typeof core.Node![f] !== 'function')).toEqual([]);
  });

  it('every resolver of Node answers a field the schema has', () => {
    const node = buildSchema(typeDefs).getType('Node');
    const fields = isObjectType(node) ? Object.keys(node.getFields()) : [];
    expect(Object.keys(served.Node!).filter((f) => !fields.includes(f))).toEqual([]);
  });

  it('the fields from above are added all together: one left out, or one not in the list, stops the server', () => {
    const all = Object.fromEntries(NODE_FIELDS_FROM_ABOVE.map((f) => [f, () => null])) as Record<(typeof NODE_FIELDS_FROM_ABOVE)[number], () => null>;
    expect(Object.keys(guardNodeFieldsFromAbove(all)).sort()).toEqual([...NODE_FIELDS_FROM_ABOVE].sort());
    const { specLint: _left, ...less } = all;
    expect(() => guardNodeFieldsFromAbove(less as typeof all)).toThrow(/missing: \[specLint\]/);
    expect(() => guardNodeFieldsFromAbove({ ...all, content: () => null })).toThrow(/edit that list in src\/modules\/core\/api\/graphql\/schema\/nodeFieldGuards\.ts\): not in the list: \[content\]/);
  });
});

describe('what the slot memoryInheritance answers the projection', () => {
  const ORG = 'core6898.example';
  let base: { id: string; mem: string };
  let child: { id: string; mem: string };
  let outside: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { name: 'Core', urn: ORG }, select: { id: true } });
    const agent = async (slug: string, extendsAgentId: string | null) => {
      const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: `${ORG}:${slug}-system` } });
      const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${ORG}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId } });
      return { id: a.id, mem: mem.id };
    };
    base = await agent('base', null);
    child = await agent('child', base.id);
    outside = (await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Outside', urn: `${ORG}:outside`, visibility: 'PUBLIC' } })).id;
    const node = async (key: string, memoryId: string, loc: string, data: { role?: string; nodeType?: string; deletedAt?: Date } = {}) => {
      ids[key] = (await db.node.create({ data: { memoryId, loc, name: key, content: `${key} body`, ...data } })).id;
    };
    await node('start', base.mem, 'a:start');
    await node('inherited', base.mem, 'a:inherited');
    await node('overridden', base.mem, 'a:both');
    await node('override', child.mem, 'a:both');
    await node('ownBoot', child.mem, 'a:boot', { role: 'boot-prompt' });
    await node('baseBoot', base.mem, 'a:base-boot', { role: 'boot-prompt' });
    await node('ended', child.mem, 'a:ended', { deletedAt: new Date() });
    await node('plain', outside, 'a:plain');
    for (const to of ['inherited', 'overridden', 'baseBoot', 'plain']) {
      await db.edge.create({ data: { memoryId: base.mem, sourceId: ids.start!, targetId: ids[to]!, name: to, loc: `e:start:${to}` } });
      await db.edge.create({ data: { memoryId: base.mem, sourceId: ids[to]!, targetId: ids.start!, name: to, loc: `e:${to}:start` } });
    }
  });
  afterAll(async () => { await cleanDb(db); });

  const ask = (direction: 'out' | 'in') => ({ nodeId: ids.start!, via: child.mem, direction, canReadMemory: async () => true });
  const keysOf = (rows: Array<{ endpoint: object }>) => [...new Set(rows.map((r) => Object.keys(r.endpoint).filter((k) => k !== 'inheritedFrom').sort().join()))];

  it.each(['out', 'in'] as const)('each amount of the other end is the walk\'s own answer for it, and nothing named is the identity and name (%s)', async (direction) => {
    const whole = await inheritedEdges(db, { ...ask(direction), ends: 'whole' });
    expect(whole).toEqual(await platformInheritance.resolveInheritedEdges(db, ask(direction)));
    expect(whole.map((r) => r.endpoint.id).sort()).toEqual([ids.inherited, ids.override, ids.plain].sort());
    expect(whole.every((r) => r.endpoint.content?.endsWith(' body'))).toBe(true);
    const identity = await inheritedEdges(db, { ...ask(direction), ends: 'identity', maxResults: 10 });
    expect(identity).toEqual(await platformInheritance.resolveInheritedEdges(db, { ...ask(direction), identityOnly: true, maxResults: 10 }));
    expect(keysOf(identity)).toEqual(['deletedAt,id,loc,memoryId,role']);
    const unnamed = await inheritedEdges(db, ask(direction));
    expect(unnamed).toEqual(await inheritedEdges(db, { ...ask(direction), ends: 'named' }));
    expect(keysOf(unnamed)).toEqual(['deletedAt,id,loc,memoryId,name,role']);
  });

  it("over the limit the caller's own error is thrown, at the limit nothing is, and the identity alone needs a limit", async () => {
    class TooMany extends Error {}
    const onLimit = (): never => { throw new TooMany('too many'); };
    await expect(inheritedEdges(db, { ...ask('out'), ends: 'identity', maxResults: 2, onLimit })).rejects.toBeInstanceOf(TooMany);
    await expect(inheritedEdges(db, { ...ask('out'), ends: 'identity', maxResults: 2 })).rejects.toThrow('Inherited edge result limit exceeded.');
    expect(await inheritedEdges(db, { ...ask('out'), ends: 'identity', maxResults: 3, onLimit })).toHaveLength(3);
    // @ts-expect-error The type requires the limit too (#7664).
    await expect(inheritedEdges(db, { ...ask('out'), ends: 'identity' })).rejects.toThrow(/needs `maxResults`/);
  });

  it("core's check of an endpoint answers as platform's does, for every node and every way the row can have moved", async () => {
    const answers: Record<string, boolean> = {};
    for (const [key, id] of Object.entries(ids)) {
      const row = await db.node.findUniqueOrThrow({ where: { id } });
      const stamp = { agentId: base.id, agentUrn: `${ORG}:base`, via: child.mem };
      for (const inheritedFrom of [undefined, stamp]) {
        // Reached with no stamp only for a node of the child's own memory (`resolveEdgeEndpoint`).
        if (!inheritedFrom && row.memoryId !== child.mem) continue;
        const selected = { id, memoryId: row.memoryId, loc: row.loc, ...(inheritedFrom ? { inheritedFrom } : {}) };
        const reads = { asRead: row, moved: { ...row, loc: 'a:elsewhere' }, otherMemory: { ...row, memoryId: outside }, replaced: { ...row, id: 'another' }, deleted: { ...row, deletedAt: new Date() }, turnedBoot: { ...row, role: 'boot-prompt' } };
        for (const [how, read] of Object.entries(reads)) {
          const mine = await inheritedEndpointInEffect(db, child.mem, selected, read);
          const theirs = await platformInheritance.servedEndpointInEffect(db, child.mem, selected.loc, { id, memoryId: row.memoryId, inheritedFrom: inheritedFrom ?? null }, read);
          expect({ [`${key} ${inheritedFrom ? 'inherited' : 'own'} ${how}`]: mine }).toEqual({ [`${key} ${inheritedFrom ? 'inherited' : 'own'} ${how}`]: theirs });
          if (how === 'asRead') answers[`${key} ${inheritedFrom ? 'inherited' : 'own'}`] = mine;
        }
      }
    }
    expect(answers).toMatchObject({ 'inherited inherited': true, 'overridden inherited': false, 'baseBoot inherited': false, 'override own': true, 'ownBoot own': true, 'ended own': false });
    // A node of the child's own that was replaced at its loc between the two reads is no longer the one selected.
    expect(await inheritedEndpointInEffect(db, child.mem, { id: 'gone', memoryId: child.mem, loc: 'a:both' }, { id: 'gone', memoryId: child.mem, loc: 'a:both', deletedAt: null })).toBe(false);
  }, 30_000);

  it('the served fields of an inherited node read their edges through the slot, with the other end whole', async () => {
    const reader = await db.user.create({ data: { handle: 'core6898-reader', roles: ['READER'] } });
    const parent = { ...(await db.node.findUniqueOrThrow({ where: { id: ids.start! } })), inheritedFrom: { agentId: base.id, agentUrn: `${ORG}:base`, via: child.mem } };
    const ctx = { db, userId: reader.id, roles: ['READER'] } as unknown as Context;
    for (const [field, side] of [['outgoingEdges', 'target'], ['incomingEdges', 'source']] as const) {
      const edges = await core.Node![field]!(parent, {}, ctx) as Array<Record<string, { id: string; content: string }>>;
      expect(edges.map((e) => e[side]!.id).sort()).toEqual([ids.inherited, ids.override, ids.plain].sort());
      expect(edges.every((e) => e[side]!.content.endsWith(' body'))).toBe(true);
    }
  });
});
