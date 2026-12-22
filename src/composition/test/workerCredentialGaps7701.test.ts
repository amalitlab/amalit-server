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
import { acceptWorkerSessionCredential, recordCredentialSwitchOn } from '../../modules/platform/lib/workerSessionCredential.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { withAuthorizedTx } from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { bindLineageOf } from '../../modules/platform/lib/workerSessionCredential.js';
import { isOrgAdminFor } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { memoryAccessRules } from '../../modules/core/lib/auth/memoryAccessRules.js';
import { loadViewerManages } from '../../modules/platform/api/graphql/schema/resolvers.appViewerManages.js';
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
  const memory = 'organizationId' in owner
    ? await db.memory.create({ data: { name: `${name} tasks`, urn: `${name}-${s}.test:tasks`, organizationId: owner.organizationId, class: 'knowledge' } })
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
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: target.id, agentId: target.agentId, name: `W${generateId().slice(-4)}`, slug: `w-${generateId().slice(-6)}`, role: 'engineer' } })).id;
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: target.id } }, via);
  const row = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session.id } });
  return { id: row.id, sessionId: session.id, workerId, appId: target.id, raw: S.credential(session) as string };
}

const runTask = (target: App, ctx: Context) => M.runTask({}, { nodeRef: target.taskId, appRef: target.id }, ctx);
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
    for (const target of [sibling, theirs]) expect(await codeOf(runTask(target, person())), target.id).toBe('OK');
    const before = await db.appRun.count();
    expect(await codeOf(runTask(sibling, asCredential(c)))).toBe('OK');
    for (const target of [theirs, orgApp]) expect(await codeOf(runTask(target, asCredential(c))), target.id).toBe('FORBIDDEN');
    expect(await db.appRun.count()).toBe(before + 1);
    // And the other way round: an organization's credential does not reach the holder's own person App.
    const fromOrg = await credentialOf(orgApp);
    expect(await codeOf(runTask(home, asCredential(fromOrg)))).toBe('FORBIDDEN');
  });

  it('person: importNode into another person\'s App writes no node and starts no run', async () => {
    const other = (await db.user.create({ data: { handle: `oth-${s}`, roles: ['READER'] } })).id;
    const [home, theirs] = [await app({ ownerUserId: holder }, 'home'), await app({ ownerUserId: other }, 'theirs')];
    const c = await credentialOf(home);
    const homeMemory = (await db.memory.findFirstOrThrow({ where: { appId: home.id } })).id;
    const [nodes, runs] = [await db.node.count({ where: { memoryId: homeMemory } }), await db.appRun.count()];
    expect(await codeOf(importNode(theirs, asCredential(c), homeMemory))).toBe('FORBIDDEN');
    expect([await db.node.count({ where: { memoryId: homeMemory } }), await db.appRun.count()]).toEqual([nodes, runs]);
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

describe('#7701 item 14: importNode(taskRef:) into a personal memory is refused to the credential', () => {
  it('writes no node and starts no run, where its holder\'s own import does both', async () => {
    const home = await app({ organizationId: await org('own') }, 'home');
    const c = await credentialOf(home);
    const personal = (await db.memory.create({ data: { name: 'mine', urn: `mine-${s}.test:mine`, class: 'personal', userId: holder, ownerUserId: holder } })).id;
    const refused = await codeOf(importNode(home, asCredential(c), personal));
    expect(refused).not.toBe('OK');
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
    await new Promise((resolve) => setTimeout(resolve, 500)); // the switch-on is at its table lock: holding it, or waiting for it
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
});

describe('#7701 item 11: bindLineageOf answers no lineage for a worker session\'s credential', () => {
  it('is null for the credential, and the person\'s own token still has one', () => {
    expect(bindLineageOf({ userId: holder })).toEqual({ kind: 'token' });
    expect(bindLineageOf({ userId: holder, workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })).toBeNull();
  });
});
