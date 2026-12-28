/**
 * #6153 (review finding on the signing change): a signature's completion and a revoker of the authority the signer
 * check rests on must take the authority anchors in ONE order, or PostgreSQL aborts one of them with 40P01.
 *
 * The completion's ceremony spend takes the signer's user anchor EXCLUSIVE (#3737). The signer check of an Agent's
 * system memory or an App's install memory rests on the Agent or App anchor, its tenant's and the owner's. A revoker
 * (`deleteAgent`, `deleteApp`, run by the signer who manages the Agent or App) takes the Agent or App anchor and then
 * the user anchor, exclusive. Taking the user anchor in the spend and the Agent or App anchor later (in
 * `requireSigner`) is the reverse order. The fix: the spend takes the whole set in one ordered acquisition (the
 * memory's anchors shared, the signer's user anchor exclusive) before the ceremony row.
 *
 * These pins drive the REAL ceremony (a real proof mints the signing ceremony; the real `completeSigning` spends it)
 * against the REAL revoker resolvers on the pooled client, on two connections. A third raw connection (the gate)
 * holds one lock the first mover must wait on, so each interleave is staged by a real lock wait observed with
 * `pg_blocking_pids` (`shared/test/lockObserver.ts`), never by timing; every wait shares the pin's one deadline. Each
 * pin asserts one lawful outcome per side, no error naming 40P01 or a deadlock, and an unchanged
 * `pg_stat_database.deadlocks` for this worker's private test database.
 */
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../modules/auth/test/softPasskey.js';
import { createSigningRequestInTransaction, SigningRefusal } from '../../modules/core/lib/signing/requests.js';
import { CeremonyRefused, openProofCeremony, proofChallenge } from '../../modules/auth/lib/signing/signingCeremony.js';
import { completeSigning, proveForSigning } from '../../modules/core/lib/signing/requestCeremony.js';
import { signaturePayloadBytes } from '../../modules/core/lib/signing/payload.js';
import { signatureChallenge } from '../../modules/auth/lib/signing/challenge.js';
import { clearSignatureVerifyCache } from '../../modules/auth/lib/signing/verify.js';
import { authorityAnchorDomain, lockAuthorityAnchorsMixed, type AuthorityAnchor } from '../../modules/auth/lib/auth/authorityAnchors.js';
import { backendPid, deadline, waitBlocked as observeBlocked, within, type Deadline } from '../../shared/test/lockObserver.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const M = resolvers.Mutation as any;
const ORIGIN = 'https://anchor6153.example.test';
const RP = 'anchor6153.example.test';
const sha256Hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const asUser = (userId: string): Context => ({ db, roles: [], userId }) as unknown as Context;

type Kind = 'orgAgent' | 'personAgent' | 'orgApp';
interface World {
  kind: Kind; signerId: string; orgId: string | null; memoryId: string;
  agentId: string; appId: string | null; key: SoftPasskey; counter: number;
}
interface Ceremony { requestId: string; nodeId: string; browserHash: string; signCeremonyId: string; signingChallenge: Buffer }

/**
 * - orgAgent: an organization's Agent and its system memory; the signer is the org ADMIN (manages the Agent).
 * - personAgent: a person's Agent and its system memory; the signer is that person (the owner).
 * - orgApp: an organization's App, its install memory of the org's Agent; the signer is the org ADMIN (manages the App).
 */
async function seed(kind: Kind): Promise<World> {
  const tag = `an6153-${kind.toLowerCase()}-${generateId().slice(-8).toLowerCase()}`;
  const signerId = (await db.user.create({ data: { handle: `${tag}-signer`, roles: [] } })).id;
  const requesterId = (await db.user.create({ data: { handle: `${tag}-requester`, roles: [] } })).id;
  let orgId: string | null = null;
  if (kind !== 'personAgent') {
    orgId = (await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: signerId, role: 'ADMIN' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: requesterId, role: 'READER' } });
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

