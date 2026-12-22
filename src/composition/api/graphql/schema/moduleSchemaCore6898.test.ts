/**
 * amalit-server#6898, pull request 3: core's own schema, as /core/v1/graphql serves it (decision D-2026-12-05-006, an
 * endpoint per module; Holger's decision of 2026-12-21: core's address also has the types of the modules below it, with their
 * field resolvers and gates, and none of their queries or mutations).
 *
 * What must hold for core's endpoint to be safe beside /graphql (the issue's acceptance, Xenophon's CHECKED):
 * - its schema is a part of the whole schema, field for field;
 * - its root fields are core's 42 queries and 78 mutations, and none of auth's 48;
 * - auth's types it reaches (User, Organization, Role and what they name) come with auth's fields only, and the two
 *   fields core adds to Organization;
 * - what the whole schema has beyond it, on its types, is exactly the fields a module above answers;
 * - every field it serves has the SAME resolver function as at /graphql: Node's guards, auth's field gates
 *   (User.email) and core's own gates travel with the fields;
 * - a deployment switch prunes it as it prunes /graphql.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, isInputObjectType, isObjectType, isTypeExtensionNode, parse, type GraphQLNamedType, type GraphQLSchema } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { moduleManifests, modules } from '../../../modules.js';
import { moduleGraphqlPath, moduleGraphqlPaths, type ModuleGraphql, type ModuleManifest } from '../../../../shared/lib/moduleManifest.js';
import { coreTypeDefs } from '../../../../modules/core/api/graphql/schema/typeDefs.js';
import { authTypeDefs } from '../../../../modules/auth/api/graphql/schema/typeDefs.js';
import { coreResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.js';
import { coreTypeResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.types.js';
import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { deploymentSchema, moduleEndpoints } from './deploymentSchema.js';
import { resolvers } from './resolvers.js';
import { typeDefs } from './typeDefs.js';

afterEach(() => vi.unstubAllEnvs());

const CORE_PATH = '/core/v1/graphql';
type ResolverMap = Record<string, Record<string, unknown> | undefined>;

const coreGraphql = (): ModuleGraphql => {
  const graphql = (moduleManifests.core as ModuleManifest).graphql;
  if (!graphql) throw new Error('core states no part of the API in its manifest');
  return graphql;
};
const coreEndpoint = (): { typeDefs: string; resolvers: ResolverMap } => {
  const endpoint = moduleEndpoints(modules).find((e) => e.path === CORE_PATH);
  if (!endpoint) throw new Error(`no module endpoint at ${CORE_PATH}`);
  return endpoint as unknown as { typeDefs: string; resolvers: ResolverMap };
};
const authEndpoint = () => moduleEndpoints(modules).find((e) => e.path === '/auth/v1/graphql')!;

const whole = buildSchema(typeDefs);
const own = (): GraphQLSchema => buildSchema(coreEndpoint().typeDefs);
const full = resolvers as unknown as ResolverMap;
const authMap = moduleManifests.auth.graphql.resolvers as unknown as ResolverMap;

const namedTypes = (schema: GraphQLSchema): GraphQLNamedType[] =>
  Object.values(schema.getTypeMap()).filter((type) => !type.name.startsWith('__'));

function fieldLines(type: GraphQLNamedType): Map<string, string> {
  const lines = new Map<string, string>();
  if (isObjectType(type)) {
    for (const field of Object.values(type.getFields())) {
      const args = field.args.map((arg) => `${arg.name}: ${String(arg.type)}`).join(', ');
      lines.set(field.name, `${field.name}(${args}): ${String(field.type)}`);
    }
  } else if (isInputObjectType(type)) {
    for (const field of Object.values(type.getFields())) lines.set(field.name, `${field.name}: ${String(field.type)}`);
  }
  return lines;
}

/**
 * auth's types that core's part reaches, and so its endpoint serves (the 2026-12-21 decision): the three it names (Organization, Role,
 * User) and the four those name in turn, without which their fields would not stand (Organization.members is
 * [OrgMember!]!, and so on). Written out: a type that joined or left shows here.
 */
const AUTH_TYPES_SERVED = ['OrgMember', 'Organization', 'Role', 'SharedOrganization', 'SharedOrganizationsPage', 'User', 'UserOrganizationMembership'];

/**
 * The fields the whole schema has on core's endpoint's types and the endpoint has not: each is answered by a module
 * above core. Seven of the issue's eight (platform's and specs'; the eighth, NodeApprovalReceipt.lintWarnings, is on a
 * type that stayed in the composition with approveNode, so core's endpoint has neither), and the five on auth's types
 * that point above auth (core's own two, Organization.memories and .subscriptions, are served).
 */
const UPWARD_FIELDS: Record<string, string[]> = {
  Memory: ['agent', 'app', 'appLinksPage'],
  Node: ['actionUrn', 'eventCodeUrn', 'lintWarnings', 'specLint'],
  Organization: ['agentOrgGrants', 'agents', 'apps', 'exchangeConnections'],
  User: ['appMemberships'],
};

