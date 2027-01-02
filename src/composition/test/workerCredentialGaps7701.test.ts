/**
 * #7701 (#1880 S3, the blind review's gaps). Item 15 (QMG A, the gate's acceptance): a worker session's credential starts
 * a manual run only on an App of the owner (organization or person) of its own App, although its holder may launch Apps of
 * other owners; the refusal is the answer for an App the caller cannot launch. Item 2: the credential is read again inside
 * the authorized transaction, so one that ended between the token step and the write commits nothing. Item 14:
 * `importNode(taskRef:)` into a personal memory is refused to the credential before anything is written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { acceptWorkerSessionCredential, bindLineageOf, recordCredentialSwitchOn } from '../../modules/platform/lib/workerSessionCredential.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, mintUserApiKey, resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { liveReadSnapshotContext, withAuthorizedTx } from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { Prisma } from '../../generated/prisma/index.js';
import { isOrgAdminFor } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import { memoryAccessRules } from '../../modules/core/lib/auth/memoryAccessRules.js';
import { loadViewerManages, loadViewerManageSources } from '../../modules/platform/api/graphql/schema/resolvers.appViewerManages.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { assertCredentialSwitchSafe, CredentialSwitchUnsafe } from '../credentialSwitchGuard.js';
import type { Request } from 'express';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const PERSONAL = 'PERSONAL_APP_RUNS_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], [PERSONAL]: process.env[PERSONAL] };

type App = { id: string; agentId: string; taskId: string };
type Credential = { id: string; sessionId: string; workerId: string; appId: string; raw: string };

let holder: string;
let s: string;

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  process.env[PERSONAL] = 'true';
  await cleanDb(db);
  s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `hol-${s}`, roles: ['READER'] } })).id;
  await recordCredentialSwitchOn(db);
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

const person = (userId = holder, extra: Record<string, unknown> = {}) => ({ db, userId, roles: ['READER'], clientId: `user:${userId}`, ...extra }) as unknown as Context;
/** The context the token step builds for a live credential (`auth.ts`, `resolveWorkerSessionCredential`). */
const asCredential = (c: Credential) =>
  ({ db, userId: holder, roles: [], appId: c.appId, sessionId: c.sessionId, workerCredential: { id: c.id, sessionId: c.sessionId, workerId: c.workerId } }) as unknown as Context;

/** An App with an installed, served Agent and a runnable task in a memory of the same owner. The holder runs it as an owner. */
async function app(owner: { organizationId: string } | { ownerUserId: string }, name: string): Promise<App> {
  const row = await db.app.create({ data: { ...owner, name, urn: `${name}-${s}.test:app` } });
  if ('organizationId' in owner) await db.appMember.create({ data: { appId: row.id, userId: holder, role: 'owner' } });
  else if (owner.ownerUserId !== holder) await db.appMember.create({ data: { appId: row.id, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { ...owner, name: `${name} agent`, urn: `hrn:agent:${name}-${s}` } });
  await db.appAgent.create({ data: { appId: row.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'You run.');
  // An organization's task memory is PUBLIC, so every caller reads it: one who cannot is answered as for a missing node
  // before the launch door is reported (hadron-internal#223), and the organization pins are about the door's own refusal.
  const memory = 'organizationId' in owner
    ? await db.memory.create({ data: { name: `${name} tasks`, urn: `${name}-${s}.test:tasks`, organizationId: owner.organizationId, class: 'knowledge', visibility: 'PUBLIC' } })
    : await db.memory.create({ data: { name: `${name} tasks`, urn: `${name}-${s}.test:tasks`, class: 'app', appId: row.id, ownerUserId: owner.ownerUserId } });
  if (!('organizationId' in owner)) await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const task = await db.node.create({ data: { memoryId: memory.id, loc: 'tasks:run', name: 'Run', isRunnable: true, nodeType: 'task', content: 'Process {{importedNodeUrn}}' } });
  return { id: row.id, agentId: agent.id, taskId: task.id };
}

async function org(name: string): Promise<string> {
  const id = (await db.organization.create({ data: { name, urn: `${name}-${s}.test` } })).id;
  await db.orgMember.create({ data: { organizationId: id, userId: holder, role: 'ADMIN' } });
  return id;
}

/** A worker of `target` bound by the holder: its credential, as the bind issued it. `via` is the holder's own context. */
async function credentialOf(target: App, via: Context = person()): Promise<Credential> {
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: target.id, agentId: target.agentId, name: `W${generateId().slice(-12)}`, slug: `w-${generateId().slice(-6)}`, role: 'engineer' } })).id;
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: target.id } }, via);
  const row = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session.id } });
  return { id: row.id, sessionId: session.id, workerId, appId: target.id, raw: S.credential(session) as string };
}