/** A node in the world's memory, a request on it, and a REAL proof that mints the signer's one signing ceremony. */
async function ceremony(w: World, label: string): Promise<Ceremony> {
  const node = await db.node.create({ data: {
    id: generateId(), memoryId: w.memoryId, loc: `prompt-${label}`, name: 'Prompt', content: `text ${label}\n`,
  } as never });
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, node.id, {
    memoryId: w.memoryId, requester: { userId: w.signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  const pre = sha256Hex(`an6153-pre-${label}-${generateId()}`);
  const { ceremonyId } = await openProofCeremony(db, { requestId: req.id, browserNonceHash: pre });
  const a = w.key.assert({ payload: Buffer.alloc(0), rawChallenge: proofChallenge(req.id, ceremonyId), origin: ORIGIN, rpId: RP, counter: ++w.counter });
  const proved = await proveForSigning(db, {
    requestId: req.id, ceremonyId, browserNonceHash: pre, credentialId: w.key.credentialId, assertion: a, rpId: RP, origins: [ORIGIN],
  });
  expect(proved, 'the proof mints a signing ceremony (the signer may write the memory)').toMatchObject({ outcome: 'open', canSign: true });
  const browserHash = sha256Hex((proved as { sessionNonce: string }).sessionNonce);
  const [cer] = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM passkey_ceremonies WHERE purpose = 'SIGN' AND consumed_at IS NULL AND browser_nonce_hash = ${browserHash}`;
  const signingChallenge = signatureChallenge(signaturePayloadBytes(req.payloadVersion, { nodeId: node.id, approvalHash: req.approvalHash, requestId: req.id }));
  return { requestId: req.id, nodeId: node.id, browserHash, signCeremonyId: cer!.id, signingChallenge };
}

/** The real completion of `c`, signed at the next counter value (taken now, so the order of the calls fixes it). */
function completion(w: World, c: Ceremony) {
  const a = w.key.assert({ payload: Buffer.alloc(0), rawChallenge: c.signingChallenge, origin: ORIGIN, rpId: RP, counter: ++w.counter });
  return () => completeSigning(db, {
    requestId: c.requestId, ceremonyId: c.signCeremonyId, browserNonceHash: c.browserHash, credentialId: w.key.credentialId, assertion: a,
  });
}

/** The real revoker, run on the pooled client by the signer who manages the Agent or App. */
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
  await gate.query('ROLLBACK').catch(() => undefined);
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
async function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));
}
function noDeadlock(...rs: Array<Settled<unknown>>) {
  for (const r of rs) if (!r.ok) expect(isDeadlock(r.error), `a deadlock victim: ${describeError(r.error)}`).toBe(false);
}
const refusalCode = (r: Settled<unknown>) => (!r.ok && r.error instanceof SigningRefusal ? r.error.code : !r.ok && r.error instanceof CeremonyRefused ? 'CEREMONY_REFUSED' : null);

/** The gate takes an exclusive authority anchor (as a revoker standing in the way would), on its own connection. */
const gateAnchor = (a: AuthorityAnchor) =>
  gate.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [authorityAnchorDomain(a.kind), a.id]);

/** The revoked entity is gone, and the revoker's soft delete committed. */
async function revoked(w: World): Promise<boolean> {
  if (w.kind === 'orgApp') return (await db.app.findUniqueOrThrow({ where: { id: w.appId! } })).deletedAt !== null;
  return (await db.agent.findUniqueOrThrow({ where: { id: w.agentId } })).deletedAt !== null;
}

const KINDS: Array<[Kind, string]> = [
  ['orgAgent', "an organization's Agent system memory, the org ADMIN signs, deleteAgent by that ADMIN"],
  ['personAgent', "a person's Agent system memory, the owner signs (the owner's user anchor is both shared and the signer's exclusive), deleteAgent by the owner"],
  ['orgApp', "an organization's App install memory, the org ADMIN signs, deleteApp by that ADMIN"],
];

describe.each(KINDS)('#6153 the completion and a real revoker take the anchors in one order: %s (%s)', (kind) => {
  it('(a) completion first, stopped after its spend\'s anchors on the ceremony row: the revoker waits holding nothing it needs; the completion signs, then the revoker completes', async () => {
    const w = await seed(kind);
    const c = await ceremony(w, 'a');
    const complete = completion(w, c);
    const before = await deadlocks();
    const dl = deadline(25_000);

    await gate.query('BEGIN');
    await gate.query('SELECT id FROM passkey_ceremonies WHERE id = $1 FOR UPDATE', [c.signCeremonyId]);
    const cr = settle(complete());
    const cWait = await waitBlocked(dl, /passkey_ceremonies/, [gatePid]);

    const rr = settle(revoker(w)());
    const rWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [cWait.pid]);
    expect(rWait.blockers).toEqual([cWait.pid]);
    await gate.query('COMMIT');
    const [cOut, rOut] = await within(dl, 'completion/revoker', Promise.all([cr, rr]));

    noDeadlock(cOut, rOut);
    expect(await deadlocks()).toBe(before);
    expect(cOut.ok, `the completion signs: ${cOut.ok ? '' : describeError(cOut.error)}`).toBe(true);
    expect(rOut.ok, `the revoker completes after it: ${rOut.ok ? '' : describeError(rOut.error)}`).toBe(true);
    expect(await db.nodeSignature.count({ where: { nodeId: c.nodeId } })).toBe(1);
    expect(await revoked(w)).toBe(true);
  }, 40_000);

  it('(b) revoker first, stopped after its anchors on a row: the completion waits on the revoker, then is refused SIGNER_NOT_ELIGIBLE (no signature), the owner of a person\'s Agent included (#6383)', async () => {
    const w = await seed(kind);
    const c = await ceremony(w, 'b');
    const complete = completion(w, c);
    const before = await deadlocks();
    const dl = deadline(25_000);

    await gate.query('BEGIN');
    if (w.kind === 'orgApp') await gate.query('SELECT id FROM apps WHERE id = $1 FOR UPDATE', [w.appId]);
    else await gate.query('SELECT id FROM agents WHERE id = $1 FOR UPDATE', [w.agentId]);
    const rr = settle(revoker(w)());
    const rWait = await waitBlocked(dl, w.kind === 'orgApp' ? /FROM apps WHERE id/ : /FROM agents WHERE id/, [gatePid]);

    const cr = settle(complete());
    const cWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [rWait.pid]);
    expect(cWait.blockers).toEqual([rWait.pid]);
    await gate.query('COMMIT');
    const [cOut, rOut] = await within(dl, 'completion/revoker', Promise.all([cr, rr]));

    noDeadlock(cOut, rOut);
    expect(await deadlocks()).toBe(before);
    expect(rOut.ok, `the revoker completes: ${rOut.ok ? '' : describeError(rOut.error)}`).toBe(true);
    expect(await revoked(w)).toBe(true);
    expect(refusalCode(cOut), `the completion is refused: ${cOut.ok ? 'it signed' : describeError(cOut.error)}`).toBe(
      w.kind === 'personAgent' ? EXPECT_PERSON_AFTER_DELETE : 'SIGNER_NOT_ELIGIBLE');
    expect(await db.nodeSignature.count({ where: { nodeId: c.nodeId } })).toBe(EXPECT_PERSON_AFTER_DELETE === null && w.kind === 'personAgent' ? 1 : 0);
  }, 40_000);

  it('(b2) revoker first, stopped BETWEEN its anchors (holding the Agent or App anchor, waiting for the next): the completion waits on the revoker holding no anchor it needs; the revoker completes; no deadlock', async () => {
    const w = await seed(kind);
    const c = await ceremony(w, 'b2');
    const complete = completion(w, c);
    const before = await deadlocks();
    const dl = deadline(25_000);

    // The revoker takes its anchors in the one order (agent < app < memory < org < user). The gate holds the one just
    // after the Agent or App anchor: the system memory's for deleteAgent, the organization's for deleteApp.
    await gate.query('BEGIN');
    await gateAnchor(w.kind === 'orgApp' ? { kind: 'org', id: w.orgId! } : { kind: 'memory', id: w.memoryId });
    const rr = settle(revoker(w)());
    const rWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [gatePid]);

    const cr = settle(complete());
    const cWait = await waitBlocked(dl, /pg_advisory_xact_lock/, [rWait.pid]);
    expect(cWait.blockers).toEqual([rWait.pid]);
    // The completion holds NO anchor while it waits: it asks the Agent or App anchor before the signer's user anchor.
    const held = await observer.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted`, [cWait.pid]);
    await gate.query('COMMIT');
    const [cOut, rOut] = await within(dl, 'completion/revoker', Promise.all([cr, rr]));

    noDeadlock(cOut, rOut);
    // (Asserted after the release, so a wrong order shows its deadlock first.) Only the Agent anchor, which comes
    // before the App anchor, may be held by the install-memory completion; never the signer's user anchor.
    expect(held.rows[0]!.n, 'advisory locks the waiting completion held').toBe(w.kind === 'orgApp' ? '1' : '0');
    expect(await deadlocks()).toBe(before);
    expect(rOut.ok, `the revoker completes: ${rOut.ok ? '' : describeError(rOut.error)}`).toBe(true);
    expect(refusalCode(cOut), `the completion is refused: ${cOut.ok ? 'it signed' : describeError(cOut.error)}`).toBe(
      w.kind === 'personAgent' ? EXPECT_PERSON_AFTER_DELETE : 'SIGNER_NOT_ELIGIBLE');
    expect(await db.nodeSignature.count({ where: { nodeId: c.nodeId } })).toBe(EXPECT_PERSON_AFTER_DELETE === null && w.kind === 'personAgent' ? 1 : 0);
  }, 40_000);
});

