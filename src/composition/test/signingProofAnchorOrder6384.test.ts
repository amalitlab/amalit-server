/**
 * #6384: the proof step (`proveForSigning`) and a real revoker of the authority the signer check rests on must take
 * the authority anchors in ONE order, or PostgreSQL aborts one of them with 40P01. (#6153 fixed the same cycle on the
 * completion path: `signingAnchorOrder6153.test.ts`; this is its proof-path twin and uses the same staging.)
 *
 * Before the fix the proof took the signer's user anchor EXCLUSIVE first and asked `mayWriteIn(tx)` (an install
 * memory's App, Agent, tenant and owner anchors, SHARED) later in the same transaction: the reverse of the global
 * order (agent < app < memory < org < user) that `deleteApp` / `deleteAgent` keep. The fix: one ordered acquisition
 * (the memory's authority anchors shared, the user anchor exclusive) before the ceremony and credential rows.
 *
 * Each pin drives the REAL proof against the REAL revoker on two connections. A third raw connection (the gate) holds
 * one lock the first mover waits on, so each interleave is a real lock wait observed with `pg_blocking_pids`, never
 * timing. Each pin asserts no 40P01 / deadlock error and an unchanged `pg_stat_database.deadlocks`.
 */
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../modules/auth/test/softPasskey.js';
import { createSigningRequestInTransaction } from '../../modules/core/lib/signing/requests.js';
import { CeremonyRefused, openProofCeremony, proofChallenge } from '../../modules/auth/lib/signing/signingCeremony.js';
import { proveForSigning } from '../../modules/core/lib/signing/requestCeremony.js';
import { clearSignatureVerifyCache } from '../../modules/auth/lib/signing/verify.js';
import { authorityAnchorDomain, type AuthorityAnchor } from '../../modules/auth/lib/auth/authorityAnchors.js';
import { backendPid, deadline, waitBlocked as observeBlocked, within, type Deadline } from '../../shared/test/lockObserver.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const M = resolvers.Mutation as any;
const ORIGIN = 'https://anchor6384.example.test';
const RP = 'anchor6384.example.test';
const sha256Hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const asUser = (userId: string): Context => ({ db, roles: [], userId }) as unknown as Context;

type Kind = 'orgAgent' | 'personAgent' | 'orgApp';
interface World {
  kind: Kind; signerId: string; orgId: string | null; memoryId: string;
  agentId: string; appId: string | null; key: SoftPasskey; counter: number;
}