const runTask = (target: App, ctx: Context) => M.runTask({}, { nodeRef: target.taskId, appRef: target.id }, ctx);
/** `triggerAppRun` on the same task: it reports the launch door before it judges the entry (hadron-internal#223). */
const trigger = async (target: App, ctx: Context) => {
  const node = await db.node.findUniqueOrThrow({ where: { id: target.taskId }, select: { loc: true, memory: { select: { urn: true } } } });
  return M.triggerAppRun({}, { input: { appRef: target.id, entryNodeUrn: `hrn:node:${node.memory.urn}:${node.loc}` } }, ctx);
};
const MISSING = 'NODE_NOT_FOUND: nothing found for the given ref.';
const importNode = async (target: App, ctx: Context, memoryRef: string) =>
  M.importNode({}, { input: { memoryRef, loc: `clips:c${generateId().slice(-6)}`, content: '# Imported', contentType: 'text/markdown', taskRef: target.taskId, appRef: target.id } }, ctx);
const codeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'OK', (e: { extensions?: { code?: string }; message?: string }) => e.extensions?.code ?? e.message ?? String(e));

describe('#7701 item 15: the credential starts a run only on an App of its own App\'s owner (QMG A)', () => {
  it('organization: another App of the same organization runs; an App of another organization the holder may launch is refused', async () => {
    const [o1, o2] = [await org('own'), await org('other')];
    const [home, sibling, foreign] = [await app({ organizationId: o1 }, 'home'), await app({ organizationId: o1 }, 'sibling'), await app({ organizationId: o2 }, 'foreign')];
    const c = await credentialOf(home);
    // The holder, as themself, launches all three: the refusal below is the credential's bound, not the holder's.
    for (const target of [home, sibling, foreign]) expect(await codeOf(runTask(target, person())), target.id).toBe('OK');
    const before = await db.appRun.count();
    expect(await codeOf(runTask(sibling, asCredential(c)))).toBe('OK');
    expect(await codeOf(runTask(foreign, asCredential(c)))).toBe('FORBIDDEN');
    expect(await db.appRun.count()).toBe(before + 1);
    expect(await db.appRun.count({ where: { appId: foreign.id } })).toBe(1); // the holder's own run only
    // A credential with a blank id is still a credential: refused, never read as the holder (blind P3 at 98212232).
    const blank = { ...asCredential(c), workerCredential: { id: '', sessionId: c.sessionId, workerId: c.workerId } } as unknown as Context;
    expect(await codeOf(runTask(sibling, blank))).toBe('FORBIDDEN');
    // And on the participation predicate (local delta P3 at 56e69703): a blank id takes part in nothing, where the real
    // credential and its holder take part in their own App.
    const homeRow = await db.app.findUniqueOrThrow({ where: { id: home.id }, select: { id: true, organizationId: true, ownerUserId: true } });
    expect(await isAppParticipant(person(), homeRow)).toBe(true);
    expect(await isAppParticipant(asCredential(c), homeRow)).toBe(true);
    expect(await isAppParticipant(blank, homeRow)).toBe(false);
  });

  it('organization: importNode into another organization\'s App writes no node and starts no run', async () => {
    const [o1, o2] = [await org('own'), await org('other')];
    const [home, sibling, foreign] = [await app({ organizationId: o1 }, 'home'), await app({ organizationId: o1 }, 'sibling'), await app({ organizationId: o2 }, 'foreign')];
    const c = await credentialOf(home);
    const target = (await db.memory.create({ data: { name: 'clips', urn: `clips-${s}.test:clips`, organizationId: o1, class: 'knowledge' } })).id;
    expect(await codeOf(importNode(sibling, asCredential(c), target))).toBe('OK');
    const [nodes, runs] = [await db.node.count({ where: { memoryId: target } }), await db.appRun.count()];
    expect(await codeOf(importNode(foreign, asCredential(c), target))).toBe('FORBIDDEN');
    expect([await db.node.count({ where: { memoryId: target } }), await db.appRun.count()]).toEqual([nodes, runs]);
    expect(await codeOf(importNode(foreign, person(), target))).toBe('OK'); // the holder may
  });

  it('person: another App of the same person runs; an App of another person the holder manages, and an organization\'s App, are refused', async () => {
    const other = (await db.user.create({ data: { handle: `oth-${s}`, roles: ['READER'] } })).id;
    const o1 = await org('own');
    const [home, sibling, theirs, orgApp] = [
      await app({ ownerUserId: holder }, 'home'), await app({ ownerUserId: holder }, 'sibling'),
      await app({ ownerUserId: other }, 'theirs'), await app({ organizationId: o1 }, 'orgapp'),
    ];
    const c = await credentialOf(home);
    // The holder, as themself, launches every one of them: each refusal below is the credential's bound.
    for (const target of [home, sibling, theirs, orgApp]) expect(await codeOf(runTask(target, person())), target.id).toBe('OK');
    const before = await db.appRun.count();
    expect(await codeOf(runTask(sibling, asCredential(c)))).toBe('OK');
    // triggerAppRun reports the launch door first, so it shows the credential's bound on every App it does not reach.
    for (const target of [theirs, orgApp]) expect(await codeOf(trigger(target, asCredential(c))), target.id).toBe('FORBIDDEN');
    // runTask answers a task the caller cannot read, on an App they get no run from, as a missing node (hadron-internal#223).
    expect(await codeOf(runTask(theirs, asCredential(c)))).toBe('NOT_FOUND');
    expect(await codeOf(runTask(orgApp, asCredential(c)))).toBe('FORBIDDEN'); // PUBLIC: the door's own refusal
    expect(await db.appRun.count()).toBe(before + 1);
    // And the other way round: an organization's credential does not reach the holder's own person App.
    const fromOrg = await credentialOf(orgApp);
    expect(await codeOf(trigger(home, asCredential(fromOrg)))).toBe('FORBIDDEN');
    expect(await codeOf(runTask(home, asCredential(fromOrg)))).toBe('NOT_FOUND');
  });

  it('person: importNode into another person\'s App writes no node and starts no run', async () => {
    const other = (await db.user.create({ data: { handle: `oth-${s}`, roles: ['READER'] } })).id;
    const [home, theirs] = [await app({ ownerUserId: holder }, 'home'), await app({ ownerUserId: other }, 'theirs')];
    const c = await credentialOf(home);
    const homeMemory = (await db.memory.findFirstOrThrow({ where: { appId: home.id } })).id;
    const [nodes, runs] = [await db.node.count({ where: { memoryId: homeMemory } }), await db.appRun.count()];
    expect(await codeOf(importNode(theirs, asCredential(c), homeMemory))).toBe(MISSING);
    expect([await db.node.count({ where: { memoryId: homeMemory } }), await db.appRun.count()]).toEqual([nodes, runs]);
    expect(await codeOf(importNode(theirs, person(), homeMemory))).toBe('OK'); // the holder may
  });
});