/**
 * What the completion answers for the OWNER of a person's Agent after deleteAgent committed: SIGNER_NOT_ELIGIBLE, the
 * organization case's answer. `deleteAgent` soft-deletes the system memory, and since #6383 the write gate refuses a
 * soft-deleted memory to everyone, its owner included (cor:dmo:010:04, ruling 0195), so the signer check refuses
 * (cor:dmo:130:09). The proof matrix pins the same cell: `agentDeletedByDoor | personAgentSystem | person | gate=n`.
 * Before #6383 it was null (the owner signed).
 */
const EXPECT_PERSON_AFTER_DELETE: string | null = 'SIGNER_NOT_ELIGIBLE';

describe('#6153 two completions by the same signer', () => {
  it('(e) two requests, two ceremonies, one signer (the owner of a person\'s Agent) at once: the second waits on the first\'s anchors; both sign; no deadlock', async () => {
    const w = await seed('personAgent');
    const c1 = await ceremony(w, 'e1');
    const c2 = await ceremony(w, 'e2');
    const complete1 = completion(w, c1);
    const complete2 = completion(w, c2);
    const before = await deadlocks();
    const dl = deadline(25_000);

    await gate.query('BEGIN');
    await gate.query('SELECT id FROM passkey_ceremonies WHERE id = $1 FOR UPDATE', [c1.signCeremonyId]);
    const r1 = settle(complete1());
    const w1 = await waitBlocked(dl, /passkey_ceremonies/, [gatePid]);
    const r2 = settle(complete2());
    const w2 = await waitBlocked(dl, /pg_advisory_xact_lock/, [w1.pid]);
    expect(w2.blockers).toEqual([w1.pid]);
    await gate.query('COMMIT');
    const [o1, o2] = await within(dl, 'two completions', Promise.all([r1, r2]));

    noDeadlock(o1, o2);
    expect(await deadlocks()).toBe(before);
    expect(o1.ok, o1.ok ? '' : describeError(o1.error)).toBe(true);
    expect(o2.ok, o2.ok ? '' : describeError(o2.error)).toBe(true);
    expect(await db.nodeSignature.count({ where: { nodeId: { in: [c1.nodeId, c2.nodeId] } } })).toBe(2);
  }, 40_000);
});