describe("core's manifest", () => {
  it('states its part of the API: version v1, its schema text, at /core/v1/graphql, listed after auth', () => {
    const graphql = coreGraphql();
    expect(graphql.version).toBe('v1');
    expect(graphql.typeDefs).toBe(coreTypeDefs);
    expect(moduleGraphqlPath(moduleManifests.core)).toBe(CORE_PATH);
    expect(moduleGraphqlPaths(modules)).toEqual(['/auth/v1/graphql', CORE_PATH]);
  });

  it("its resolver map holds core's type resolvers as core exports them, Node's guarded map included", () => {
    const map = coreGraphql().resolvers as unknown as ResolverMap;
    for (const [type, fields] of Object.entries(coreTypeResolvers as unknown as ResolverMap)) {
      for (const [field, fn] of Object.entries(fields ?? {})) expect(map[type]?.[field], `${type}.${field}`).toBe(fn);
    }
  });
});

describe("core's endpoint schema", () => {
  // The whole surface: `whole` is the unpruned schema text, so the switches are on here (they are judged below).
  beforeEach(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true'); });

  it("has core's 42 queries and 78 mutations, exactly the keys of core's maps, and none of auth's root fields", () => {
    const schema = own();
    const queries = Object.keys(schema.getQueryType()!.getFields()).sort();
    const mutations = Object.keys(schema.getMutationType()!.getFields()).sort();
    expect(queries).toHaveLength(42);
    expect(mutations).toHaveLength(78);
    const map = coreGraphql().resolvers as unknown as ResolverMap;
    expect(queries).toEqual(Object.keys(map.Query ?? {}).sort());
    expect(mutations).toEqual(Object.keys(map.Mutation ?? {}).sort());
    const authRoots = [...Object.keys(authMap.Query!), ...Object.keys(authMap.Mutation!)];
    expect(authRoots).toHaveLength(48);
    expect([...queries, ...mutations].filter((name) => authRoots.includes(name))).toEqual([]);
  });

  it('is a part of the whole schema: every type it has, the whole schema has, and every field reads the same', () => {
    for (const type of namedTypes(own())) {
      const other = whole.getType(type.name);
      expect(other, type.name).toBeDefined();
      expect(other!.constructor, type.name).toBe(type.constructor);
      const theirs = fieldLines(other!);
      for (const [name, line] of fieldLines(type)) expect(theirs.get(name), `${type.name}.${name}`).toBe(line);
    }
  });

  it("serves the auth types core's part reaches, with auth's fields and core's two on Organization", () => {
    const schema = own();
    const authOwn = buildSchema(authEndpoint().typeDefs);
    const authDefined = new Set(parse(authTypeDefs).definitions
      .filter((d) => 'name' in d && d.name && !isTypeExtensionNode(d) && d.name.value !== 'Query' && d.name.value !== 'Mutation').map((d) => (d as { name: { value: string } }).name.value));
    const served = namedTypes(schema).map((t) => t.name).filter((name) => authDefined.has(name)).sort();
    expect(served).toEqual(AUTH_TYPES_SERVED);
    for (const name of AUTH_TYPES_SERVED) {
      const mine = [...fieldLines(schema.getType(name)!).keys()].sort();
      const auths = [...fieldLines(authOwn.getType(name)!).keys()];
      const expected = name === 'Organization' ? [...auths, 'memories', 'subscriptions'].sort() : [...auths].sort();
      expect(mine, name).toEqual(expected);
    }
  });

  it('what the whole schema adds to its types is exactly the fields a module above answers', () => {
    const added: Record<string, string[]> = {};
    for (const type of namedTypes(own())) {
      if (type.name === 'Query' || type.name === 'Mutation') continue;
      const mine = fieldLines(type);
      const more = [...fieldLines(whole.getType(type.name)!).keys()].filter((name) => !mine.has(name)).sort();
      if (more.length) added[type.name] = more;
    }
    expect(added).toEqual(UPWARD_FIELDS);
  });

  it("names no type of another module's: no App, Agent, MemoryAppLink, and no auth type core's part does not reach", () => {
    const schema = own();
    for (const name of ['App', 'Agent', 'MemoryAppLink', 'NodeApprovalReceipt', 'AgentTask', 'Worker', 'AuthContext', 'ImpersonationSession']) {
      expect(schema.getType(name), name).toBeUndefined();
    }
  });

  it('Apollo builds it with its resolvers', async () => {
    const server = new ApolloServer(coreEndpoint() as never);
    await server.start();
    await server.stop();
  });
});

describe('one resolver for a field, at both endpoints', () => {
  // The whole surface: `whole` is the unpruned schema text, so the switches are on here (they are judged below).
  beforeEach(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true'); });

  it("every field core's endpoint serves has the same resolver function as /graphql, or none in both", () => {
    const mine = coreEndpoint().resolvers;
    let withResolver = 0;
    for (const type of namedTypes(own())) {
      if (!isObjectType(type)) continue;
      for (const field of Object.keys(type.getFields())) {
        expect(mine[type.name]?.[field], `${type.name}.${field}`).toBe(full[type.name]?.[field]);
        if (mine[type.name]?.[field]) withResolver += 1;
      }
    }
    // Every resolver core's own map holds (its queries, its mutations, the fields of its types) is served here, with auth's on
    // top: a count below core's own would mean the loop read nothing (#7871: counted from the map, not written down).
    const coreCount = Object.values(coreResolvers as unknown as ResolverMap).reduce((sum, fields) => sum + Object.keys(fields ?? {}).length, 0);
    expect(withResolver).toBeGreaterThanOrEqual(coreCount);
  });

  it("every Node field core serves is the guarded function /graphql serves (core's map, wrapped)", () => {
    const mine = coreEndpoint().resolvers.Node!;
    const guarded = (coreTypeResolvers as unknown as ResolverMap).Node!;
    expect(Object.keys(mine).sort()).toEqual(Object.keys(guarded).sort());
    for (const [field, fn] of Object.entries(mine)) {
      expect(fn, `Node.${field}`).toBe(guarded[field]);
      expect(fn, `Node.${field}`).toBe(full.Node![field]);
    }
  });

  it("auth's types carry auth's field resolvers (User.email's gate among them) and core's on Organization", () => {
    const mine = coreEndpoint().resolvers;
    expect(Object.keys(mine.User ?? {}).sort()).toEqual(Object.keys(authMap.User!).sort());
    for (const [field, fn] of Object.entries(authMap.User!)) expect(mine.User![field], `User.${field}`).toBe(fn);
    expect(typeof mine.User!.email).toBe('function');
    const core = (coreTypeResolvers as unknown as ResolverMap).Organization!;
    expect(Object.keys(mine.Organization ?? {}).sort()).toEqual([...Object.keys(authMap.Organization!), ...Object.keys(core)].sort());
    for (const field of ['memories', 'subscriptions']) {
      expect(mine.Organization![field], `Organization.${field}`).toBe(core[field]);
      expect(mine.Organization![field], `Organization.${field}`).toBe(full.Organization![field]);
    }
  });

  it('holds no resolver for a type or field outside its schema, and the scalar is the one implementation', () => {
    const schema = own();
    const mine = coreEndpoint().resolvers;
    for (const [typeName, fields] of Object.entries(mine)) {
      const type = schema.getType(typeName);
      expect(type, typeName).toBeDefined();
      if (!isObjectType(type)) continue;
      for (const field of Object.keys(fields ?? {})) expect(type.getFields()[field], `${typeName}.${field}`).toBeDefined();
    }
    expect(mine.DateTime).toBe(dateTimeScalar);
  });
});

describe("the deployment switches prune core's endpoint as they prune /graphql", () => {
  const rootFields = (sdl: string, root: 'Query' | 'Mutation'): string[] => {
    const type = buildSchema(sdl).getType(root);
    return isObjectType(type) ? Object.keys(type.getFields()) : [];
  };

  it.each([
    ['true', 'true'],
    [undefined, undefined],
  ])('signing=%s registration=%s: core\'s root fields are those /graphql serves of core\'s, and the signing types go with them', (signing, registration) => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', signing);
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', registration);
    const all = deploymentSchema();
    const part = coreEndpoint();
    const map = coreGraphql().resolvers as unknown as ResolverMap;
    for (const root of ['Query', 'Mutation'] as const) {
      const ours = Object.keys(map[root]!);
      expect(rootFields(part.typeDefs, root).sort(), root).toEqual(rootFields(all.typeDefs, root).filter((name) => ours.includes(name)).sort());
    }
    const signingOn = signing === 'true';
    expect(buildSchema(part.typeDefs).getType('SigningRequest') !== undefined).toBe(signingOn);
    expect(buildSchema(all.typeDefs).getType('SigningRequest') !== undefined).toBe(signingOn);
  });
});

describe('one list of core\'s resolvers in the composition (#7871)', () => {
  const core = coreResolvers as unknown as ResolverMap;

  it("holds every field core's own map holds, as the same function, under the same type", () => {
    for (const [type, fields] of Object.entries(core)) {
      for (const [field, fn] of Object.entries(fields ?? {})) {
        expect(full[type]?.[field], `${type}.${field}`).toBe(fn);
      }
    }
  });

  it("spreads core's map once: no type of it is written again by name in the composition's own map, except where it adds fields", () => {
    const source = readFileSync(new URL('./resolvers.ts', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf('const ownResolvers = {'), source.indexOf('\n};', source.indexOf('const ownResolvers = {')));
    // The keys written at the first level of the map: `Name: ...` (a spread `...x` is not a key).
    const keys = [...block.matchAll(/^ {2}([A-Z]\w*):/gm)].map((match) => match[1]!);
    const twice = keys.filter((key) => key in core && key !== 'Query' && key !== 'Mutation');
    // Each of these is a type core's map answers and the composition answers again by name: its block must start from core's
    // fields (`...typeResolvers.X`, which holds `...coreTypeResolvers.X`), or it silently drops core's.
    for (const key of twice) {
      for (const field of Object.keys(core[key] ?? {})) expect(full[key]?.[field], `${key}.${field}`).toBe(core[key]![field]);
    }
    expect(keys.filter((key, index) => keys.indexOf(key) !== index), 'a type named twice in the map').toEqual([]);
  });
});