describe('#7701 item 2: the credential is read again inside the authorized transaction', () => {
  /** The token step for `c` (as the middleware asks it), then `revoke`, then a write under the holder's anchor. */
  async function writeAfter(c: Credential, revoke: () => Promise<unknown>): Promise<string> {
    const answer = await acceptWorkerSessionCredential(db, c.raw);
    expect(answer.live).toBe(true);
    const ctx = asCredential(c);
    await revoke();
    let wrote = false;
    const result = await codeOf(withAuthorizedTx(ctx, [{ kind: 'user', id: holder }], async () => { wrote = true; }, async () => {}));
    expect(wrote).toBe(result === 'OK');
    return result;
  }
  let home: App;
  beforeEach(async () => {
    home = await app({ organizationId: await org('own') }, 'home');
  });

  it('a live credential writes (control)', async () => {
    expect(await writeAfter(await credentialOf(home), async () => {})).toBe('OK');
  });

  it('refuses when its session ended after the token step', async () => {
    const c = await credentialOf(home);
    expect(await writeAfter(c, () => db.session.update({ where: { id: c.sessionId }, data: { endedAt: new Date() } }))).toBe('FORBIDDEN');
  });

  it('refuses when its worker changed hands after the token step', async () => {
    const c = await credentialOf(home);
    const other = (await db.user.create({ data: { handle: `new-${s}`, roles: ['READER'] } })).id;
    expect(await writeAfter(c, () => db.worker.update({ where: { id: c.workerId }, data: { heldByUserId: other, heldAt: new Date() } }))).toBe('FORBIDDEN');
  });

  it('refuses when its holder lost access to the App after the token step', async () => {
    const c = await credentialOf(home);
    expect(await writeAfter(c, async () => {
      await db.appMember.deleteMany({ where: { appId: home.id, userId: holder } });
      // Every member of an organization takes part in its Apps, so the loss is the membership itself, revoked.
      await db.orgMember.updateMany({ where: { userId: holder }, data: { deletedAt: new Date() } });
    })).toBe('FORBIDDEN');
  });

  it('refuses when what it was issued from was withdrawn after the token step', async () => {
    const minted = await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' });
    const keyId = (await db.userApiKey.findFirstOrThrow({ where: { userId: holder } })).id;
    const c = await credentialOf(home, person(holder, { apiKeyId: keyId }));
    expect(minted.rawKey).toBeTruthy();
    expect(await writeAfter(c, () => db.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } }))).toBe('FORBIDDEN');
  });
});