/** As in `signingAnchorOrder6153.test.ts`: the org ADMIN (or the owner of a person's Agent) signs and revokes. */
async function seed(kind: Kind): Promise<World> {
  const tag = `an6384-${kind.toLowerCase()}-${generateId().slice(-8).toLowerCase()}`;
  const signerId = (await db.user.create({ data: { handle: `${tag}-signer`, roles: [] } })).id;
  let orgId: string | null = null;
  if (kind !== 'personAgent') {
    orgId = (await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: signerId, role: 'ADMIN' } });
  }
  const owner = orgId ? { organizationId: orgId } : { ownerUserId: signerId };
  const systemId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: `${tag}:sys`, ...owner } })).id;
  const agentId = (await db.agent.create({ data: { id: generateId(), name: 'Agent', urn: `${tag}:agent`, ...owner, systemMemoryId: systemId } })).id;
  let memoryId = systemId;
  let appId: string | null = null;
  if (kind === 'orgApp') {
    appId = (await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}:app`, organizationId: orgId } })).id;
    await db.appAgent.create({ data: { appId, agentId } });
    memoryId = (await db.memory.create({ data: {
      id: generateId(), class: 'system', name: 'install', urn: `${tag}:install`, organizationId: orgId,
      appId, installOfAgentId: agentId, isInstallMemory: true,
    } })).id;
  }
  const key = softPasskey();
  await insertSoftPasskey(db, signerId, key, { label: `${tag} key`, rpId: RP });
  return { kind, signerId, orgId, memoryId, agentId, appId, key, counter: 0 };
}

/** A node, a request on it and an open proof ceremony; returns the real proof, ready to run. */
async function proof(w: World, label: string) {
  const node = await db.node.create({ data: {
    id: generateId(), memoryId: w.memoryId, loc: `prompt-${label}`, name: 'Prompt', content: `text ${label}\n`,
  } as never });
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, node.id, {
    memoryId: w.memoryId, requester: { userId: w.signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  const pre = sha256Hex(`an6384-pre-${label}-${generateId()}`);
  const { ceremonyId } = await openProofCeremony(db, { requestId: req.id, browserNonceHash: pre });
  const a = w.key.assert({ payload: Buffer.alloc(0), rawChallenge: proofChallenge(req.id, ceremonyId), origin: ORIGIN, rpId: RP, counter: ++w.counter });
  return {
    ceremonyId, nodeId: node.id,
    run: () => proveForSigning(db, {
      requestId: req.id, ceremonyId, browserNonceHash: pre, credentialId: w.key.credentialId, assertion: a, rpId: RP, origins: [ORIGIN],
    }),
  };
}

function revoker(w: World): () => Promise<unknown> {
  return w.kind === 'orgApp'
    ? () => M.deleteApp({}, { ref: w.appId }, asUser(w.signerId))
    : () => M.deleteAgent({}, { ref: w.agentId }, asUser(w.signerId));
}

let observer: Client;
let gate: Client;
let gatePid: number;

beforeEach(async () => {
  await cleanDb(db);
  clearSignatureVerifyCache();
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  observer = new Client({ connectionString: process.env.DATABASE_URL });
  gate = new Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
  await gate.connect();
  await observer.query(`SET statement_timeout = '10s'`);
  await gate.query(`SET statement_timeout = '30s'`);
  gatePid = await backendPid(gate);
});

afterEach(async () => {
  // Release the gate FIRST so a pin that failed mid-way lets its proof and revoker finish, then wait for every one of
  // them, with no timeout that could abandon one: nothing may still run when the next pin's `cleanDb` starts. With the gate
  // released every started proof and revoker can finish (each waits only on the gate's locks or on the other).
  await gate.query('ROLLBACK').catch(() => undefined);
  await Promise.allSettled(started);
  started.length = 0;
  await gate.end().catch(() => undefined);
  await observer.end().catch(() => undefined);
  vi.unstubAllEnvs();
});

const waitBlocked = (dl: Deadline, query: RegExp | undefined, blockedBy: number[]) => observeBlocked(observer, dl, { query, blockedBy });

const deadlocks = async () => {
  await observer.query('SELECT pg_stat_clear_snapshot()');
  return Number((await observer.query(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)).rows[0].deadlocks);
};

const describeError = (e: unknown) => `${String((e as { code?: unknown })?.code ?? '')} ${String((e as { message?: string })?.message ?? e)} ${JSON.stringify((e as { meta?: unknown })?.meta ?? '')}`;
const isDeadlock = (e: unknown) => /deadlock|40P01/i.test(describeError(e));

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** Every operation a pin starts is tracked, so teardown can wait for all of them whatever the pin did or failed to do. */
const started: Array<Promise<unknown>> = [];
const settle = <T,>(p: Promise<T>): Promise<Settled<T>> => {
  const settled = p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));
  started.push(settled);
  return settled;
};
function noDeadlock(...rs: Array<Settled<unknown>>) {
  for (const r of rs) if (!r.ok) expect(isDeadlock(r.error), `a deadlock victim: ${describeError(r.error)}`).toBe(false);
}

const gateAnchor = (a: AuthorityAnchor) =>
  gate.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [authorityAnchorDomain(a.kind), a.id]);

/** The advisory authority anchors a backend holds (granted), as `kind:id -> mode`, read from pg_locks by key. */
async function heldAnchors(pid: number, candidates: AuthorityAnchor[]): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  for (const a of candidates) {
    const r = await observer.query<{ mode: string }>(
      `SELECT mode FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted
         AND objsubid = 2 AND classid::bigint = (hashtext($2)::bigint & 4294967295) AND objid::bigint = (hashtext($3)::bigint & 4294967295)`,
      [pid, authorityAnchorDomain(a.kind), a.id]);
    for (const row of r.rows) held.set(`${a.kind}:${a.id}`, row.mode);
  }
  return held;
}

async function revoked(w: World): Promise<boolean> {
  if (w.kind === 'orgApp') return (await db.app.findUniqueOrThrow({ where: { id: w.appId! } })).deletedAt !== null;
  return (await db.agent.findUniqueOrThrow({ where: { id: w.agentId } })).deletedAt !== null;
}

const KINDS: Array<[Kind, string]> = [
  ['orgAgent', "an organization's Agent system memory, the org ADMIN proves, deleteAgent by that ADMIN"],
  ['personAgent', "a person's Agent system memory, the owner proves, deleteAgent by the owner"],
  ['orgApp', "an organization's App install memory, the org ADMIN proves, deleteApp by that ADMIN"],
];

describe.each(KINDS)('#6384 the proof and a real revoker take the anchors in one order: %s (%s)', (kind) => {
  it('(a) proof first, stopped on its ceremony row: the revoker waits on the proof\'s anchors; the proof completes, then the revoker; no deadlock', async () => {
    const w = await seed(kind);
    const p = await proof(w, 'a');
    const before = await deadlocks();
    const dl = deadline(25_000);

    await gate.query('BEGIN');
    await gate.query('SELECT id FROM passkey_ceremonies WHERE id = $1 FOR UPDATE', [p.ceremonyId]);
    const pr = settle(p.run());
    const pWait = await waitBlocked(dl, /passkey_ceremonies/, [gatePid]);

    const rr = settle(revoker(w)());
    const rWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [pWait.pid]);
    expect(rWait.blockers).toEqual([pWait.pid]);
    await gate.query('COMMIT');
    const [pOut, rOut] = await within(dl, 'proof/revoker', Promise.all([pr, rr]));

    noDeadlock(pOut, rOut);
    expect(await deadlocks()).toBe(before);
    expect(pOut.ok, `the proof completes: ${pOut.ok ? '' : describeError(pOut.error)}`).toBe(true);
    expect(pOut.ok && (pOut.value as { outcome: string; canSign?: boolean })).toMatchObject({ outcome: 'open', canSign: true });
    expect(rOut.ok, `the revoker completes after it: ${rOut.ok ? '' : describeError(rOut.error)}`).toBe(true);
    expect(await revoked(w)).toBe(true);
  }, 40_000);

  it('(b) revoker first, stopped BETWEEN its anchors (holding the Agent or App anchor, waiting for the next): the proof waits on the revoker holding no anchor it needs; both complete; no deadlock', async () => {
    const w = await seed(kind);
    const p = await proof(w, 'b');
    const before = await deadlocks();
    const dl = deadline(25_000);

    // The gate holds the anchor just after the Agent or App anchor: the system memory's for deleteAgent, the
    // organization's for deleteApp. The revoker holds the Agent or App anchor and waits for it.
    await gate.query('BEGIN');
    await gateAnchor(w.kind === 'orgApp' ? { kind: 'org', id: w.orgId! } : { kind: 'memory', id: w.memoryId });
    const rr = settle(revoker(w)());
    const rWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [gatePid]);

    const pr = settle(p.run());
    const pWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [rWait.pid]);
    expect(pWait.blockers).toEqual([rWait.pid]);
    // The proof holds NO anchor the revoker needs while it waits: only the Agent anchor, which comes before the App
    // anchor, may be held (shared) by the install-memory proof; never the signer's user anchor, nor the App's.
    const candidates: AuthorityAnchor[] = [
      { kind: 'agent', id: w.agentId }, { kind: 'user', id: w.signerId },
      ...(w.appId ? [{ kind: 'app' as const, id: w.appId }] : []),
      ...(w.orgId ? [{ kind: 'org' as const, id: w.orgId }] : []), { kind: 'memory', id: w.memoryId },
    ];
    const held = await heldAnchors(pWait.pid, candidates);
    // And the TOTAL, whatever the key: the waiting proof holds exactly the Agent anchor (install memory) or nothing, so
    // an extra advisory lock of any other key fails here (the count the first head of this pin made).
    const total = await observer.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted`, [pWait.pid]);
    await gate.query('COMMIT');
    const [pOut, rOut] = await within(dl, 'proof/revoker', Promise.all([pr, rr]));

    noDeadlock(pOut, rOut);
    expect(total.rows[0]!.n, 'advisory locks the waiting proof held, of any key').toBe(w.kind === 'orgApp' ? '1' : '0');
    expect(held.has(`user:${w.signerId}`), 'the waiting proof holds the signer\'s user anchor').toBe(false);
    expect([...held.keys()].sort(), 'the anchors the waiting proof held').toEqual(w.kind === 'orgApp' ? [`agent:${w.agentId}`] : []);
    if (w.kind === 'orgApp') expect(held.get(`agent:${w.agentId}`)).toBe('ShareLock');
    expect(await deadlocks()).toBe(before);
    expect(rOut.ok, `the revoker completes: ${rOut.ok ? '' : describeError(rOut.error)}`).toBe(true);
    expect(await revoked(w)).toBe(true);
    // The proof ran after the revoker committed: it is the ceremony's one refusal (the memory is no longer readable to
    // it), never a signing ceremony minted for a revoked authority, and never another failure.
    expect(!pOut.ok && pOut.error instanceof CeremonyRefused, `the proof after the revocation: ${pOut.ok ? JSON.stringify(pOut.value) : describeError(pOut.error)}`).toBe(true);
    expect(await db.$queryRaw`SELECT 1 FROM passkey_ceremonies WHERE purpose = 'SIGN' AND consumed_at IS NULL`, 'no signing ceremony was minted').toEqual([]);
  }, 40_000);
});

