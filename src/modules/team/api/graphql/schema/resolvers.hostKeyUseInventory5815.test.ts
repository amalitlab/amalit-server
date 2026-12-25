/**
 * #5815 stage 1, the inventory (cor:agt:070:07: "every call counts as a use: reads included, and calls the platform refuses"):
 * every signing door a HOST KEY reaches (`resolvers.signing.ts`, `resolvers.grantSigning.ts`), each called through its
 * resolver with the key's own App context, as #5803's review required (valid enum values, a transport control below).
 * Each probe asserts what the door DID with the host key (written down per door, so a door that changes its answer fails
 * here and not silently) and then the use record cor:agt:070:07 requires: exactly one `host_key_uses` row for the host key,
 * none for a key that never held `host:operate`. The rows are read after the call returns, outside any transaction of it.
 *
 * Stop condition (Xabat's gate, Victor's FIT): a host key ADMITTED on a signing WRITE door is the specs engineer's to rule on.
 * The per-door outcome table below is that evidence, pinned.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, insertGrant, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { requestHostKeyUseStorage } from '../../../../../shared/lib/requestHostKeyUse.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { deploymentSchema } from '../../../../../composition/api/graphql/schema/deploymentSchema.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { GraphQLError } from 'graphql';
import { settleSigningFieldUse, signingFieldReadCall, signingWriteCall } from '../../../../core/api/graphql/schema/signingKeyUse5815.js';
import { signingFieldUsePlugin } from '../../../../core/api/graphql/signingFieldUsePlugin.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const NodeR = (resolvers as any).Node as Record<string, (n: any, a: unknown, c: Context) => Promise<any>>;
const SigningRequestR = (resolvers as any).SigningRequest as Record<string, (r: any, a: unknown, c: Context) => any>;
const GrantSigningRequestR = (resolvers as any).GrantSigningRequest as Record<string, (r: any, a: unknown, c: Context) => any>;
const GrantSigningSelectionR = (resolvers as any).GrantSigningSelection as Record<string, (r: any, a: unknown, c: Context) => any>;

/** One HTTP request's store, as `server.ts` opens it: a field parks its use only inside an operation that settles it (#7045). */
const inRequest = <T>(fn: () => Promise<T>, settles = true) => requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles }, fn);

let direct: ApolloServer<Context>;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  const schema = deploymentSchema();
  direct = new ApolloServer<Context>({ typeDefs: schema.typeDefs, resolvers: schema.resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false, plugins: [signingFieldUsePlugin] });
  await direct.start();
});

let w: World;
let manager: { id: string };
let hostKey: { id: string };
let plainKey: { id: string };
let memoryId: string;
let nodeId: string;
let otherNodeId: string;
let signingReqId: string;
let ownReqId: string;
let grantId: string;

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: w.appId, appKeyId: k.id, organizationId: w.orgId, roles: [] }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  manager = { id: w.userId };
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager.id, role: 'ADMIN' } });
  hostKey = await mkKey(w.appId, 'orca1');
  plainKey = await mkKey(w.appId, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);

  // A node of the host key's own App, and a signing request a PERSON opened on it (the key may not have opened it).
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: w.orgId, urn: `${w.orgUrn}:sig-mem`, name: 'sigmem', class: 'app', appId: w.appId } });
  memoryId = memory.id;
  const node = await db.node.create({ data: { id: generateId(), memoryId, loc: 'policy', name: 'Policy', content: 'Body' } });
  nodeId = node.id;
  const otherMemory = await db.memory.create({ data: { id: generateId(), organizationId: w.orgId, urn: `${w.orgUrn}:sig-other`, name: 'sigother', class: 'app', appId: w.app2Id } });
  otherNodeId = (await db.node.create({ data: { id: generateId(), memoryId: otherMemory.id, loc: 'other', name: 'Other', content: 'Body' } })).id;
  signingReqId = (await M.requestNodeSignature(null, { nodeRef: nodeId }, { workerCredential: null, db, userId: manager.id, roles: [] } as Context)).id;

  // A pending grant of the App (production has no key-side writer of grants: S1a fixtures).
  grantId = await insertGrant(w, { user_id: null, worker_id: w.workerId });
});

type Expect = { outcome: string; action: 'signing' | 'read'; count: number | null };
type Door = { name: string; at: string; expect: Expect; call: (c: Context) => Promise<unknown> };