/** Settles to 'done' when `p` settles within `ms`, else 'waiting' (on correct code a waiting party never settles in time). */
const within = (p: Promise<unknown>, ms = 400): Promise<'done' | 'waiting'> =>
  Promise.race([p.then(() => 'done' as const, () => 'done' as const), new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), ms))]);

/**
 * Whether a transaction of this test's database waits for a row lock now (blind delta P3 at 56e69703): seen in pg_locks,
 * so a slow statement that waits for nothing is not taken for contention. Polls for up to 2 s.
 */
async function waitsOnARow(): Promise<boolean> {
  for (let tries = 0; tries < 40; tries++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE a.datname = current_database() AND NOT l.granted AND l.locktype IN ('transactionid', 'tuple')`;
    if (waiting > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** A gate: `open()` releases every `wait`. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe('#7701 item 2 (blind P2s): the re-check is ordered against an end that does not stamp the credential', () => {
  let home: App;
  beforeEach(async () => {
    home = await app({ organizationId: await org('own') }, 'home');
  });
  const write = (c: Credential, onInside: () => void = () => {}, hold: Promise<void> = Promise.resolve()) =>
    codeOf(withAuthorizedTx(asCredential(c), [{ kind: 'user', id: holder }], async () => {}, async () => { onInside(); await hold; }, { timeout: 30_000 }));
  /** `change` runs in its own transaction and holds its row until `release` opens; resolves when it committed. */
  const revoker = (change: (tx: Prisma.TransactionClient) => Promise<unknown>, held: () => void, release: Promise<void>) =>
    db.$transaction(async (tx) => { await change(tx); held(); await release; }, { timeout: 30_000 });

  /** What the credential was issued from: the person's token, a login key, a sign-in, or a login key minted in a sign-in. */
  type Lineage = 'token' | 'key' | 'sign-in' | 'key-of-sign-in';
  /** The sign-in the credential descends from, directly or through its key (blind delta P3 at 56e69703: the sign-in lock). */
  const signInOf = async (tx: Prisma.TransactionClient, c: Credential): Promise<string> => {
    const row = await tx.workerSessionCredential.findUniqueOrThrow({ where: { id: c.id } });
    if (row.lineageSignInId) return row.lineageSignInId;
    return (await tx.userApiKey.findUniqueOrThrow({ where: { id: row.lineageUserApiKeyId! } })).originSignInId!;
  };
  const endSignIn = (c: Credential) => async (tx: Prisma.TransactionClient) =>
    tx.signIn.update({ where: { id: await signInOf(tx, c) }, data: { endedAt: new Date(), endReason: 'signout' } });
  const ends: Array<[string, (c: Credential, other: string) => (tx: Prisma.TransactionClient) => Promise<unknown>, Lineage]> = [
    ['its worker changes hands', (c, other) => (tx) => tx.worker.update({ where: { id: c.workerId }, data: { heldByUserId: other, heldAt: new Date() } }), 'token'],
    ['the key it was issued from is revoked', (c) => async (tx) => {
      const keyId = (await tx.workerSessionCredential.findUniqueOrThrow({ where: { id: c.id } })).lineageUserApiKeyId!;
      return tx.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    }, 'key'],
    ['the sign-in it was issued from ends', endSignIn, 'sign-in'],
    ['the sign-in its key was minted in ends', endSignIn, 'key-of-sign-in'],
    // A rebind does not fire the session trigger (only an end or a delete does): the session's own lock orders it.
    ['its session is rebound to another person', (c, other) => (tx) => tx.session.update({ where: { id: c.sessionId }, data: { userId: other } }), 'token'],
    // A door that ends it by stamping the credential alone (`stampMayNotHold`: a lost App, an uninstall): the credential's lock.
    ['a door stamps it (its holder may no longer hold the worker)', (c) => (tx) => tx.workerSessionCredential.update({ where: { id: c.id }, data: { revokedAt: new Date(), revokedReason: 'holder-may-not-hold' } }), 'token'],
  ];
  const issue = async (lineage: Lineage): Promise<Credential> => {
    if (lineage === 'token') return credentialOf(home);
    const signInId = lineage === 'key' ? null
      : (await db.signIn.create({ data: { userId: holder, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
    if (lineage === 'sign-in') return credentialOf(home, person(holder, { signInId }));
    // A key's sign-in root is set when it is minted and never changes (`user_api_keys_sign_in_root`).
    const keyId = signInId
      ? (await db.userApiKey.create({ data: { userId: holder, keyHash: hashUserApiKey(`${USER_API_KEY_PREFIX}${generateId()}`), keyPreview: 'test', oauthScopes: [], originSignInId: signInId } })).id
      : (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' }), (await db.userApiKey.findFirstOrThrow({ where: { userId: holder } })).id);
    // The key's own sign-in only: the request carries no sign-in of its own, so the credential's lineageSignInId is null.
    return credentialOf(home, person(holder, { apiKeyId: keyId }));
  };

  it.each(ends)('a revoker that has not committed when the check runs: the check waits, then refuses (%s)', async (_, end, lineage) => {
    const c = await issue(lineage);
    const other = (await db.user.create({ data: { handle: `new-${s}`, roles: ['READER'] } })).id;
    const held = gate(); const release = gate();
    const revoking = revoker(end(c, other), held.open, release.wait);
    await held.wait;
    let wrote = false;
    const writing = write(c, () => { wrote = true; });
    try {
      expect(await within(writing)).toBe('waiting'); // the check waits on the revoker's row
    } finally {
      release.open(); // on a failure too, so no transaction outlives this test and holds rows the next one needs
      await Promise.allSettled([revoking, writing]);
    }
    expect(await writing).toBe('FORBIDDEN');
    expect(wrote).toBe(false);
  }, 30_000);

  it.each(ends)('a revocation that starts after the check waits until the write commits (%s)', async (_, end, lineage) => {
    const c = await issue(lineage);
    const other = (await db.user.create({ data: { handle: `new-${s}`, roles: ['READER'] } })).id;
    const inside = gate(); const release = gate();
    const writing = write(c, inside.open, release.wait);
    await inside.wait; // the check has passed and the write is open
    const revoking = db.$transaction(async (tx) => end(c, other)(tx), { timeout: 30_000 });
    try {
      expect(await waitsOnARow()).toBe(true); // ordered after the write: it waits on a row the write holds
      expect(await within(revoking)).toBe('waiting');
    } finally {
      release.open();
      await Promise.allSettled([revoking, writing]);
    }
    expect(await writing).toBe('OK');
    await expect(revoking).resolves.toBeDefined(); // and the revocation then commits
  }, 30_000);

  it('a session end that starts after the check waits until the write commits', async () => {
    const c = await credentialOf(home);
    const inside = gate(); const release = gate();
    const writing = write(c, inside.open, release.wait);
    await inside.wait;
    // Prisma sends a query only when it is awaited: started here, so the poll below sees it wait.
    const ending = Promise.resolve(db.session.update({ where: { id: c.sessionId }, data: { endedAt: new Date() } }));
    try {
      expect(await waitsOnARow()).toBe(true);
      expect(await within(ending)).toBe('waiting');
    } finally {
      release.open();
      await Promise.allSettled([ending, writing]);
    }
    expect(await writing).toBe('OK');
    await expect(ending).resolves.toBeDefined();
    expect((await db.workerSessionCredential.findUniqueOrThrow({ where: { id: c.id } })).revokedReason).toBe('session-ended');
  }, 30_000);

  // Blind delta P3-3 at 56e69703: a door that goes on to lock the credential's worker FOR UPDATE (the lapsed-session resume
  // of the mentions mark, `resumeOwnLapsedSessionInTx`) must not deadlock with a second request of the same credential.
  // Under a share lock on the worker both pass the check, both upgrade, and one fails with 40P01.
  it('two writes of one credential that each go on to lock its worker FOR UPDATE both commit (no lock upgrade)', async () => {
    const c = await credentialOf(home);
    const first = gate(); const second = gate(); const go = gate();
    const upgrading = (inside: () => void) => codeOf(withAuthorizedTx(asCredential(c), [{ kind: 'user', id: holder }], async () => {}, async (tx) => {
      inside();
      await go.wait;
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${c.workerId} FOR UPDATE`;
    }, { timeout: 30_000 }));
    const one = upgrading(first.open);
    await first.wait; // the first has passed the check and holds its locks
    const two = upgrading(second.open);
    try {
      // The second waits at the check for the first's worker lock; it never reaches its body while the first is open.
      expect(await waitsOnARow()).toBe(true);
      expect(await within(second.wait)).toBe('waiting');
    } finally {
      go.open();
      await Promise.allSettled([one, two]);
    }
    expect(await Promise.all([one, two])).toEqual(['OK', 'OK']);
  }, 30_000);

  it('a read snapshot (no locks) refuses a credential that ended before it, and admits a live one', async () => {
    const snapshot = (c: Credential) => codeOf(db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return liveReadSnapshotContext(asCredential(c), tx);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
    const live = await credentialOf(home);
    expect(await snapshot(live)).toBe('OK');
    const ended = await credentialOf(home);
    await db.worker.update({ where: { id: ended.workerId }, data: { heldAt: new Date(Date.now() + 1000) } });
    expect(await snapshot(ended)).toBe('FORBIDDEN');
  });

  it('refuses when the switch is turned off between the token step and the write', async () => {
    const c = await credentialOf(home);
    expect((await acceptWorkerSessionCredential(db, c.raw)).live).toBe(true);
    process.env[SWITCH] = 'false';
    expect(await write(c)).toBe('FORBIDDEN');
  });
});

