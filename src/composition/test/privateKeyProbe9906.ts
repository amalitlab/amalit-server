/**
 * amalit-server#9906 (condition 7): the probe of every read surface, for the tests of the private-memory key.
 *
 * It runs every `Query` field of the GraphQL schema and every registered MCP tool as one caller, with the reference of a private
 * memory given to every argument that can take one, and with the reference of a memory that never existed given the same way. Two
 * questions come out per surface: does the answer's DATA hold anything of the private memory (its ids, its content, the node's name,
 * the memory's own URN and name; an echo of what the caller sent does not count), and is the answer the same as for the memory that
 * never existed (codes, messages and shapes, counts and totals included). The surfaces come from the live schema and the live tool
 * list, so a surface added later is probed with no edit here.
 *
 * The probe gives string arguments only: a surface that needs a handle from a previous answer (a cursor, a created id) is judged at its
 * first call.
 */
import {
  buildSchema, defaultFieldResolver, graphql, isEnumType, isInputObjectType, isInterfaceType, isListType, isNonNullType, isObjectType, isScalarType, isUnionType, getNamedType,
  type GraphQLObjectType, type GraphQLType,
} from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { createDbAppAgent } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { testableOf } from '../mcp/testableTools.js';
import { APP_PRIVATE_READ_KEY_PREFIX, hashAppKey, type AuthContext } from '../../modules/auth/middleware/auth.js';

export interface PrivateWorld {
  ownerId: string; appId: string; agentId: string;
  privateId: string; privateUrn: string; privateName: string; nodeId: string;
  userCtx: Record<string, unknown>;
}
export const CONTENT = 'content9906';
export const NODE_LOC = 'locprobe9906';
export const NODE_NAME = 'nameprobe9906';

/** A user-owned App, its owner, and the owner's private memory made in the App with one node. The owner is the App's only member. */
export async function buildPrivateWorld(handle = 'own9906'): Promise<PrivateWorld> {
  const owner = await db.user.create({ data: { handle } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: `${handle}:agent`, ownerUserId: owner.id } });
  const app = await db.app.create({ data: { id: generateId(), name: 'app', urn: `${handle}:app`, ownerUserId: owner.id } });
  await createDbAppAgent(db, app.id, agent.id);
  const userCtx = { workerCredential: null, db, userId: owner.id, roles: [] };
  const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const priv = await M.createMemoryInApp(null, { appRef: app.id, agentRef: agent.id, memoryClass: 'private' }, userCtx);
  const node = await db.node.create({ data: { id: generateId(), memoryId: priv.id, loc: NODE_LOC, name: NODE_NAME, content: CONTENT } });
  return { ownerId: owner.id, appId: app.id, agentId: agent.id, privateId: priv.id, privateUrn: priv.urn, privateName: priv.name, nodeId: node.id, userCtx };
}

type Vals = { id: string; urn: string; node: string; nodeId: string; loc: string };
const valuesOf = (w: PrivateWorld): Vals => ({ id: w.privateId, urn: `hrn:mem:${w.privateUrn}`, node: `hrn:node:${w.privateUrn}:${NODE_LOC}`, nodeId: w.nodeId, loc: NODE_LOC });
const ghostsOf = (w: PrivateWorld): Vals => ({ id: generateId(), urn: `hrn:mem:${w.privateUrn}-ghost`, node: `hrn:node:${w.privateUrn}-ghost:${NODE_LOC}`, nodeId: generateId(), loc: NODE_LOC });

const schema = buildSchema(typeDefs as unknown as string);
const fieldResolver = (p: unknown, a: unknown, c: unknown, i: { parentType: { name: string }; fieldName: string }) => {
  const fn = (resolvers as unknown as Record<string, Record<string, (...x: unknown[]) => unknown>>)[i.parentType.name]?.[i.fieldName];
  return typeof fn === 'function' ? fn(p, a, c, i) : defaultFieldResolver(p, a as never, c, i as never);
};

/** The `Query` fields of the live schema. */
export const queryFields = (): string[] => Object.keys(schema.getQueryType()!.getFields()).sort();
/** The `Mutation` fields of the live schema. */
export const mutationFields = (): string[] => Object.keys(schema.getMutationType()!.getFields()).sort();