const ok = (action: 'signing' | 'read', count: number | null = null): Expect => ({ outcome: 'ADMITTED', action, count });
const refused = (code: string): Expect => ({ outcome: code, action: 'signing', count: null });
const empty: Expect = { outcome: 'NULL', action: 'read', count: 0 };

/**
 * Every signing door of the issue's surface list, with the file it lives in at server main `b24702d89e`, and what it does with
 * a host key of the App (written down per door: a door that changes its answer fails here, not silently). The WRITE doors
 * record `signing` (admitted: count null; refused: the door's own code), never `read`; the reads record `read` with the rows.
 */
const DOORS: Door[] = [
  { name: 'requestNodeSignature', at: 'resolvers.signing.ts:116', expect: refused('FORBIDDEN'), call: (c) => M.requestNodeSignature(null, { nodeRef: nodeId }, c) }, // #6256: was ADMITTED
  { name: 'requestNodeSignature (another App\'s node)', at: 'resolvers.signing.ts:116', expect: refused('FORBIDDEN'), call: (c) => M.requestNodeSignature(null, { nodeRef: otherNodeId }, c) }, // #6256: refused before the lookup
  { name: 'requestNodeSignature (stale expectedRevision, refused inside its transaction)', at: 'resolvers.signing.ts:116', expect: refused('FORBIDDEN'), call: (c) => M.requestNodeSignature(null, { nodeRef: nodeId, expectedRevision: 99 }, c) }, // #6256: refused before the transaction
  { name: 'withdrawSigningRequest (a request a person opened)', at: 'resolvers.signing.ts:142', expect: refused('FORBIDDEN'), call: (c) => M.withdrawSigningRequest(null, { id: signingReqId }, c) }, // #6256: refused before the lookup
  { name: 'withdrawSigningRequest (a request its App opened)', at: 'resolvers.signing.ts:142', expect: refused('FORBIDDEN'), call: (c) => M.withdrawSigningRequest(null, { id: ownReqId }, c) }, // #6256: was ADMITTED
  { name: 'signingRequest', at: 'resolvers.signing.ts (Query)', expect: ok('read', 1), call: (c) => Q.signingRequest(null, { id: signingReqId }, c) },
  { name: 'Node.signingRequests', at: 'resolvers.signing.ts (Node field)', expect: ok('read'), call: (c) => NodeR.signingRequests({ id: nodeId }, {}, c) },
  { name: 'Node.signingRequestsPage', at: 'resolvers.signing.ts (Node field)', expect: ok('read'), call: (c) => NodeR.signingRequestsPage({ id: nodeId }, {}, c) },
  { name: 'Node.signatureStatus', at: 'resolvers.signing.ts (Node field)', expect: ok('read'), call: (c) => NodeR.signatureStatus({ id: nodeId }, {}, c) },
  { name: 'SigningRequest.nodeUrn', at: 'resolvers.signing.ts (field)', expect: ok('read'), call: async (c) => SigningRequestR.nodeUrn({ nodeId }, {}, c) },
  { name: 'SigningRequest.signature', at: 'resolvers.signing.ts (field)', expect: { outcome: 'NULL', action: 'read', count: null }, call: async (c) => SigningRequestR.signature({ nodeId, id: signingReqId, state: 'open' }, {}, c) },
  { name: 'requestGrantSignature', at: 'resolvers.grantSigning.ts', expect: refused('GRANT_NOT_FOUND'), call: (c) => M.requestGrantSignature(null, { grantRef: grantId }, c) },
  { name: 'withdrawGrantSigningRequest', at: 'resolvers.grantSigning.ts', expect: refused('SIGNING_REQUEST_NOT_FOUND'), call: (c) => M.withdrawGrantSigningRequest(null, { id: generateId() }, c) },
  { name: 'requestGrantSelectionSignature', at: 'resolvers.grantSigning.ts', expect: refused('GRANT_NOT_FOUND'), call: (c) => M.requestGrantSelectionSignature(null, { grantRefs: [grantId] }, c) },
  { name: 'withdrawGrantSigningSelection', at: 'resolvers.grantSigning.ts', expect: refused('SIGNING_REQUEST_NOT_FOUND'), call: (c) => M.withdrawGrantSigningSelection(null, { id: generateId() }, c) },
  { name: 'grantSigningRequest', at: 'resolvers.grantSigning.ts', expect: empty, call: (c) => Q.grantSigningRequest(null, { id: generateId() }, c) },
  { name: 'grantSigningSelection', at: 'resolvers.grantSigning.ts', expect: empty, call: (c) => Q.grantSigningSelection(null, { id: generateId() }, c) },
];