describe('#7701 item 14: importNode(taskRef:) into a personal memory is refused to the credential', () => {
  it('writes no node and starts no run, where its holder\'s own import does both', async () => {
    const home = await app({ organizationId: await org('own') }, 'home');
    const c = await credentialOf(home);
    const personal = (await db.memory.create({ data: { name: 'mine', urn: `mine-${s}.test:mine`, class: 'personal', userId: holder, ownerUserId: holder } })).id;
    const refused = await codeOf(importNode(home, asCredential(c), personal));
    // The personal memory reads as absent to the credential: a denial is an absence (cor:agt:020:08).
    expect(refused).toMatch(/^MEMORY_NOT_FOUND\b/);
    expect([await db.node.count({ where: { memoryId: personal } }), await db.appRun.count()]).toEqual([0, 0]);
    // Control: the holder, as themself, imports into their own personal memory and the run starts.
    expect(await codeOf(importNode(home, person(), personal))).toBe('OK');
    expect([await db.node.count({ where: { memoryId: personal } }), await db.appRun.count()]).toEqual([1, 1]);
  });
});

describe('#7701 item 4: the switch is refused at the start where S4\'s rule does not narrow a credential', () => {
  it('says so when it is on, does nothing when it is off, and refuses a register whose rule does not apply', () => {
    const lines: string[] = [];
    assertCredentialSwitchSafe((line) => lines.push(line));
    expect(lines).toEqual([expect.stringContaining('ACCEPTED')]);
    process.env[SWITCH] = 'TRUE'; // off: only the exact value `true` is on
    lines.length = 0;
    assertCredentialSwitchSafe((line) => lines.push(line));
    expect(lines).toEqual([]);
    process.env[SWITCH] = 'true';
    const rule = memoryAccessRules().sessionCredentialReach;
    const appliesTo = rule.appliesTo;
    rule.appliesTo = () => false; // a register whose S4 entry does not narrow a credential's caller
    try {
      expect(() => assertCredentialSwitchSafe(() => {})).toThrow(CredentialSwitchUnsafe);
    } finally {
      rule.appliesTo = appliesTo;
    }
  });
});