describe('#6384 the proof takes the signer\'s user anchor EXCLUSIVE (#3737)', () => {
  it('(c) two proofs of one signer queue: the second waits on the first\'s anchors and neither deadlocks', async () => {
    const w = await seed('orgAgent');
    const p1 = await proof(w, 'c1');
    const p2 = await proof(w, 'c2');
    const dl = deadline(25_000);

    await gate.query('BEGIN');
    await gate.query('SELECT id FROM passkey_ceremonies WHERE id = $1 FOR UPDATE', [p1.ceremonyId]);
    const r1 = settle(p1.run());
    const w1 = await waitBlocked(dl, /passkey_ceremonies/, [gatePid]);
    const r2 = settle(p2.run());
    const w2 = await waitBlocked(dl, /pg_advisory_xact_lock/, [w1.pid]);
    expect(w2.blockers, 'the second proof queues on the first\'s user anchor').toEqual([w1.pid]);
    const held = await heldAnchors(w1.pid, [{ kind: 'user', id: w.signerId }]);
    expect(held.get(`user:${w.signerId}`)).toBe('ExclusiveLock');
    await gate.query('COMMIT');
    const [o1, o2] = await within(dl, 'two proofs', Promise.all([r1, r2]));
    // The first proof opens a signing ceremony and advances the credential's counter; the second was verified against
    // the counter BEFORE that, so `decideCeremonyAssertion` refuses it as the ceremony's one refusal (its viewer
    // proves again). Pinned: exactly this, never a deadlock or any other failure, and never both refused.
    noDeadlock(o1, o2);
    expect(o1.ok, `the first proof: ${o1.ok ? '' : describeError(o1.error)}`).toBe(true);
    expect(o1.ok && o1.value, 'the first proof mints the signing ceremony').toMatchObject({ outcome: 'open', canSign: true });
    expect(!o2.ok && o2.error instanceof CeremonyRefused, `the second proof: ${o2.ok ? 'it opened' : describeError(o2.error)}`).toBe(true);
  }, 40_000);
});