async function outcomeOf(p: Promise<unknown>): Promise<string> {
  try { const a = await p; return a === null || a === undefined ? 'NULL' : 'ADMITTED'; } catch (e) { return String((e as { extensions?: { code?: string } }).extensions?.code ?? `ERROR:${(e as Error).message}`); }
}
afterAll(async () => {
  await direct?.stop();
  vi.unstubAllEnvs();
  await cleanDb(db);
  await dropTestActions();
});

/** A request the App itself opened, through a key that never held host:operate (so no use is recorded for it): the requester is the App, so any key of it may withdraw it. */
async function openOwnRequest(): Promise<string> {
  return (await M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(plainKey))).id;
}

describe('#5815 a host key calling a signing door leaves exactly one HostKeyUse (cor:agt:070:07)', () => {
  for (const d of DOORS) {
    it(`${d.name} (${d.at})`, async () => {
      if (d.name.includes('its App opened')) {
        ownReqId = await openOwnRequest();
      }
      const ctx = keyCtx(hostKey);
      const outcome = await inRequest(async () => {
        const answered = await outcomeOf(d.call(ctx));
        await settleSigningFieldUse(ctx); // the operation's end (the plugin's job in production)
        return answered;
      });
      // What the door does with a host key is evidence for the specs engineer (the stop condition), pinned so a change is seen.
      expect(outcome).toBe(d.expect.outcome);
      const rows = await uses(hostKey.id);
      expect(rows.map((r) => [r.action, r.count, r.refusedCode])).toEqual([
        [d.expect.action, d.expect.count, d.expect.outcome === 'ADMITTED' || d.expect.outcome === 'NULL' ? null : d.expect.outcome],
      ]);
      expect(rows[0]!.hostId).toBe('orca1');
    });
  }
});

describe('#5815 a key that never held host:operate is not a host key: no record on any signing door', () => {
  it('records nothing', async () => {
    ownReqId = await openOwnRequest();
    for (const d of DOORS) await outcomeOf(d.call(keyCtx(plainKey)));
    expect(await uses(plainKey.id)).toEqual([]);
  });
});

describe('#5815 the record is a write of its own: a refusal that rolls back the call keeps its row', () => {
  // #6256: a host key is now refused before requestNodeSignature reaches its transaction (FORBIDDEN, the DOORS table), so
  // the rollback case is pinned on the shared write wrapper itself: a refusal thrown INSIDE a transaction of the call.
  it('a refusal thrown inside the call\'s transaction rolls the write back and the row stays', async () => {
    const before = await db.signingRequest.count();
    await expect(signingWriteCall(keyCtx(hostKey), () => db.$transaction(async (tx) => {
      await tx.signingRequest.create({ data: { ...(await db.signingRequest.findUniqueOrThrow({ where: { id: signingReqId } })), id: generateId() } as never });
      throw new GraphQLError('stale', { extensions: { code: 'REVISION_MISMATCH' } });
    }))).rejects.toMatchObject({ extensions: { code: 'REVISION_MISMATCH' } });
    expect(await db.signingRequest.count()).toBe(before);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['signing', 'REVISION_MISMATCH']]);
  });

  it('#6256: the request door refuses a host key before its transaction; nothing is created and the row stays', async () => {
    const before = await db.signingRequest.count();
    await expect(M.requestNodeSignature(null, { nodeRef: nodeId, expectedRevision: 99 }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.signingRequest.count()).toBe(before);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['signing', 'FORBIDDEN']]);
  });
});

describe('#5815 the CHECK: a signing use is never counted', () => {
  const row = (data: Record<string, unknown>) => db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.id, appId: w.appId, hostId: 'orca1', action: 'signing', ...data } as never });
  it('an admitted signing row (no code, no count) is accepted', async () => { await expect(row({})).resolves.toBeTruthy(); });
  it('a refused signing row is accepted', async () => { await expect(row({ refusedCode: 'GRANT_NOT_FOUND' })).resolves.toBeTruthy(); });
  it('a signing row carrying a count is rejected', async () => { await expect(row({ count: 1 })).rejects.toThrow(/chk_host_key_uses_shape/); });
});