describe('#7701 item 8: isOrgAdminFor gives a credential no platform role', () => {
  it('admits the holder by their platform role, and never the credential', async () => {
    await db.user.update({ where: { id: holder }, data: { roles: ['READER', 'ADMIN'] } });
    const orgId = (await db.organization.create({ data: { name: 'x', urn: `x-${s}.test` } })).id; // the holder is no member
    expect(await isOrgAdminFor(db, holder, orgId, {})).toBe(true);
    expect(await isOrgAdminFor(db, holder, orgId, { workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })).toBe(false);
    expect(await isOrgAdminFor(db, holder, orgId, { impersonation: { orgId } })).toBe(false);
  });

  it('still admits a credential whose holder is the organization\'s ADMIN by membership (only the platform role is skipped)', async () => {
    const orgId = await org('own'); // the holder is its ADMIN member, with no platform role
    expect(await isOrgAdminFor(db, holder, orgId, { workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })).toBe(true);
  });
});

describe('#7701 item 3: App.viewerManages gives a credential no platform role (behind the actor check)', () => {
  it('answers false for an App its holder manages only as a platform ADMIN', async () => {
    const orgId = await org('own');
    await db.orgMember.updateMany({ where: { userId: holder }, data: { role: 'CONTRIBUTOR' } });
    const home = await app({ organizationId: orgId }, 'home');
    const c = await credentialOf(home);
    const sibling = (await db.app.create({ data: { organizationId: orgId, name: 'sib', urn: `sib-${s}.test:app` } })).id;
    await db.user.update({ where: { id: holder }, data: { roles: ['READER', 'ADMIN'] } });
    expect(await loadViewerManages(person() as never, sibling)).toBe(true);
    expect(await loadViewerManages(asCredential(c) as never, sibling)).toBe(false);
  });
});

