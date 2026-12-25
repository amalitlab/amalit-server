/**
 * #8389 (split from #8370; spec FIT cor:acl:140:01, GRANT_TERMS_INVALID): a grant's `maxUses` is a Postgres `Int`, so a count above
 * 2147483647 is refused typed, `GRANT_TERMS_INVALID` / `MAX_USES_TOO_LARGE`, before any write, with a fixed text that names the ruled
 * bound and no submitted value. On main the MCP door's zod shape (`z.number().int()`) had no upper bound, so 2147483648 reached the
 * column and failed untyped.
 *
 * Every surface that takes `maxUses` is pinned here:
 *  - MCP `amalit_create_grant` (the tool shape, then the shared writer);
 *  - GraphQL `createGrant` (unchanged: its `Int` scalar refuses the value earlier, as a validation error);
 *  - the run tool `amalit_create_grant` (its own SafeInteger check let 2147483648 through to the writer);
 *  - the install-request door (reaches the same writer, so the request is skipped as TERMS_INVALID): pinned as (23) in
 *    lib/grants/installGrantRequests4175.test.ts, where the install fixtures live;
 *  - the platform-action seeds (`actions.ts`, constants, not caller input: not an input door).
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, type AuthContext } from '../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { createPendingGrant, GrantCreateRefusal, MAX_GRANT_USES_TEXT } from '../lib/grants/create.js';
import { SHAPE_CREATE_GRANT } from './grantTools.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../lib/grants/grantFixtures3668.js';
import { runContext } from '../jobs/appRunDeps.js';
import { amalitCreateGrant } from '../../../composition/lib/runner/tools/index.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MAX_INT = 2147483647;
const TOO_LARGE = MAX_INT + 1;

let http: Server;
let base: string;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
let pubNode: string;
let managerId: string;
let managerKey: string;
let holderWorkerId: string;

const rows = () => db.$queryRawUnsafe<any[]>('SELECT * FROM grants');
const grantInput = (over: Record<string, unknown> = {}) => ({
  action: 'schedule.create', values: { entryNode: pubNode }, holderKind: 'WORKER', holderRef: holderWorkerId, reason: 'nightly digest', ...over,
});

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [pubNode] = await seedReadableNodes(w.orgId);
  await upsertPlatformActions(db);
  managerId = w.user2Id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  holderWorkerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'p', slug: `p-${generateId().slice(0, 6)}` } })).id;
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: managerId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  managerKey = k;
});

const mcp = async (over: Record<string, unknown>) => {
  const auth = { userId: managerId, roles: ['READER'], clientId: `user:${managerId}`, appId: w.appId, organizationId: w.orgId } as AuthContext;
  const s = createTestableMcpServer(auth, { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
  // callToolText gives the text only: a refusal is `[code] message`, a created grant is its JSON.
  const text = await s.callToolText('amalit_create_grant', { app: w.appId, ...grantInput(over) });
  return { text, isError: text.startsWith('[') };
};

describe('MCP amalit_create_grant', () => {
  it('maxUses 2147483648 answers [grant_terms_invalid] with the fixed too-large text, names no submitted value, writes no row', async () => {
    const r = await mcp({ maxUses: TOO_LARGE });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[grant_terms_invalid\] /);
    expect(r.text).toContain('at most 2,147,483,647');
    expect(r.text).not.toContain(String(TOO_LARGE));
    expect(await rows()).toHaveLength(0);
  });

  it('a count far above the bound (a safe integer) is the same refusal, and the same text', async () => {
    const a = await mcp({ maxUses: TOO_LARGE });
    const b = await mcp({ maxUses: Number.MAX_SAFE_INTEGER });
    expect(b).toEqual(a);
    expect(b.text).not.toContain(String(Number.MAX_SAFE_INTEGER));
    expect(await rows()).toHaveLength(0);
  });

  it('maxUses 2147483647 still passes the bound and is stored', async () => {
    const r = await mcp({ maxUses: MAX_INT });
    expect(r.isError, r.text).toBe(false);
    expect((await rows())[0]).toMatchObject({ max_uses: MAX_INT });
  });
});

describe('the shared writer', () => {
  it('createPendingGrant refuses GRANT_TERMS_INVALID with detail MAX_USES_TOO_LARGE, and the refusal text carries no number but the bound', async () => {
    const err = await db.$transaction((tx) => createPendingGrant(tx as never, {
      canReadMemory: async () => true, appId: w.appId, requester: { userId: managerId, workerId: null, sessionId: null },
      holder: { kind: 'worker', id: holderWorkerId }, heldAgentAnchor: null,
      action: 'schedule.create', values: { entryNode: pubNode }, maxUses: TOO_LARGE, reason: 'r',
    })).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(GrantCreateRefusal);
    expect(err).toMatchObject({ code: 'GRANT_TERMS_INVALID', detail: 'MAX_USES_TOO_LARGE' });
    expect((err as Error).message.replace('2,147,483,647', '')).not.toMatch(/\d/);
    // #8416: the three descriptions of `maxUses` state this refusal's bound and its code, as the writer emits them.
    const refusal = err as GrantCreateRefusal;
    expect(refusal.message).toContain(MAX_GRANT_USES_TEXT);
    for (const text of [SHAPE_CREATE_GRANT.maxUses.description!, amalitCreateGrant.description + JSON.stringify(amalitCreateGrant.inputSchema), typeDefs]) {
      expect(text).toContain(MAX_GRANT_USES_TEXT);
      expect(text).toContain(`${refusal.code} / ${refusal.detail}`);
    }
    expect(await rows()).toHaveLength(0);
  });
});

describe('GraphQL createGrant (unchanged)', () => {
  const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id maxUses}}';
  const gql = async (maxUses: number) => (await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${managerKey}` },
    body: JSON.stringify({ query: CREATE, variables: { i: { ...grantInput({ maxUses }), appRef: w.appId } } }),
  })).json() as Promise<any>;

  it('2147483648 is refused by the Int scalar as a validation error, not by the writer, and nothing is stored', async () => {
    const r = await gql(TOO_LARGE);
    expect(r.data ?? null).toBeNull();
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].message).toMatch(/Invalid GraphQL variable input/);
    expect(r.errors[0].extensions?.code).not.toBe('GRANT_TERMS_INVALID');
    expect(await rows()).toHaveLength(0);
  });

  it('2147483647 is stored', async () => {
    const r = await gql(MAX_INT);
    expect(r.errors).toBeUndefined();
    expect(r.data.createGrant.maxUses).toBe(MAX_INT);
  });
});

describe('run tool amalit_create_grant', () => {
  const mintRun = () => db.appRun.create({ data: { id: generateId(), organizationId: w.orgId, appId: w.appId, agentId: w.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'x::m::flow:entry', status: 'RUNNING' } as never });
  const ask = async (maxUses: number) => {
    const run = await mintRun();
    return amalitCreateGrant.execute({ log: vi.fn(), db, run, principal: runContext(db, run) } as never,
      { action: 'schedule.create', values: { entryNode: pubNode }, reason: 'r', maxUses });
  };

  it('2147483648 is refused typed GRANT_TERMS_INVALID (not an untyped column failure), no row', async () => {
    const e = await ask(TOO_LARGE).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe('GRANT_TERMS_INVALID');
    expect((e as GraphQLError).message).not.toContain(String(TOO_LARGE));
    expect(await rows()).toHaveLength(0);
  });

  it('2147483647 is stored', async () => {
    await ask(MAX_INT);
    expect((await rows())[0]).toMatchObject({ max_uses: MAX_INT });
  });
});
