/**
 * #1880 (S3): the closed table against the real schema, so a rename or a new door cannot slip past it. Its tools are held
 * against a running server's own list in `test/workerCredentialAccepted1880.test.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSchema, getNamedType, isInputObjectType, type GraphQLInputType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { typeDefs } from './api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from './mcp/server.js';
import { MCP_SURFACE_PRINCIPALS } from '../shared/test/mcpSurfacePrincipals.js';
import type { AuthContext } from '../modules/auth/middleware/auth.js';
import { judge, WORKER_CREDENTIAL_SURFACE, workerCredentialToolRefusal } from './workerCredentialSurface.js';

const schema = buildSchema(typeDefs);
const roots = { query: schema.getQueryType()!.getFields(), mutation: schema.getMutationType()!.getFields() };
const table = WORKER_CREDENTIAL_SURFACE as Record<'query' | 'mutation' | 'tool', Record<string, { own?: string }>>;

/**
 * #7701 item 6 (F6): an argument that names a session, by its last name: `session`, `sessions`, or any name ending in
 * `SessionId(s)`, `SessionRef(s)` or `SessionUrn(s)` (`actingSessionId`, `sessionIds`). Not a flag or a number about
 * sessions (`closeSessionWhenDone`, `sessionEndGraceMinutes`).
 */
const NAMES_A_SESSION = /session(s|Id|Ids|Ref|Refs|Urn|Urns)?$/i;
const namesASession = (path: string) => NAMES_A_SESSION.test(path.split('.').pop()!);

/** Every argument path of a field, input objects opened. */
const paths = (args: ReadonlyArray<{ name: string; type: GraphQLInputType }>, prefix = '', depth = 0): string[] =>
  args.flatMap(({ name, type }) => {
    const named = getNamedType(type);
    return [prefix + name, ...(isInputObjectType(named) && depth < 4 ? paths(Object.values(named.getFields()), `${prefix}${name}.`, depth + 1) : [])];
  });