describe('#8224 item 5: App.viewerManages carries the credential into the manager fold', () => {
  it('a credential of one organization\'s App reads false on a sibling organization\'s App its holder administers; the holder as themself reads true', async () => {
    const home = await app({ organizationId: await org('own') }, 'home');
    const awayOrg = await org('away');
    const away = (await db.app.create({ data: { organizationId: awayOrg, name: 'away', urn: `away-${s}.test:app` } })).id;
    const c = await credentialOf(home);
    // Control: the holder manages the App of the other organization in their own right (ADMIN of both).
    expect(await loadViewerManages(person() as never, away)).toBe(true);
    // The credential is bound to the organization that owns its own App: reading `workerCredential` off the context, not
    // `null`, is what keeps the bound (a mutant that passes `null` here answers true).
    expect(await loadViewerManages(asCredential(c) as never, away)).toBe(false);
  });
});

describe('#8697: App.viewerManageSources carries the credential into the manager fold', () => {
  it('names the holder\'s claim on a sibling organization\'s App as themself and nothing for a credential of another organization\'s App', async () => {
    const home = await app({ organizationId: await org('own') }, 'home');
    const awayOrg = await org('away');
    const away = (await db.app.create({ data: { organizationId: awayOrg, name: 'away', urn: `away-${s}.test:app` } })).id;
    const c = await credentialOf(home);
    expect((await loadViewerManageSources(person() as never, away)).map((g) => g.source)).toEqual(['ORG_ROLE']);
    expect(await loadViewerManageSources(asCredential(c) as never, away)).toEqual([]);
  });
});