function valueFor(t: GraphQLType, v: string, w: PrivateWorld, depth = 0, name = ''): unknown {
  if (/^app(Ref|Id|Urn)?$/i.test(name)) return w.appId;
  if (/^agent(Ref|Id|Urn)?$/i.test(name)) return w.agentId;
  if (/^(user|owner)(Ref|Id|Handle)?$/i.test(name)) return w.ownerId;
  if (isNonNullType(t)) return valueFor(t.ofType, v, w, depth, name);
  if (isListType(t)) return [valueFor(t.ofType, v, w, depth, name)];
  if (isEnumType(t)) return t.getValues()[0]!.name;
  if (isScalarType(t)) {
    if (t.name === 'Int' || t.name === 'Float') return 1;
    if (t.name === 'Boolean') return true;
    if (t.name === 'ID' || t.name === 'String') return v;
    return /Date|Time/.test(t.name) ? '2027-01-01T00:00:00.000Z' : {};
  }
  if (isInputObjectType(t)) {
    if (depth > 2) return {};
    const o: Record<string, unknown> = {};
    for (const f of Object.values(t.getFields())) {
      if (isNonNullType(f.type) || /ref|urn|id|memory|query|text|loc|name|search|node/i.test(f.name)) o[f.name] = valueFor(f.type, v, w, depth + 1, f.name);
    }
    return o;
  }
  return null;
}
function selection(t: GraphQLType, depth: number): string {
  const n = getNamedType(t);
  if (isScalarType(n) || isEnumType(n)) return '';
  if (isUnionType(n) || !(isObjectType(n) || isInterfaceType(n))) return '{ __typename }';
  const parts: string[] = [];
  let scalars = 0;
  for (const f of Object.values((n as GraphQLObjectType).getFields())) {
    if (f.args.some((a) => isNonNullType(a.type))) continue;
    const named = getNamedType(f.type);
    if (isScalarType(named) || isEnumType(named)) { if (scalars++ < 30) parts.push(f.name); }
    else if (depth > 0) { const s = selection(f.type, depth - 1); if (s && parts.length < 60) parts.push(`${f.name} ${s}`); }
  }
  return `{ __typename ${parts.join(' ')} }`;
}
const ISO = /\d{4}-\d\d-\d\dT[\d:.]+Z|Request id: [0-9a-f-]{36}/g;

export interface SurfaceAnswer { surface: string; leaked: string[]; differs: string[]; }

async function graphqlOnce(field: string, w: PrivateWorld, v: string, ctx: unknown): Promise<string> {
  const f = schema.getQueryType()!.getFields()[field]!;
  const vars: Record<string, unknown> = {}; const defs: string[] = []; const use: string[] = [];
  f.args.forEach((a, i) => {
    if (isNonNullType(a.type) || /ref|urn|id|memory|query|text|loc|name|search|node|first|limit/i.test(a.name)) {
      defs.push(`$a${i}: ${a.type}`); use.push(`${a.name}: $a${i}`); vars[`a${i}`] = valueFor(a.type, v, w, 0, a.name);
    }
  });
  const source = `query Q${defs.length ? `(${defs.join(', ')})` : ''} { ${field}${use.length ? `(${use.join(', ')})` : ''} ${selection(f.type, 2)} }`;
  const r = await graphql({ schema, source, variableValues: vars, contextValue: ctx, fieldResolver: fieldResolver as never });
  return JSON.stringify({ data: r.data, errors: r.errors?.map((e) => [e.message, e.extensions?.code]) });
}

function judge(w: PrivateWorld, vals: Vals, ghosts: Vals, asked: Record<string, string>, ghostAsked: Record<string, string>): { leaked: string[]; differs: string[] } {
  const leaked: string[] = []; const differs: string[] = [];
  for (const k of Object.keys(vals) as Array<keyof Vals>) {
    // what the caller sent is its own: strip it (longest first) and judge what is left
    const sent = [...Object.values(vals), NODE_NAME].sort((a, b) => b.length - a.length);
    const markers = [w.privateId, w.nodeId, CONTENT, NODE_NAME, w.privateUrn, w.privateName].filter(Boolean);
    let data = ''; try { data = JSON.stringify(JSON.parse(asked[k]!).data ?? null); } catch { data = asked[k]!; }
    for (const s of sent) data = data.replaceAll(s, '');
    if (markers.some((m) => data.includes(m))) leaked.push(k);
    const back = (t: string) => t.replaceAll(ghosts[k], vals[k]).replaceAll(`${w.privateUrn}-ghost`, w.privateUrn).replace(ISO, 'T');
    if (back(ghostAsked[k]!) !== asked[k]!.replace(ISO, 'T')) differs.push(k);
  }
  return { leaked, differs };
}

