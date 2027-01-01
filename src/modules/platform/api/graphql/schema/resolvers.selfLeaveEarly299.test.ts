/**
 * hadron-internal#299 and #300: a person leaving an App they hold no membership in.
 *
 * `removeAppMember` naming oneself (#299) and `leaveApp` (#300), for a person acting directly with no instruction, who
 * holds no membership row and (for `removeAppMember`) does not manage the App, are answered at once with today's answer,
 * while another transaction holds the App. The membership is read once on the primary; a member takes the door's
 * member-removal transaction. For `removeAppMember` every refusal of today stays; `leaveApp` refuses such a caller
 * nothing, as today.
 *
 * The race: a join that commits before the membership read is seen and removed; one that commits after it stays, and the
 * leave answers as today.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let other: { id: string; urn: string };
let app: { id: string };
let reader: string; // an organization CONTRIBUTOR: reaches the App (takes part in it), is not a member, does not manage it
let member: string;
let admin: string; // manages the App

const as = (userId: string, extra: Partial<Context> = {}): Context =>
  ({ workerCredential: null, db, userId, roles: ['READER'], ...extra } as unknown as Context);
const codeOf = (e: any) => e?.extensions?.code ?? e?.code;
const answer = (p: Promise<unknown>) => p.then(
  (v) => ({ code: 'OK', value: v as unknown }),
  (e: any) => ({ code: String(codeOf(e)), message: String(e?.message ?? e) }),
);
/** What `leaveApp` answers an App id that names no App (`resolveAppRef`, before any membership read), as today. */
const UNKNOWN_APP_REF = { code: 'APP_NOT_FOUND', message: 'APP_NOT_FOUND: nothing found for the given ref.' };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let seq = 0;
async function person(tag: string) {
  seq += 1;
  return (await db.user.create({ data: { id: generateId(), githubId: 299_000 + seq, githubUsername: `${tag}-${seq}`, handle: `${tag}-${generateId().slice(-6)}` } })).id;
}

/** Rows a leave could write: memberships and the App's team events (member-removed, instruction claims). */
const written = async () => ({
  members: await db.appMember.count(),
  events: await db.agentTeamEvent.count(),
});

/**
 * Runs `call` while another transaction holds what the locked path would wait for: the App's exclusive authority anchor,
 * or the App row FOR UPDATE. Answers the call's result, or 'waited' if it is still waiting after 3 s.
 */