describe('#7701 item 9: the first switch-on does not deadlock with a door holding a credential FOR UPDATE', () => {
  it('lets both finish: the switch-on waits for the door', async () => {
    const c = await credentialOf(await app({ organizationId: await org('own') }, 'home'));
    await db.workerSessionCredentialSwitchOn.deleteMany({}); // so the next call is the first switch-on
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const door = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM worker_session_credentials WHERE id = ${c.id} FOR UPDATE`;
      locked();
      await released;
      await tx.workerSessionCredential.update({ where: { id: c.id }, data: { revokedAt: new Date(), revokedReason: 'holder-may-not-hold' } });
    }, { timeout: 30_000 });
    await isLocked;
    const switchOn = recordCredentialSwitchOn(db);
    // The switch-on is at its table lock: waiting for it (EXCLUSIVE conflicts with the door's ROW SHARE), seen in pg_locks
    // rather than after a fixed sleep (blind P3 at 98212232). A lock that does not conflict is granted at once and never
    // waits; the poll gives up after 2 s and the deadlock below shows it.
    for (let tries = 0; tries < 40; tries++) {
      const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE c.relname = 'worker_session_credentials' AND l.locktype = 'relation' AND NOT l.granted`;
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    release();
    const settled = await Promise.allSettled([door, switchOn]);
    expect(settled.map((r) => (r.status === 'rejected' ? String((r.reason as Error).message).slice(0, 120) : 'ok'))).toEqual(['ok', 'ok']);
    expect((await db.workerSessionCredential.findUniqueOrThrow({ where: { id: c.id } })).revokedReason).toBe('holder-may-not-hold');
  }, 30_000);
});

describe('#7701 item 10: why a credential is not live is logged, never the credential', () => {
  it('logs the reason of an ended one, and the same answer goes to the caller', async () => {
    const c = await credentialOf(await app({ organizationId: await org('own') }, 'home'));
    await db.session.update({ where: { id: c.sessionId }, data: { endedAt: new Date() } });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const req = { headers: { authorization: `Bearer ${c.raw}` }, ip: '127.0.0.1', get: () => undefined } as unknown as Request;
      const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db);
      expect([auth.userId, credentialStatus]).toEqual([undefined, 'refused']);
      const logged = info.mock.calls.filter(([line]) => line === 'worker-session-credential.refused');
      expect(logged).toEqual([['worker-session-credential.refused', { reason: 'session-ended' }]]);
      expect(JSON.stringify(info.mock.calls)).not.toContain(c.raw.slice(8));
    } finally {
      info.mockRestore();
    }
  });

  it('does not log a value no credential has (anyone can present one)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const req = { headers: { authorization: `Bearer hdr_wsc_${'0'.repeat(64)}` }, ip: '127.0.0.1', get: () => undefined } as unknown as Request;
      const { auth } = await resolveCredentialContextWithStatus(req, db);
      expect(auth.userId).toBeUndefined();
      expect(info.mock.calls.filter(([line]) => line === 'worker-session-credential.refused')).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it('logs why the re-check inside the transaction refused it (item 2), never the credential', async () => {
    const c = await credentialOf(await app({ organizationId: await org('own') }, 'home'));
    const other = (await db.user.create({ data: { handle: `new-${s}`, roles: ['READER'] } })).id;
    await db.worker.update({ where: { id: c.workerId }, data: { heldByUserId: other, heldAt: new Date() } });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(await codeOf(withAuthorizedTx(asCredential(c), [{ kind: 'user', id: holder }], async () => {}, async () => {}))).toBe('FORBIDDEN');
      expect(info.mock.calls.filter(([line]) => line === 'worker-session-credential.refused-in-tx'))
        .toEqual([['worker-session-credential.refused-in-tx', { reason: 'hold-changed' }]]);
      expect(JSON.stringify(info.mock.calls)).not.toContain(c.raw.slice(8));
    } finally {
      info.mockRestore();
    }
  });
});

describe('#7701 item 11: bindLineageOf answers no lineage for a worker session\'s credential', () => {
  it('is null for the credential, and the person\'s own token still has one', () => {
    expect(bindLineageOf({ workerCredential: null, userId: holder })).toEqual({ kind: 'token' });
    expect(bindLineageOf({ userId: holder, workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })).toBeNull();
  });
});