/** Every `Query` field, as `ctx`. */
export async function probeGraphql(w: PrivateWorld, ctx: unknown, only?: readonly string[]): Promise<SurfaceAnswer[]> {
  const vals = valuesOf(w), ghosts = ghostsOf(w);
  const out: SurfaceAnswer[] = [];
  for (const field of only ?? queryFields()) {
    const asked: Record<string, string> = {}, ghostAsked: Record<string, string> = {};
    for (const k of Object.keys(vals) as Array<keyof Vals>) {
      asked[k] = await graphqlOnce(field, w, vals[k], ctx).catch((e) => `THROW ${String(e).slice(0, 100)}`);
      ghostAsked[k] = await graphqlOnce(field, w, ghosts[k], ctx).catch((e) => `THROW ${String(e).slice(0, 100)}`);
    }
    out.push({ surface: `Query.${field}`, ...judge(w, vals, ghosts, asked, ghostAsked) });
  }
  return out;
}

/** The registered MCP tools. Reads the SDK's registry: the one coupling, as `testableTools.ts` has. */
export function mcpTools(auth: AuthContext): Record<string, { inputSchema?: { shape?: Record<string, unknown> } }> {
  return (createMcpServerInstance(auth, () => undefined, null) as unknown as { _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }> })._registeredTools;
}
export const mcpToolNames = (auth: AuthContext): string[] => Object.keys(mcpTools(auth)).sort();

function mcpArgs(shape: Record<string, unknown>, w: PrivateWorld, v: Vals, kind: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const p of Object.keys(shape)) {
    const l = p.toLowerCase();
    const x = /^paths$/.test(l) ? [v.loc] : /^(parent|current)$/.test(l) ? v.node : /memoryurn|memory_urn|memoryref/.test(l) ? v.urn : /urn|uri/.test(l) ? (kind === 'urn' ? v.urn : v.node) : /nodeid/.test(l) ? v.nodeId
      : /^id$|ref/.test(l) ? (kind === 'id' ? v.id : v.node) : /query|text|term|pattern|q$/.test(l) ? v.loc : /memory/.test(l) ? v.urn.replace('hrn:mem:', '')
      : /loc|path/.test(l) ? v.loc : /name|title/.test(l) ? NODE_NAME : /app/.test(l) ? w.appId : undefined;
    if (x !== undefined) args[p] = x;
  }
  return args;
}

/** Every registered MCP tool, as `auth`, with the tools in `only` alone when given. */
export async function probeMcp(w: PrivateWorld, auth: AuthContext, only?: readonly string[]): Promise<SurfaceAnswer[]> {
  const vals = valuesOf(w), ghosts = ghostsOf(w);
  const tools = mcpTools(auth);
  const out: SurfaceAnswer[] = [];
  for (const name of only ?? Object.keys(tools).sort()) {
    const shape = tools[name]?.inputSchema?.shape ?? {};
    const asked: Record<string, string> = {}, ghostAsked: Record<string, string> = {};
    for (const [k, kind] of [['urn', 'urn'], ['node', 'node'], ['id', 'id'], ['nodeId', 'node'], ['loc', 'node']] as const) {
      const call = async (v: Vals) => testableOf(createMcpServerInstance(auth, () => undefined, null)).callToolText(name, mcpArgs(shape, w, v, kind)).catch((e) => `THROW ${String(e).slice(0, 100)}`);
      asked[k] = await call(vals); ghostAsked[k] = await call(ghosts);
    }
    out.push({ surface: `MCP.${name}`, ...judge(w, vals, ghosts, asked, ghostAsked) });
  }
  return out;
}

export interface ReadKey { id: string; raw: string; ctx: Record<string, unknown>; auth: Record<string, unknown> }
/** The test helper that makes a key of the flavour (the creation door is slice C). `over` changes the row. */
export async function makeReadKey(w: PrivateWorld, over: { createdBy?: string | null; readsPrivateMemory?: boolean; prefix?: string } = {}): Promise<ReadKey> {
  const raw = `${over.prefix ?? APP_PRIVATE_READ_KEY_PREFIX}${generateId()}`;
  const row = await db.appKey.create({
    data: {
      appId: w.appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4),
      createdBy: over.createdBy === undefined ? w.ownerId : over.createdBy, readsPrivateMemory: over.readsPrivateMemory ?? true,
    },
  });
  const ro = (over.readsPrivateMemory ?? true) ? { readOnlyKey: true as const } : {};
  return {
    id: row.id, raw,
    ctx: { workerCredential: null, db, appId: w.appId, appKeyId: row.id, roles: ['READER'], ...ro },
    auth: { workerCredential: null, appId: w.appId, appKeyId: row.id, roles: ['READER'], clientId: `app:${w.appId}`, ...ro },
  };
}