/**
 * One row per OPERATION (Bradley's blind P2): fields of a signing object run outside their parent's async context, so they are
 * exercised here through a real GraphQL execution, on a query and on a mutation, with several parents.
 */
describe('#5815 a whole operation leaves one row, not one per parent per field (real GraphQL execution)', () => {
  const run = (query: string, variables: Record<string, unknown> = {}, ctx: Context = keyCtx(hostKey)) =>
    inRequest(() => direct.executeOperation({ query, variables }, { contextValue: ctx }), false);
  const rowsOf = async () => (await uses(hostKey.id)).map((r) => [r.action, r.refusedCode]);

  it('signingRequest(id) { nodeUrn signature } is ONE row (the door), not three', async () => {
    const r = await run('query($id:ID!){signingRequest(id:$id){id nodeUrn signature{id}}}', { id: signingReqId });
    expect(r.body.kind === 'single' && r.body.singleResult.errors).toBeUndefined();
    expect(await rowsOf()).toEqual([['read', null]]);
  });
  it('a node with several signing requests selecting every field is ONE row', async () => {
    await M.requestNodeSignature(null, { nodeRef: nodeId }, { workerCredential: null, db, userId: manager.id, roles: [] } as Context);
    const r = await run('query($n:ID!){node(ref:$n){id signatureStatus{state} signingRequests{id nodeUrn signature{id}} signingRequestsPage{items{id nodeUrn}}}}', { n: nodeId });
    expect(r.body.kind === 'single' && r.body.singleResult.errors).toBeUndefined();
    // The precondition: the node really has several parents for the nested fields to run under.
    const node = r.body.kind === 'single' ? (r.body.singleResult.data as { node: { signingRequests: unknown[] } }).node : null;
    expect(node!.signingRequests.length).toBeGreaterThanOrEqual(2);
    expect(await rowsOf()).toEqual([['read', null]]);
    // The row stands for the operation, so it carries no count (one parent's field count would be a misleading figure).
    expect((await uses(hostKey.id)).map((r) => r.count)).toEqual([null]);
  });
  it('a mutation selecting nodeUrn and signature is ONE signing row and no read rows', async () => {
    // #6256: a host key is refused FORBIDDEN at the door, so its selected fields never run: still one row, the refusal.
    const r = await run('mutation($n:ID!){requestNodeSignature(nodeRef:$n){id nodeUrn signature{id}}}', { n: nodeId });
    expect(r.body.kind === 'single' && r.body.singleResult.errors?.map((e) => e.extensions?.code)).toEqual(['FORBIDDEN']);
    expect((await uses(hostKey.id)).map((u) => [u.action, u.refusedCode])).toEqual([['signing', 'FORBIDDEN']]);
  });
  it('a key that never held host:operate records nothing for the same operations', async () => {
    await run('query($n:ID!){node(ref:$n){signatureStatus{state} signingRequests{id nodeUrn}}}', { n: nodeId }, keyCtx(plainKey));
    expect(await uses(plainKey.id)).toEqual([]);
  });
});

/**
 * #6147 F1: the signing-read dedup must not depend on resolver order. QA's table (Cedric, on 9b7c1972): one shared context,
 * a signing FIELD before a signing door left two rows on main (a null-count field `read` plus the door's row); the other
 * order left one. Reachability through real GraphQL was NOT shown (a Query's doors normally enter first); these are
 * resolver-level pins of the order-independence the module promises.
 */