describe('#1880 S3: the closed table', () => {
  it('names only doors that exist', () => {
    for (const kind of ['query', 'mutation'] as const) {
      expect(Object.keys(table[kind]).filter((f) => !f.startsWith('__') && !(f in roots[kind])), kind).toEqual([]);
    }
  });

  it('holds every mutation that takes an instruction claim (cor:dmo:050:12)', () => {
    const instructed = Object.values(roots.mutation).filter((f) => f.args.some((x) => x.name === 'instruction')).map((f) => f.name);
    expect(instructed.length).toBeGreaterThan(50);
    expect(instructed.filter((f) => !(f in table.mutation))).toEqual([]);
  });

  it('holds none of a person\'s acts', () => {
    const never = [
      'createUserApiKey', 'revokeUserApiKey', 'createAppKey', 'regenerateAppKey', 'grantAppKeyScope', 'createGrant', 'updateMemory', 'transferMemoryOwnership',
      'createMemoryShare', 'updateMemoryShareRole', 'deleteMemoryShare', 'addMemoryMember', 'updateMemoryMemberRole', 'removeMemoryMember',
      'addOrgMember', 'updateOrgMember', 'removeOrgMember', 'updateUserRoles', 'createSecret', 'updateSecret', 'deleteSecret', 'revealSecret', 'issueSecretReadClient',
      'startImpersonation', 'mergeUsers', 'deleteUser', 'startSession', 'resumeSession', 'createResumeClaim', 'reissueSessionCredential', 'redeemRelaunchGrant', 'answerQuestion', 'updateMyProfile', 'rotateAgentWebhook',
    ];
    expect(never.filter((f) => !(f in roots.mutation))).toEqual([]);
    expect(never.filter((f) => f in table.mutation)).toEqual([]);
  });

  it('judges every argument of a listed door that names the caller\'s session', () => {
    const reads = ['teamWorkItems.sessionRef']; // a filter over the team's recorded work, not who is calling
    const open: string[] = [];
    for (const kind of ['query', 'mutation'] as const) {
      for (const [name, rule] of Object.entries(table[kind])) {
        for (const path of name.startsWith('__') ? [] : paths(roots[kind][name].args)) {
          if (namesASession(path) && rule.own !== path) open.push(`${name}.${path}`);
        }
      }
    }
    expect(open).toEqual(reads);
  });

  it('the sweep knows a session argument by any of its names, and a flag about sessions is none (#7701 item 6)', () => {
    for (const name of ['session', 'sessionId', 'sessionRef', 'actingSessionId', 'sessionIds', 'input.targetSessionRef', 'sessions', 'sessionUrn']) expect(namesASession(name), name).toBe(true);
    for (const name of ['closeSessionWhenDone', 'sessionEndGraceMinutes', 'sessionCount', 'input.sessionType']) expect(namesASession(name), name).toBe(false);
  });

  it('judges every argument of a listed tool that names the caller\'s session, on the tools a server lists (#7701 item 6)', async () => {
    const server = createMcpServerInstance(MCP_SURFACE_PRINCIPALS.user as unknown as AuthContext, () => undefined, { kind: 'multi-app' });
    const client = new Client({ name: 'surface-7701', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    await client.close();
    await server.close();
    type Schema = { properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[]; allOf?: Schema[] };
    // A union, a nullable or an intersection is opened too (blind P3 at 98212232), and an array's items wherever they sit, in a
    // union's branch or in another array (blind delta P3 at 56e69703); a `$ref` would hide a path, so none may appear.
    const branches = (schema: Schema): Schema[] => [schema, ...[...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? []), ...(schema.items ? [schema.items] : [])].flatMap(branches)];
    const walk = (schema: Schema | undefined, prefix = ''): string[] => [...new Set((schema ? branches(schema) : []).flatMap((branch) =>
      Object.entries(branch.properties ?? {}).flatMap(([key, value]) => [prefix + key, ...walk(value, `${prefix}${key}.`)])))];
    expect(walk({ properties: {
      a: { anyOf: [{ properties: { actingSessionId: {} } }, {}] },
      b: { items: { oneOf: [{ properties: { sessionRef: {} } }] } },
      c: { anyOf: [{ items: { properties: { sessionIds: {} } } }, {}] },
      d: { items: { items: { properties: { sessionUrn: {} } } } },
    } })).toEqual(['a', 'a.actingSessionId', 'b', 'b.sessionRef', 'c', 'c.sessionIds', 'd', 'd.sessionUrn']);
    const listed = tools.filter((tool) => Object.hasOwn(table.tool, tool.name));
    expect(listed.filter((tool) => JSON.stringify(tool.inputSchema).includes('"$ref"')).map((tool) => tool.name)).toEqual([]);
    expect(listed.map((tool) => tool.name).sort()).toEqual(Object.keys(table.tool).sort());
    const open = listed.flatMap((tool) => walk(tool.inputSchema as Schema)
      // `session` is judged on every tool (workerCredentialToolRefusal); a rule's `own` is judged by its rule.
      .filter((path) => namesASession(path) && path !== 'session' && table.tool[tool.name]!.own !== path)
      .map((path) => `${tool.name}.${path}`));
    expect(open).toEqual([]);
  });

  it('judges the session argument on a listed tool', () => {
    const auth = { workerCredential: { id: 'c', sessionId: 'own', workerId: 'w' } };
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', { session: 'own' })).toBeNull();
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', {})).toBeNull();
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', { session: 'other' })?.content[0].text).toContain('[worker_credential_other_session]');
  });

  it('leaves every other caller alone', () => {
    expect(workerCredentialToolRefusal({ workerCredential: null }, 'amalit_start_session', {})).toBeNull();
  });

  it('keeps `required` to the rule\'s own argument, never MCP\'s session (#7701 item 5, F7)', () => {
    const rule = { own: 'sessionId', required: true } as const;
    // The rule's own argument left out: refused, as `required` says.
    expect(judge(rule, {}, 'own')).toEqual({ kind: 'argument', argument: 'sessionId' });
    // MCP's `session` left out on the same rule: the credential's own, not a required argument carried over.
    expect(judge(rule, { sessionId: 'own' }, 'own', { path: 'session', required: false })).toBeNull();
  });

  it('never reads a path through a list as absent (#7701 item 5, F7)', () => {
    const own = { own: 'input.items.sessionId' };
    expect(judge(own, { input: { items: [{ sessionId: 'other' }] } }, 'own')).toEqual({ kind: 'argument', argument: 'input.items.sessionId' });
    expect(judge(own, { input: { items: [] } }, 'own')).toEqual({ kind: 'argument', argument: 'input.items.sessionId' });
    expect(judge(own, { input: { items: null } }, 'own')).toBeNull(); // absent, as before
    const refuse = { refuse: ['input.items.runAsSelf'] };
    expect(judge(refuse, { input: { items: [{ runAsSelf: true }] } }, 'own')).toEqual({ kind: 'argument', argument: 'input.items.runAsSelf' });
    expect(judge(refuse, { input: {} }, 'own')).toBeNull();
  });
});

/**
 * #7701 item 7 (from F1): the HTTP routes that resolve a presented credential, a worker session's included. Each is safe
 * today: `/graphql` and `/mcp` have the table, `GET /graphql/schema` returns only the schema text, `POST
 * /sessions/:id/outcome` is limited to the credential's own session, `POST /reload` refuses it (no platform role), and `GET
 * /core/v1/graph/memories/:id` reads through the shared memory gate as `memoryNodes` does (#8912). A
 * new route that resolves a credential fails here until someone decides what a worker's credential may do there.
 */
describe('#7701 item 7: the routes that resolve a credential', () => {
  const SRC = join(import.meta.dirname, '..');
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' || e.name === 'generated' ? [] : sources(path);
    return /\.ts$/.test(e.name) && !/\.(test|fixture)\.ts$/.test(e.name) ? [path] : [];
  });
  const CALL = /\b(resolveCredentialContextWithStatus|resolveAuthContextWithStatus|resolveAuthContext)\(/g;
  /** Where each call sits: in a file that registers routes (server.ts, and the frame files #6899 PR 2 moved the GraphQL
   * route into) the route it serves (the nearest route registration above it), elsewhere its function. */
  const ROUTE_FILES = new Set(['composition/server.ts', 'composition/frame/graphqlEndpoint.ts', 'composition/frame/requestFrame.ts', 'composition/frame/faultTail.ts']);
  const doors = () => sources(SRC).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const rel = file.slice(SRC.length + 1);
    // Only a declaration is left out (blind P3 at 98212232): a call after `{` (`=> { resolveAuthContext(req) }`) is a door.
    return [...text.matchAll(CALL)].filter((m) => !/\bfunction\s*$/.test(text.slice(Math.max(0, m.index! - 30), m.index))).map((m) => {
      const before = text.slice(0, m.index);
      if (ROUTE_FILES.has(rel)) {
        const route = [...before.matchAll(/app\.(get|post|use|all|put|delete)\(\s*([^,]+),/g)].pop();
        return `${rel} ${route![1]} ${route![2]!.trim()}`;
      }
      const fn = [...before.matchAll(/(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*async)/g)].pop();
      return `${rel} ${fn?.[1] ?? fn?.[2] ?? '?'}`;
    });
  }).sort();

  it('are called by their own names (an alias would hide a call from the list below)', () => {
    const aliased = sources(SRC).filter((file) => /\b(resolveCredentialContextWithStatus|resolveAuthContextWithStatus|resolveAuthContext)\s+as\b/.test(readFileSync(file, 'utf8')));
    expect(aliased.map((file) => file.slice(SRC.length + 1))).toEqual([]);
  });

  it('are the known ones', () => {
    expect(doors()).toEqual([
      // /mcp: a bound session's request, the sessionless mode, and the initialize that opens a session.
      // GET /graphql/schema and /graphql: moved, unchanged, from server.ts to the frame (#6899 PR 2, #7992).
      'composition/frame/graphqlEndpoint.ts get `${path}/schema`',
      'composition/frame/graphqlEndpoint.ts use path', // /graphql
      // The credential step of sessionless serving, one function for the full server and the memory-only server (#6899 PR 5).
      'composition/mcp/sessionlessServing.ts authenticateSessionlessCredential',
      'composition/mcp/transportRegistry.ts authenticateBoundMcpSession',
      'composition/mcp/transportRegistry.ts openOrRejectMcpSession',
      'composition/server.ts post \'/reload\'',
      'composition/server.ts post \'/sessions/:id/outcome\'',
      // GET /core/v1/graph/memories/:memoryId (amalit-server#8912): reads as `memoryNodes` does, through the shared gate.
      'modules/core/api/graphViewRoute.ts mountGraphViewRoute',
      // The credential step and then the session binding, for the transports above (no route of their own).
      'modules/platform/lib/requestSessionBinding.ts resolveAuthContext',
      'modules/platform/lib/requestSessionBinding.ts resolveAuthContextWithStatus',
    ]);
  });
});