async function whileHeld(hold: 'anchor' | 'row', appId: string, call: () => Promise<unknown>) {
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((r) => { held = r; });
  const holder = db.$transaction(async (tx) => {
    if (hold === 'anchor') await lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }], 'exclusive');
    else await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR UPDATE`;
    held();
    await new Promise<void>((r) => { release = r; });
  }, { timeout: 20_000 });
  await holding;
  const pending = answer(call());
  try {
    return await Promise.race([pending, sleep(3_000).then(() => 'waited' as const)]);
  } finally {
    release();
    await holder;
    await pending;
  }
}

/**
 * A db joined by `userId` at the leave's membership read: a membership row committed on another connection just BEFORE that
 * point, or just AFTER it returns. The point is the door's first transaction (`removeAppMember`: the snapshot with the read,
 * or today's locked transaction), or for `leaveApp` its first membership read or transaction, whichever comes first. The
 * reach check's own read (`removeAppMember`, before either) is not the point.
 */
function joiningDb(userId: string, appId: string, moment: 'before' | 'after', at: 'transaction' | 'read-or-transaction') {
  let fired = false;
  const join = async () => {
    if (fired) return;
    fired = true;
    await db.appMember.create({ data: { appId, userId, role: 'member' } });
  };
  const hooked = (fn: (...a: any[]) => Promise<unknown>) => async (...a: any[]) => {
    if (moment === 'before') await join();
    const out = await fn(...a);
    if (moment === 'after') await join();
    return out;
  };
  const appMember = new Proxy(db.appMember, {
    get(target, key) {
      const v = (target as any)[key];
      if (key === 'findUnique' && at === 'read-or-transaction' && !fired) return hooked(v.bind(target));
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return new Proxy(db, {
    get(target, key) {
      if (key === 'appMember') return appMember;
      const v = (target as any)[key];
      if (key === '$transaction' && !fired) return hooked(v.bind(target));
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as typeof db;
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-299', urn: `org-299-${generateId().slice(-6)}.example` } });
  other = await db.organization.create({ data: { id: generateId(), name: 'other-299', urn: `other-299-${generateId().slice(-6)}.example` } });
  reader = await person('reader');
  member = await person('member');
  admin = await person('admin');
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'app', urn: `${org.urn}:app` } as never });
  await db.appMember.create({ data: { appId: app.id, userId: member, role: 'member' } });
});

describe('hadron-internal#299: removeAppMember on oneself, not a member', () => {
  it('answers without waiting for the App anchor another transaction holds exclusively', async () => {
    const got = await whileHeld('anchor', app.id, () => M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader)));
    expect(got).toEqual({ code: 'OK', value: true });
  }, 20_000);

  it('answers without waiting for the App row another transaction holds FOR UPDATE', async () => {
    const got = await whileHeld('row', app.id, () => M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader)));
    expect(got).toEqual({ code: 'OK', value: true });
  }, 20_000);

  it('answers true, as today, and writes nothing', async () => {
    const before = await written();
    expect(await M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader))).toBe(true);
    expect(await written()).toEqual(before);
  });

  describe('every refusal of today stays', () => {
    /** What today's locked path answers each of these (its anchor liveness and live-credential checks), byte for byte. */
    const TODAYS_REFUSAL = { code: 'FORBIDDEN', message: 'Forbidden' };
    it('an uninstalled App the caller reaches', async () => {
      await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      const got = await answer(M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader)));
      expect(got).toEqual(TODAYS_REFUSAL);
    });

    it('a revoked API key', async () => {
      const key = await db.userApiKey.create({ data: { userId: reader, keyHash: `h-${generateId()}`, keyPreview: 'hdr_user_x', oauthScopes: [], revokedAt: new Date() } });
      const got = await answer(M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader, { apiKeyId: key.id } as Partial<Context>)));
      expect(got).toEqual(TODAYS_REFUSAL);
    });

    it('an ended sign-in', async () => {
      const signIn = await db.signIn.create({ data: { userId: reader, method: 'email', expiresAt: new Date(Date.now() + 3_600_000), endedAt: new Date(), endReason: 'test' } });
      const got = await answer(M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader, { signInId: signIn.id } as Partial<Context>)));
      expect(got).toEqual(TODAYS_REFUSAL);
    });
  });

  describe('as today', () => {
    it('a member removing themselves: the row goes and member-removed is appended', async () => {
      expect(await M.removeAppMember(null, { appRef: app.id, userRef: member }, as(member))).toBe(true);
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: member } } })).toBeNull();
      expect(await db.agentTeamEvent.count({ where: { appId: app.id, type: 'member.removed' } })).toBe(1);
    });

    it('a manager removing a member', async () => {
      expect(await M.removeAppMember(null, { appRef: app.id, userRef: member }, as(admin))).toBe(true);
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: member } } })).toBeNull();
    });

    it('a manager naming themselves keeps the locked path (waits for the anchor)', async () => {
      const got = await whileHeld('anchor', app.id, () => M.removeAppMember(null, { appRef: app.id, userRef: admin }, as(admin)));
      expect(got).toBe('waited');
    }, 20_000);
  });

  describe('the race', () => {
    it('an owner change between the first checks and the snapshot refuses as the transaction does', async () => {
      let moved = false;
      const racing = new Proxy(db, {
        get(target, key) {
          const v = (target as any)[key];
          if (key === '$transaction' && !moved) {
            return async (...a: any[]) => {
              moved = true;
              await db.app.update({ where: { id: app.id }, data: { organizationId: other.id } });
              return v.apply(target, a);
            };
          }
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as typeof db;
      const got = await answer(M.removeAppMember(null, { appRef: app.id, userRef: reader }, as(reader, { db: racing } as Partial<Context>)));
      expect(got).toEqual({ code: 'undefined', message: 'App ownership changed; retry member management' });
    });

    it('a join that commits before the membership read is seen, and removed under the anchors', async () => {
      const ctx = as(reader, { db: joiningDb(reader, app.id, 'before', 'transaction') } as Partial<Context>);
      expect(await M.removeAppMember(null, { appRef: app.id, userRef: reader }, ctx)).toBe(true);
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: reader } } })).toBeNull();
    });

    it('a join that commits after it stays, and the leave answers true', async () => {
      const ctx = as(reader, { db: joiningDb(reader, app.id, 'after', 'transaction') } as Partial<Context>);
      expect(await M.removeAppMember(null, { appRef: app.id, userRef: reader }, ctx)).toBe(true);
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: reader } } })).not.toBeNull();
    });
  });
});

describe('hadron-internal#300: leaveApp, not a member', () => {
  it('answers without waiting for the App anchor another transaction holds exclusively', async () => {
    const got = await whileHeld('anchor', app.id, () => M.leaveApp({}, { appRef: app.id }, as(reader)));
    expect(got).toEqual({ code: 'OK', value: { appId: app.id, userId: reader } });
  }, 20_000);

  it('an App id that names no App: the same refusal as today, nothing written', async () => {
    const before = await written();
    const got = await answer(M.leaveApp({}, { appRef: generateId() }, as(reader)));
    expect(got).toEqual(UNKNOWN_APP_REF);
    expect(await written()).toEqual(before);
  });

  it("answers today's payload and writes nothing, an App of another organization included", async () => {
    const elsewhere = await db.app.create({ data: { id: generateId(), organizationId: other.id, name: 'x', urn: `${other.urn}:x` } as never });
    const before = await written();
    expect(await M.leaveApp({}, { appRef: app.id }, as(reader))).toEqual({ appId: app.id, userId: reader });
    expect(await M.leaveApp({}, { appRef: elsewhere.id }, as(reader))).toEqual({ appId: elsewhere.id, userId: reader });
    expect(await written()).toEqual(before);
  });

  describe('as today', () => {
    it('a member leaving: the row goes', async () => {
      expect(await M.leaveApp({}, { appRef: app.id }, as(member))).toEqual({ appId: app.id, userId: member });
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: member } } })).toBeNull();
    });

    it('a member leaving an uninstalled App: the row goes', async () => {
      await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      expect(await M.leaveApp({}, { appRef: app.id }, as(member))).toEqual({ appId: app.id, userId: member });
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: member } } })).toBeNull();
    });

    it('a member keeps the locked path (waits for the anchor)', async () => {
      const got = await whileHeld('anchor', app.id, () => M.leaveApp({}, { appRef: app.id }, as(member)));
      expect(got).toBe('waited');
    }, 20_000);
  });

  describe('the race', () => {
    it('a join that commits before the membership read is seen, and removed under the anchors', async () => {
      const ctx = as(reader, { db: joiningDb(reader, app.id, 'before', 'read-or-transaction') } as Partial<Context>);
      expect(await M.leaveApp({}, { appRef: app.id }, ctx)).toEqual({ appId: app.id, userId: reader });
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: reader } } })).toBeNull();
    });

    it('a join that commits after it stays, and the leave answers as today', async () => {
      const ctx = as(reader, { db: joiningDb(reader, app.id, 'after', 'read-or-transaction') } as Partial<Context>);
      expect(await M.leaveApp({}, { appRef: app.id }, ctx)).toEqual({ appId: app.id, userId: reader });
      expect(await db.appMember.findUnique({ where: { appId_userId: { appId: app.id, userId: reader } } })).not.toBeNull();
    });
  });
});

describe('a worker session or an instruction keeps the locked path (waits for the anchor), not a member', () => {
  let session: { id: string };
  beforeEach(async () => {
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Current', personaRole: 'server-engineer' }, as(admin));
    await db.node.create({ data: { memoryId: agent.systemMemoryId, loc: 'roles', name: 'Roles', nodeType: 'info' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await serveAgentBootPrompt(db, agent.id, '{{worker.name}} {{worker.role}}');
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Caller', slug: 'caller', heldByUserId: reader } });
    session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: reader, tool: 'vitest' } });
    const { ensureTestAction, insertGrantUnguarded, raw, DB_NOW } = await import('../../../test/grantFixtures3668.js');
    await ensureTestAction('app.members');
    await insertGrantUnguarded({ appId: app.id, userId: reader } as never, {
      user_id: null, agent_id: agent.id, action: 'app.members', action_values: {}, max_uses: null,
      activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: admin, issuer_user_id: admin,
    } as never);
  });
  const bound = () => as(reader, { sessionId: session.id } as Partial<Context>);

  it('removeAppMember on oneself from a worker session with a grant', async () => {
    expect(await whileHeld('anchor', app.id, () => M.removeAppMember(null, { appRef: app.id, userRef: reader }, bound()))).toBe('waited');
  }, 20_000);

  it('leaveApp from a worker session with a grant', async () => {
    expect(await whileHeld('anchor', app.id, () => M.leaveApp({}, { appRef: app.id }, bound()))).toBe('waited');
  }, 20_000);

  it('leaveApp by a person who passes an instruction', async () => {
    const instruction = { kind: 'LIVE_CHAT', ref: 'client-chat:turn-300' };
    expect(await whileHeld('anchor', app.id, () => M.leaveApp({}, { appRef: app.id, instruction }, as(reader)))).toBe('waited');
  }, 20_000);

  it('removeAppMember on oneself by a person who passes an instruction', async () => {
    const instruction = { kind: 'LIVE_CHAT', ref: 'client-chat:turn-299' };
    expect(await whileHeld('anchor', app.id, () => M.removeAppMember(null, { appRef: app.id, userRef: reader, instruction }, as(reader)))).toBe('waited');
  }, 20_000);
});