describe('#6147 one operation, one row, whichever of a signing field and a signing door runs first', () => {
  const ops = async (steps: Array<(c: Context) => Promise<unknown>>) => {
    const c = keyCtx(hostKey);
    await inRequest(async () => {
      for (const f of steps) await outcomeOf(f(c));
      await settleSigningFieldUse(c);
    });
    return (await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode]);
  };
  const field = (c: Context) => NodeR.signatureStatus({ id: nodeId }, {}, c);
  const readDoor = (c: Context) => Q.signingRequest(null, { id: signingReqId }, c);
  const writeDoor = (c: Context) => M.requestNodeSignature(null, { nodeRef: nodeId }, c);

  it('field then read door: the door row only', async () => { expect(await ops([field, readDoor])).toEqual([['read', 1, null]]); });
  it('read door then field: the door row only', async () => { expect(await ops([readDoor, field])).toEqual([['read', 1, null]]); });
  it('field then write door: the signing row only (a host key is refused, #6256)', async () => { expect(await ops([field, writeDoor])).toEqual([['signing', null, 'FORBIDDEN']]); });
  it('write door then field: the signing row only (a host key is refused, #6256)', async () => { expect(await ops([writeDoor, field])).toEqual([['signing', null, 'FORBIDDEN']]); });
  it('a field alone is one null-count read row, written at the operation end and not before', async () => {
    const c = keyCtx(hostKey);
    await inRequest(async () => {
      await field(c);
      expect(await uses(hostKey.id)).toEqual([]);
      await settleSigningFieldUse(c);
      await settleSigningFieldUse(c);
    });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', null, null]]);
  });
  const refusedField = (c: Context) => signingFieldReadCall(c, async () => { throw Object.assign(new Error('x'), { extensions: { code: 'FORBIDDEN' } }); });
  it('a refused field alone keeps its refusal code, written at the end', async () => { expect(await ops([refusedField])).toEqual([['read', null, 'FORBIDDEN']]); });
  it('#6636: a failed record write is logged once, by the record helper, not again by the settlement', async () => {
    const c = keyCtx(hostKey);
    await inRequest(async () => {
      await field(c);
      const create = vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('write failed'));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await settleSigningFieldUse(c);
        expect(logged.mock.calls.map((call) => call[0])).toEqual(['[host-key] recording a use failed:']);
      } finally {
        create.mockRestore();
        logged.mockRestore();
      }
    });
  });
  it('a refused field then a door: the door row only', async () => { expect(await ops([refusedField, readDoor])).toEqual([['read', 1, null]]); });
  it('two fields of one operation are one row: the first field\'s outcome stands', async () => { expect(await ops([field, refusedField])).toEqual([['read', null, null]]); });
  it('a door then a refused field: the door row only', async () => { expect(await ops([readDoor, refusedField])).toEqual([['read', 1, null]]); });
  it('a key that never held host:operate records nothing in any order', async () => {
    const c = keyCtx(plainKey);
    await inRequest(async () => { await outcomeOf(field(c)); await outcomeOf(readDoor(c)); await settleSigningFieldUse(c); });
    expect(await uses(plainKey.id)).toEqual([]);
  });
  it('real GraphQL, field FIRST (asserted): the door waits until Node.signatureStatus has entered its wrapper, and the plugin leaves ONE row', async () => {
    // Two root fields of a query start together, so the order is made deterministic here: the door's resolver waits for a gate that
    // opens only after the signing FIELD ran. The old per-field recording wrote a field row AND the door's row in this order.
    const schema = deploymentSchema();
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const rs = schema.resolvers as any;
    const server = new ApolloServer<Context>({
      typeDefs: schema.typeDefs,
      formatError: formatGraphQLError,
      includeStacktraceInErrorResponses: false,
      plugins: [signingFieldUsePlugin],
      resolvers: {
        ...rs,
        Node: { ...rs.Node, signatureStatus: async (n: any, a: unknown, c: Context) => { const out = await rs.Node.signatureStatus(n, a, c); order.push('field'); open(); return out; } },
        Query: { ...rs.Query, signingRequest: async (p: unknown, a: any, c: Context) => { await gate; order.push('door'); return rs.Query.signingRequest(p, a, c); } },
      },
    });
    await server.start();
    try {
      const r = await inRequest(() => server.executeOperation({ query: 'query($n:ID!,$id:ID!){node(ref:$n){signatureStatus{state}} signingRequest(id:$id){id}}', variables: { n: nodeId, id: signingReqId } }, { contextValue: keyCtx(hostKey) }), false);
      expect(r.body.kind === 'single' && r.body.singleResult.errors).toBeUndefined();
      expect(order).toEqual(['field', 'door']);
      expect((await uses(hostKey.id)).map((x) => [x.action, x.count, x.refusedCode])).toEqual([['read', 1, null]]);
    } finally { await server.stop(); }
  });
  it('real GraphQL: a node field selected before a signing door in one query is ONE row', async () => {
    const r = await inRequest(() => direct.executeOperation({ query: 'query($n:ID!,$id:ID!){node(ref:$n){signatureStatus{state}} signingRequest(id:$id){id}}', variables: { n: nodeId, id: signingReqId } }, { contextValue: keyCtx(hostKey) }), false);
    expect(r.body.kind === 'single' && r.body.singleResult.errors).toBeUndefined();
    expect((await uses(hostKey.id)).map((x) => [x.action, x.count])).toEqual([['read', 1]]);
  });
});