describe('#6153 lockAuthorityAnchorsMixed (unit)', () => {
  it('(f) takes the union once each, in lockAuthorityAnchors\' order, exclusive where listed exclusive (also when listed shared too), shared otherwise', async () => {
    const issued: string[] = [];
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const fn = /pg_advisory_xact_lock_shared/.test(strings.join('')) ? 'shared' : /pg_advisory_xact_lock\(/.test(strings.join('')) ? 'exclusive' : 'other';
        issued.push(`${fn} ${values.join(' ')}`);
        return 0;
      },
      // #7802 PR 2: a kind with several anchors is ordered by its resolved hashes, which the database computes.
      $queryRaw: db.$queryRaw.bind(db),
    };
    const [h] = await db.$queryRaw<Array<{ u1: number; u2: number }>>`SELECT hashtext('u-1') AS u1, hashtext('u-2') AS u2`;
    await lockAuthorityAnchorsMixed(tx as never,
      [{ kind: 'user', id: 'u-2' }, { kind: 'org', id: 'o-1' }, { kind: 'user', id: 'u-1' }, { kind: 'agent', id: 'g-1' }, { kind: 'user', id: 'u-2' }],
      [{ kind: 'user', id: 'u-1' }, { kind: 'app', id: 'p-1' }]);
    expect(issued).toEqual([
      'shared authorization:agent g-1',
      'exclusive authorization:app p-1',
      'shared authorization:org o-1',
      // the two user anchors in the order of their resolved keys, each once
      ...[[h.u1, 'exclusive u-1'], [h.u2, 'shared u-2']].sort((a, b) => (a[0] as number) - (b[0] as number))
        .map(([, m]) => `${(m as string).split(' ')[0]} authorization:user ${(m as string).split(' ')[1]}`),
    ]);
    issued.length = 0;
    await lockAuthorityAnchorsMixed(tx as never, [], [{ kind: 'user', id: 'u-9' }]);
    expect(issued, 'with nothing shared it is the one exclusive user anchor the spend always took').toEqual(['exclusive authorization:user u-9']);
  });
});
