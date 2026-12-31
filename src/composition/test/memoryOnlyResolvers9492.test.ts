/**
 * hadron-server#9492 (A2 of #9490): the memory-only resolver map that the tests of `auth` and `core` take in place of the
 * composed one. Pinned:
 * 1. it is exactly what the memory-only server's two endpoints serve, joined by type name: every type and field of
 *    each, with the endpoint's function, and nothing else;
 * 2. it is the two modules' own maps (`authResolvers`, `coreResolvers`), each field with the module's own function, less
 *    only the fields a deployment switch turns off; with both switches on it is the two maps in full, so the type
 *    `MemoryOnlyResolvers` names no field the value lacks but a switched-off one, and the value holds nothing above `core`;
 * 3. every field holds the function the composed map serves for it: a test that moved to this map runs the code it ran
 *    before;
 * 4. the join: a type both endpoints carry, a field with two functions, a scalar (one instance, or two), and a shape that is
 *    neither a scalar nor a plain field map.
 * That the map's import closure reaches no module above `core` is `modules:check`'s (#9491, `memoryOnlyClosureOf`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphQLScalarType } from 'graphql';
import { moduleEndpoints, pruneForDeployment } from '../api/graphql/schema/moduleEndpointSchema.js';
import { resolvers as composed } from '../api/graphql/schema/resolvers.js';
import { MEMORY_ONLY_MODULES } from '../memoryOnly/server.js';
import { joinEndpointResolvers, resolvers } from '../memoryOnly/resolvers.js';
import { authResolvers } from '../../modules/auth/api/graphql/schema/resolvers.js';
import { coreResolvers } from '../../modules/core/api/graphql/schema/resolvers.js';
import { dateTimeScalar } from '../../shared/api/graphql/schema/dateTimeScalar.js';
import { signingSurfacePolicy } from '../../modules/auth/lib/signing/surface.js';
import { unguardedResolver } from '../../modules/core/lib/auth/metadataOnlyRecord.js';

type Fields = Record<string, unknown>;
const map = resolvers as unknown as Fields;

/** Every `Type.field` of a resolver map, with its function; a scalar is one entry under its type name. */
function entries(of: unknown): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [type, fields] of Object.entries(of as Fields)) {
    if (fields instanceof GraphQLScalarType) out.push([type, fields]);
    else for (const [field, fn] of Object.entries(fields as Fields)) out.push([`${type}.${field}`, fn]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}
function at(of: unknown, key: string): unknown {
  const [type, field] = key.split('.');
  const fields = (of as Fields)[type];
  return field === undefined ? fields : (fields as Fields | undefined)?.[field];
}

const byKey = (a: string, b: string) => a.localeCompare(b);

/**
 * Every `Type.field` of auth's and core's own maps, with its function (a type both carry must give a field one function),
 * and `shared`'s `DateTime` scalar, which every endpoint serves beside them.
 */
function ownEntries(): Map<string, unknown> {
  const own = new Map<string, unknown>([['DateTime', dateTimeScalar]]);
  for (const [key, fn] of [...entries(authResolvers), ...entries(coreResolvers)]) {
    if (own.has(key)) expect(fn, `${key}: auth and core give it two functions`).toBe(own.get(key));
    own.set(key, fn);
  }
  return own;
}

/**
 * The fields the two switches (`signingSurfacePolicy`) take off the endpoints while they are off, named here rather than
 * computed, so a prune that drops any other field turns the pins red (the passkey reads of auth, core's node signing).
 */
const SWITCHED_OFF = [
  'Mutation.requestNodeSignature', 'Mutation.withdrawSigningRequest',
  'Node.signatureStatus', 'Node.signingRequests', 'Node.signingRequestsPage',
  'NodeSignature.signer',
  'Query.myPasskeys', 'Query.myPasskeysPage', 'Query.signingRequest',
  'SigningRequest.ceremonyUrl', 'SigningRequest.endedAt', 'SigningRequest.namedSigner', 'SigningRequest.nodeUrn',
  'SigningRequest.requestedBy', 'SigningRequest.signature', 'SigningRequest.state',
].sort(byKey);

/** The fields of the two modules' own maps that this deployment's switches (`signingSurfacePolicy`) take off their endpoints. */
function switchedOff(): string[] {
  return MEMORY_ONLY_MODULES.flatMap(({ graphql }) => {
    if (!graphql) return [];
    const kept = new Set(entries(pruneForDeployment({ typeDefs: graphql.typeDefs, resolvers: graphql.resolvers as Fields }).resolvers).map(([key]) => key));
    return entries(graphql.resolvers).map(([key]) => key).filter((key) => !kept.has(key));
  }).sort(byKey);
}

describe('#9492 the memory-only resolver map', () => {
  it('is exactly what the two memory-only endpoints serve, every type and field, each with its endpoint\'s function', () => {
    const endpoints = moduleEndpoints(MEMORY_ONLY_MODULES);
    expect(endpoints.map((e) => e.path)).toEqual(['/auth/v1/graphql', '/core/v1/graphql']);
    const served = new Set<string>();
    for (const { path, resolvers: of } of endpoints) {
      for (const [key, fn] of entries(of)) {
        expect(at(map, key), `${key} (${path})`).toBe(fn);
        served.add(key);
      }
    }
    expect(entries(map).map(([key]) => key)).toEqual([...served].sort(byKey));
    // Not only the roots: the type fields and the scalar are here too (Node.revision is one a moved test calls).
    for (const key of ['Query.memory', 'Mutation.createMemory', 'Mutation.createNode', 'Node.revision', 'Node.content', 'DateTime']) {
      expect(served, key).toContain(key);
    }
  });

  it('is auth\'s and core\'s own maps, less only the passkey and signing fields the switches turn off, and nothing above core', () => {
    // The map is built when it is imported, under the test environment: both switches are off there, and must be, or this
    // pin would describe another deployment.
    // The map cannot be rebuilt after import, so a shell or CI that turns signing on fails here (#9677): say so.
    expect(
      signingSurfacePolicy(),
      'PASSKEY_SIGNING_ENABLED is set in this environment (registration follows it), and the memory-only map is built at import time with both off: unset PASSKEY_SIGNING_ENABLED and PASSKEY_REGISTRATION_ENABLED to run this test',
    ).toEqual({ signing: false, registration: false });
    const own = ownEntries();
    // The type is the two maps whole; the value lacks exactly what the switches take off the endpoints (the passkey and
    // signing fields, off unless PASSKEY_SIGNING_ENABLED says otherwise). Calling one throws a TypeError; no moved test does.
    const missing = [...own.keys()].filter((key) => at(map, key) === undefined).sort(byKey);
    expect(missing).toEqual(SWITCHED_OFF);
    for (const [key, fn] of entries(map)) {
      expect(own.has(key), `${key} is in neither auth's nor core's own map, nor shared's scalar`).toBe(true);
      expect(fn, key).toBe(own.get(key));
    }
    // The composed map has the root fields of the modules above; this one has none of them.
    const above = entries(composed).filter(([key]) => /^(Query|Mutation)\./.test(key) && !own.has(key));
    expect(above.length).toBeGreaterThan(0);
    for (const [key] of above) expect(at(map, key), key).toBeUndefined();
  });

  describe('the switches', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('off, stubbed so whatever the shell says: the prune takes exactly the passkey and signing fields', () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
      expect(switchedOff()).toEqual(SWITCHED_OFF);
      const joined = joinEndpointResolvers(moduleEndpoints(MEMORY_ONLY_MODULES));
      const missing = [...ownEntries().keys()].filter((key) => at(joined, key) === undefined).sort(byKey);
      expect(missing).toEqual(SWITCHED_OFF);
    });

    it('both on: the endpoints serve every field of the two maps, so the type and the value agree in full', () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
      vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
      expect(switchedOff()).toEqual([]);
      const joined = joinEndpointResolvers(moduleEndpoints(MEMORY_ONLY_MODULES));
      const own = ownEntries();
      expect(entries(joined).map(([key]) => key)).toEqual([...own.keys()].sort(byKey));
      for (const [key, fn] of entries(joined)) expect(fn, key).toBe(own.get(key));
    });
  });

  it('holds, for every field, the function the composed map serves: a moved test runs the code it ran before', () => {
    // The metadata guard of #8700 wraps once (core's own map is already guarded); `unguardedResolver` reads through a wrap
    // the composed map would add, so a function a module above core put in core's place is told apart from a guard.
    const differs: string[] = [];
    for (const [key, fn] of entries(map)) {
      const there = at(composed, key);
      expect(there, `${key} is not in the composed map`).toBeDefined();
      if (there !== fn && unguardedResolver(there) !== unguardedResolver(fn)) differs.push(key);
    }
    expect(differs).toEqual([]);
  });

  describe('joinEndpointResolvers', () => {
    const f = () => 1;
    const g = () => 2;
    const scalar = (name: string) => new GraphQLScalarType({ name });

    it('joins a type both endpoints carry when each field has one function, and throws when a field has two', () => {
      expect(joinEndpointResolvers([{ path: '/a', resolvers: { User: { id: f } } }, { path: '/b', resolvers: { User: { id: f }, Query: { me: g } } }])).toEqual({ User: { id: f }, Query: { me: g } });
      expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { User: { id: f } } }, { path: '/b', resolvers: { User: { id: g } } }])).toThrow('memory-only resolvers: User.id has another function at /b');
    });

    it('takes a scalar that is one instance on both endpoints, and throws on two instances', () => {
      const dateTime = scalar('DateTime');
      expect(joinEndpointResolvers([{ path: '/a', resolvers: { DateTime: dateTime } }, { path: '/b', resolvers: { DateTime: dateTime } }]).DateTime).toBe(dateTime);
      expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { DateTime: dateTime } }, { path: '/b', resolvers: { DateTime: scalar('DateTime') } }])).toThrow('memory-only resolvers: the scalar DateTime is another instance at /b');
    });

    it('refuses a type that is neither a scalar nor a plain field map, and one that is a scalar on one endpoint and a map on the other', () => {
      for (const odd of [Object.create(null), new (class Fields {})(), null, 'x']) {
        expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { User: odd } }])).toThrow('memory-only resolvers: User at /a is neither a scalar nor a plain field map');
      }
      expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { DateTime: scalar('DateTime') } }, { path: '/b', resolvers: { DateTime: { serialize: f } } }])).toThrow('memory-only resolvers: DateTime is a scalar and a field map at /b');
      expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { DateTime: { serialize: f } } }, { path: '/b', resolvers: { DateTime: scalar('DateTime') } }])).toThrow('memory-only resolvers: DateTime is a scalar and a field map at /b');
    });
  });
});
