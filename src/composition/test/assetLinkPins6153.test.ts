/**
 * #6153 (S7): pins for the switch of an asset's public link on an `app` memory (`core/lib/asset/publicLink.ts`), the
 * door whose App case `core` asks a module above for. Written against the door as it was BEFORE the slot, and kept
 * unchanged after it: every decision, lock, statement order, refusal and recorded event stays what it was.
 *
 * - Who may switch: a manager of the App (an owner-role member, an organization admin), never a plain member; a worker
 *   session of a manager only on a valid instruction (judged on its holder), never without one, never an unheld,
 *   retired or ended one; never an impersonation or an App key; never on the memory of a deleted or uninstalled App,
 *   a session's memory, a worker's working memory, an install memory or an encrypted memory.
 * - The read side (`Asset.canManagePublicLink`) answers as the switch's headless decision: a worker session never
 *   manages an App memory's link on a read; `Asset.publicLinkAvailable` is only the deployment switch.
 * - The statements of the switch's transaction, in order (a client that records every statement on the transaction
 *   and every raw statement on the request's client): the anchors, the worker's assignment lock, the deciding
 *   memberships (`users`, `org_members`, `app_members`), then for an instructed act the worker's and session's rows,
 *   the asset's row, the write, the audit and the one team event; a person's act takes no worker lock and records none.
 * - The locks are held by the switch's transaction (two connections): a demotion, a held worker lock, a worker's
 *   release and a change of the session's Agent each make the switch wait and then decide on what committed.
 * - The record: exactly one event for an instructed act that changes the flag, none for a person's act or a no-op; a
 *   failure at the commit, after the record, rolls it back with the rest.
 *
 * No module is mocked.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { requestActorStorage } from '../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as {
  setAssetPublicLink: (p: unknown, a: { assetRef: string; enabled: boolean; instruction?: unknown }, c: Context) => Promise<{ id: string; publicLinkEnabled: boolean }>;
};
const A = (resolvers as unknown as { Asset: Record<string, (a: unknown, args: unknown, c: Context) => unknown> }).Asset;

type F = {
  holder: string; admin: string; member: string; org: string; app: string; agent: string; agent2: string;
  worker: string; session: string; team: string; asset: string;
};
let f: F;
let n = 0;
const live = { kind: 'LIVE_CHAT', ref: 'client-chat:turn-6153' };
const ctxOf = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
const bound = (extra: Partial<Context> = {}) => ctxOf(f.holder, { sessionId: f.session, ...extra });
/** The transport binds the session's worker as the request actor; a context with no session is the person. */
const asWorker = <T>(run: () => Promise<T>, workerId = f.worker, agentId: string | null = f.agent) =>
  requestActorStorage.run({ workerId, agentId }, run);
const call = (c: Context, enabled = true, instruction: unknown = null, assetRef = f.asset) => M.setAssetPublicLink({}, { assetRef, enabled, instruction }, c);
const instructed = (enabled = true, c: Context = bound(), instruction: unknown = live) => asWorker(() => call(c, enabled, instruction));
const outcome = async (p: Promise<unknown>): Promise<{ code: string; message?: string }> => {
  try { await p; return { code: 'RESOLVED' }; } catch (e) {
    const err = e as Error & { code?: string; extensions?: { code?: string } };
    return { code: err.code ?? err.extensions?.code ?? 'UNCODED', message: err.message };
  }
};
const flag = async (asset = f.asset) => (await db.asset.findUniqueOrThrow({ where: { id: asset } })).publicLinkEnabled;
const events = () => db.agentTeamEvent.findMany({ where: { appId: f.app }, orderBy: { id: 'asc' } });
const snapshot = async () => ({
  assets: await db.asset.findMany({ orderBy: { id: 'asc' } }),
  audits: await db.assetPublicLinkAudit.findMany({ orderBy: { id: 'asc' } }),
  events: await db.agentTeamEvent.findMany({ orderBy: { id: 'asc' } }),
});

async function mkAsset(memoryId: string): Promise<string> {
  const id = generateId();
  await db.asset.create({ data: { id, memoryId, filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${id}`, scanStatus: 'CLEAN' } });
  return id;
}
async function mkMemory(data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, urn: `al6153-${++n}.test:m${n}`, name: `m${n}`, ...data } as never });
  return id;
}

beforeEach(async () => {
  await cleanDb(db);
  const user = async (handle: string) => (await db.user.create({ data: { handle: `al6153-${handle}-${++n}`, roles: ['READER'] } })).id;
  const holder = await user('holder');
  const admin = await user('admin');
  const member = await user('member');
  const org = (await db.organization.create({ data: { name: 'AL', urn: `al6153-${++n}.test` } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org, userId: holder, role: 'CONTRIBUTOR' },
    { organizationId: org, userId: admin, role: 'ADMIN' },
    { organizationId: org, userId: member, role: 'CONTRIBUTOR' },
  ] });
  const app = (await db.app.create({ data: { organizationId: org, name: 'Team', urn: `al6153-${++n}.test:team` } })).id;
  await db.appMember.createMany({ data: [{ appId: app, userId: holder, role: 'owner' }, { appId: app, userId: member, role: 'member' }] });
  const agent = (await db.agent.create({ data: { id: generateId(), organizationId: org, urn: `al6153-${++n}.test:agent`, name: 'Agent' } })).id;
  const agent2 = (await db.agent.create({ data: { id: generateId(), organizationId: org, urn: `al6153-${++n}.test:agent2`, name: 'Agent2' } })).id;
  await db.appAgent.createMany({ data: [{ appId: app, agentId: agent }, { appId: app, agentId: agent2 }] });
  const worker = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app, agentId: agent, name: 'Caller', slug: `caller-${n}`, heldByUserId: holder } })).id;
  const session = (await db.session.create({ data: { id: generateId(), appId: app, agentId: agent, workerId: worker, userId: holder, tool: 'vitest' } })).id;
  const team = await mkMemory({ class: 'app', appId: app, organizationId: org });
  const asset = await mkAsset(team);
  f = { holder, admin, member, org, app, agent, agent2, worker, session, team, asset };
});

describe('who may switch the link of an asset in an app memory', () => {
  it('a manager of the App switches it, as a person: an owner-role member and an organization admin; no team event', async () => {
    expect((await call(ctxOf(f.holder))).publicLinkEnabled).toBe(true);
    expect((await call(ctxOf(f.admin), false)).publicLinkEnabled).toBe(false);
    expect(await events()).toEqual([]);
  });

  it('a plain member of the App is refused, PERMISSION_DENIED, and nothing is written', async () => {
    const before = await snapshot();
    expect(await outcome(call(ctxOf(f.member)))).toEqual({ code: 'PERMISSION_DENIED', message: 'caller does not manage this asset\'s memory' });
    expect(await snapshot()).toEqual(before);
  });

  it('the manager\'s worker session on a valid instruction switches it, attributed to the holder, with one team event', async () => {
    expect((await instructed()).publicLinkEnabled).toBe(true);
    const audits = await db.assetPublicLinkAudit.findMany();
    expect(audits.map((a) => [a.actorUserId, a.enabled, a.previouslyEnabled])).toEqual([[f.holder, true, false]]);
    const es = await events();
    expect(es).toHaveLength(1);
    expect(es[0]).toMatchObject({ type: 'app.credential-act', actorUserId: f.holder, actorWorkerId: f.worker, actorAgentId: f.agent });
    expect(es[0]!.payload).toEqual({ act: 'asset.public-link', instruction: live });
  });

  const refusals: Array<[string, () => Promise<void> | void, () => Promise<unknown>, string]> = [
    ['the manager\'s worker session with no instruction', () => {}, () => instructed(true, bound(), null), 'PERMISSION_DENIED'],
    ['a worker actor with no persisted session, with an instruction', () => {}, () => asWorker(() => call(ctxOf(f.holder), true, live)), 'PERMISSION_DENIED'],
    ['an unheld worker', async () => { await db.worker.update({ where: { id: f.worker }, data: { heldByUserId: null } }); }, () => instructed(), 'PERMISSION_DENIED'],
    ['a retired worker', async () => { await db.worker.update({ where: { id: f.worker }, data: { retiredAt: new Date() } }); }, () => instructed(), 'PERMISSION_DENIED'],
    ['an ended session', async () => { await db.session.update({ where: { id: f.session }, data: { endedAt: new Date() } }); }, () => instructed(), 'PERMISSION_DENIED'],
    ['a holder demoted to a plain member, through the worker', async () => {
      await db.appMember.update({ where: { appId_userId: { appId: f.app, userId: f.holder } }, data: { role: 'member' } });
    }, () => instructed(), 'PERMISSION_DENIED'],
    ['an impersonation of the manager', () => {}, () => call(ctxOf(f.holder, { impersonation: { sessionId: generateId(), actorUserId: f.admin, orgId: f.org, expiresAt: new Date('2099-01-01') } } as never)), 'NOT_FOUND'],
    ['the App\'s key', () => {}, () => call({ db, appId: f.app, appKeyId: generateId(), roles: [] } as unknown as Context), 'UNAUTHENTICATED'],
  ];
  for (const [name, arrange, act, code] of refusals) {
    it(`${name} is refused (${code}) and nothing is written`, async () => {
      await arrange();
      const before = await snapshot();
      expect((await outcome(act())).code).toBe(code);
      expect(await snapshot()).toEqual(before);
    });
  }

  it('the memory of a deleted App, and of an uninstalled App, is refused to its manager, and canManagePublicLink is false', async () => {
    for (const change of [{ deletedAt: new Date() }, { uninstalledAt: new Date() }]) {
      await db.app.update({ where: { id: f.app }, data: { deletedAt: null, uninstalledAt: null, ...change } });
      const before = await snapshot();
      expect((await outcome(call(ctxOf(f.holder)))).code).toBe('NOT_FOUND');
      expect(await snapshot()).toEqual(before);
      expect(await A.canManagePublicLink!({ memoryId: f.team, deletedAt: null }, {}, ctxOf(f.holder))).toBe(false);
    }
  });

  it('a session\'s memory, a worker\'s working memory, an install memory and an encrypted app memory are refused to the manager', async () => {
    const session = await mkMemory({ class: 'app', appId: f.app, organizationId: f.org, userMemoryOfAgentId: f.agent });
    const working = await mkMemory({ class: 'app', appId: f.app, organizationId: f.org });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: f.app, agentId: f.agent, name: 'Wk', slug: `wk-${n}`, memoryId: working } });
    const install = await mkMemory({ class: 'system', appId: f.app, organizationId: f.org, installOfAgentId: f.agent, isInstallMemory: true });
    const encrypted = await mkMemory({ class: 'app', appId: f.app, organizationId: f.org, isEncrypted: true });
    const got: Array<[string, string]> = [];
    for (const [name, memoryId] of [['session', session], ['working', working], ['install', install], ['encrypted', encrypted]] as const) {
      const asset = await mkAsset(memoryId);
      const before = await snapshot();
      got.push([name, (await outcome(call(ctxOf(f.holder), true, null, asset))).code]);
      expect(await snapshot()).toEqual(before);
      expect(await A.canManagePublicLink!({ memoryId, deletedAt: null }, {}, ctxOf(f.holder))).toBe(false);
    }
    // The manager reads neither a session's memory nor a worker's working memory, so those are a missing asset to them.
    expect(got).toEqual([['session', 'NOT_FOUND'], ['working', 'NOT_FOUND'], ['install', 'PERMISSION_DENIED'], ['encrypted', 'PERMISSION_DENIED']]);
  });
});

describe('the read side never admits a worker without an instruction', () => {
  it('canManagePublicLink is true for the manager as a person and false for the manager\'s worker session, and for a plain member', async () => {
    const asset = { memoryId: f.team, deletedAt: null };
    expect(await A.canManagePublicLink!(asset, {}, ctxOf(f.holder))).toBe(true);
    expect(await asWorker(async () => A.canManagePublicLink!(asset, {}, bound()))).toBe(false);
    expect(await asWorker(async () => A.canManagePublicLink!(asset, {}, ctxOf(f.holder)))).toBe(false);
    expect(await A.canManagePublicLink!(asset, {}, ctxOf(f.member))).toBe(false);
  });

  it('publicLinkAvailable is the deployment switch alone, whoever asks', async () => {
    const row = await db.asset.findUniqueOrThrow({ where: { id: f.asset } });
    const was = process.env.ASSET_PUBLIC_HOTLINK_ENABLED;
    try {
      for (const on of [true, false]) {
        process.env.ASSET_PUBLIC_HOTLINK_ENABLED = on ? 'true' : 'false';
        for (const c of [ctxOf(f.holder), ctxOf(f.member), bound()]) expect(await asWorker(async () => A.publicLinkAvailable!(row, {}, c))).toBe(on);
      }
    } finally {
      if (was === undefined) delete process.env.ASSET_PUBLIC_HOTLINK_ENABLED; else process.env.ASSET_PUBLIC_HOTLINK_ENABLED = was;
    }
  });
});

// ── The statements of the switch's transaction ──

type Seen = { where: 'tx' | 'pool'; what: string };
const WRITES = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const norm = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ').trim();

/** A client that records every raw statement and every model write; inside `$transaction` the transaction's own client. */
function recorder(target: unknown, where: Seen['where'], seen: Seen[]): unknown {
  return new Proxy(target as object, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown;
      if (prop === '$queryRaw' || prop === '$executeRaw') {
        return (strings: TemplateStringsArray, ...values: unknown[]) => {
          seen.push({ where, what: norm(strings) });
          return (value as (s: TemplateStringsArray, ...v: unknown[]) => unknown).call(t, strings, ...values);
        };
      }
      if (prop === '$transaction') {
        return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
          (value as (f: (tx: unknown) => Promise<unknown>, o?: unknown) => Promise<unknown>).call(t, (tx) => fn(recorder(tx, 'tx', seen)), opts);
      }
      if (typeof prop === 'string' && !prop.startsWith('$') && value && typeof value === 'object') {
        return new Proxy(value as object, {
          get(model, method) {
            const fn = Reflect.get(model, method, model) as unknown;
            if (typeof fn !== 'function') return fn;
            return (...args: unknown[]) => {
              if (typeof method === 'string' && WRITES.has(method)) seen.push({ where, what: `${prop}.${method}` });
              return (fn as (...a: unknown[]) => unknown).apply(model, args);
            };
          },
        });
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  });
}

/** The locks and writes among what was seen: the statements that take a lock, and every model write. */
const locksAndWrites = (seen: Seen[]) => seen
  .filter((s) => /FOR (UPDATE|SHARE)|pg_advisory/i.test(s.what) || /\.(create|update|delete|upsert)/.test(s.what))
  .map((s) => `${s.where}: ${s.what
    .replace(/^SELECT pg_advisory_xact_lock_shared\(hashtext\(\?\), hashtext\(\?\)\)$/, 'anchor (advisory, shared)')
    .replace(/^SELECT pg_advisory_xact_lock\(hashtext\('agent-task-matcher:worker'\), hashtext\(\?\)\)$/, 'worker assignment lock (advisory)')}`);

async function recorded(run: (c: Context) => Promise<unknown>, extra: Partial<Context> = {}, userId = f.holder): Promise<string[]> {
  const seen: Seen[] = [];
  const c = { db: recorder(db, 'pool', seen), userId, roles: ['READER'], ...extra } as unknown as Context;
  await run(c);
  return locksAndWrites(seen);
}

const ANCHORS = [
  'tx: anchor (advisory, shared)', 'tx: anchor (advisory, shared)', 'tx: anchor (advisory, shared)', 'tx: anchor (advisory, shared)',
  'tx: SELECT id FROM organizations WHERE id = ? FOR SHARE',
  'tx: SELECT id FROM users WHERE id = ? FOR SHARE',
  'tx: SELECT id FROM apps WHERE id = ? FOR SHARE',
  'tx: SELECT id FROM memories WHERE id = ? FOR SHARE',
  'tx: SELECT organization_id, owner_user_id, user_id FROM memories WHERE id = ? FOR SHARE',
];
const DECIDING = [
  'tx: SELECT id FROM users WHERE id = ? FOR SHARE',
  'tx: SELECT user_id FROM org_members WHERE organization_id = ? AND user_id = ? FOR SHARE',
  'tx: SELECT user_id FROM app_members WHERE app_id = ? AND user_id = ? FOR SHARE',
  'tx: SELECT user_id FROM org_members WHERE organization_id = ? AND user_id = ? FOR SHARE',
];
const ASSET_WRITE = [
  'tx: SELECT memory_id, deleted_at, public_link_enabled FROM assets WHERE id = ? FOR UPDATE',
  'tx: asset.update',
  'tx: assetPublicLinkAudit.create',
];

describe('the statements of the switch\'s transaction, in order', () => {
  it('an instructed act: anchors, the worker\'s assignment lock, the deciding memberships, the worker and session rows, the asset, the audit, one team event', async () => {
    const got = await recorded((c) => asWorker(() => call(c, true, live)), { sessionId: f.session });
    expect(got).toEqual([
      ...ANCHORS,
      'tx: worker assignment lock (advisory)',
      ...DECIDING,
      'tx: SELECT id FROM workers WHERE id = ANY(?::text[]) ORDER BY id FOR UPDATE',
      'tx: SELECT id FROM sessions WHERE id = ? FOR SHARE',
      ...ASSET_WRITE,
      'tx: agentTeamEvent.create',
    ]);
    expect(await flag()).toBe(true);
  });

  it('an instructed no-op: the same locks, the audit, and no team event', async () => {
    await db.asset.update({ where: { id: f.asset }, data: { publicLinkEnabled: true } });
    const got = await recorded((c) => asWorker(() => call(c, true, live)), { sessionId: f.session });
    expect(got).toEqual([
      ...ANCHORS,
      'tx: worker assignment lock (advisory)',
      ...DECIDING,
      'tx: SELECT id FROM workers WHERE id = ANY(?::text[]) ORDER BY id FOR UPDATE',
      'tx: SELECT id FROM sessions WHERE id = ? FOR SHARE',
      ...ASSET_WRITE,
    ]);
  });

  it('a person\'s act: anchors, the deciding memberships, the asset, the audit; no worker lock, no team event', async () => {
    const got = await recorded((c) => call(c, true));
    expect(got).toEqual([...ANCHORS, ...DECIDING, ...ASSET_WRITE]);
    expect(await flag()).toBe(true);
  });

  it('a refused plain member: the anchors and the deciding memberships, then nothing more', async () => {
    const got = await recorded((c) => outcome(call(c, true)), {}, f.member);
    expect(got).toEqual([...ANCHORS, ...DECIDING]);
  });
});

// ── The locks are the transaction's: two connections ──

/** Hold `statements` uncommitted on another connection, start `during`, wait until PostgreSQL reports it parked on a lock, then commit. */
async function heldWhile(statements: (tx: typeof db) => Promise<unknown>, during: () => Promise<unknown>, lockType: 'Lock' = 'Lock') {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const holding = new Promise<void>((r) => { held = r; });
  const blocker = db.$transaction(async (tx) => { await statements(tx as unknown as typeof db); held(); await gate; }, { timeout: 60_000 });
  await holding;
  const result = outcome(during());
  let waiters = 0;
  try {
    for (let i = 0; i < 200 && waiters === 0; i++) {
      const [{ n: count }] = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = ${lockType} AND pid <> pg_backend_pid()`;
      waiters = Number(count);
      if (waiters === 0) await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    release();
    await blocker;
  }
  return { waited: waiters > 0, result: await result };
}

describe('the locks are held by the switch\'s transaction', () => {
  it('a demotion of the manager\'s App membership, uncommitted, makes the switch wait; it then decides on the demotion and refuses', async () => {
    const before = await snapshot();
    const got = await heldWhile(
      (tx) => tx.$executeRaw`UPDATE app_members SET role = 'member' WHERE app_id = ${f.app} AND user_id = ${f.holder}`,
      () => call(ctxOf(f.holder)),
    );
    expect(got).toEqual({ waited: true, result: { code: 'PERMISSION_DENIED', message: 'caller does not manage this asset\'s memory' } });
    expect(await snapshot()).toEqual(before);
  }, 30_000);

  it('an instructed act waits for another holder of the worker\'s assignment lock, then switches', async () => {
    const got = await heldWhile(
      (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('agent-task-matcher:worker'), hashtext(${f.worker}))`,
      () => instructed(),
    );
    expect(got).toEqual({ waited: true, result: { code: 'RESOLVED' } });
    expect(await events()).toHaveLength(1);
  }, 30_000);

  it('the worker released by its holder, uncommitted, makes an instructed act wait on the worker\'s row; it then refuses', async () => {
    const before = await snapshot();
    const got = await heldWhile(
      (tx) => tx.$executeRaw`UPDATE workers SET held_by_user_id = NULL WHERE id = ${f.worker}`,
      () => instructed(),
    );
    expect(got.waited).toBe(true);
    expect(got.result.code).toBe('PERMISSION_DENIED');
    expect(await snapshot()).toEqual(before);
  }, 30_000);

  it('the session\'s Agent changed while the act waits on the session\'s row: a different principal, refused', async () => {
    const before = await snapshot();
    const got = await heldWhile(
      (tx) => tx.$executeRaw`UPDATE sessions SET agent_id = ${f.agent2} WHERE id = ${f.session}`,
      () => instructed(),
    );
    expect(got.waited).toBe(true);
    expect(got.result.code).toBe('PERMISSION_DENIED');
    expect(await snapshot()).toEqual(before);
  }, 30_000);

  it('the session\'s Agent changed after the first admission and before the transaction: a different principal, refused', async () => {
    const before = await snapshot();
    // The change commits when the door opens its transaction: the admission before it saw the old Agent.
    const c = bound({
      db: new Proxy(db, {
        get(t, prop) {
          if (prop === '$transaction') {
            return async (fn: never, opts: never) => {
              await db.session.update({ where: { id: f.session }, data: { agentId: f.agent2 } });
              return t.$transaction(fn, opts);
            };
          }
          const v = Reflect.get(t, prop, t) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      }) as unknown as Context['db'],
    });
    const got = await outcome(asWorker(() => call(c, true, live)));
    expect(got.code).toBe('PERMISSION_DENIED');
    expect({ ...(await snapshot()) }).toEqual(before);
    // Control: with the Agent it now has, the same act is admitted (so the refusal above is the changed principal's).
    await asWorker(() => call(bound(), true, live), f.worker, f.agent2);
    expect(await flag()).toBe(true);
  }, 30_000);
});

describe('the record of an instructed act', () => {
  it('exactly one event for an instructed act that changes the flag, none for its no-op, none for a person\'s act', async () => {
    await instructed(true);
    expect(await events()).toHaveLength(1);
    await instructed(true);
    expect(await events()).toHaveLength(1);
    await call(ctxOf(f.holder), false);
    expect(await events()).toHaveLength(1);
    await instructed(true);
    expect(await events()).toHaveLength(2);
  });

  it('a failure at the commit, after the record, rolls the record back with the flag and the audit', async () => {
    const fn = `al6153_fail_${generateId().slice(-10).toLowerCase()}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.asset_id = '${f.asset}' THEN RAISE EXCEPTION 'al6153 commit refused'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER ${fn} AFTER INSERT ON asset_public_link_audits
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      const before = await snapshot();
      const got = await outcome(instructed());
      expect(got.code).not.toBe('RESOLVED');
      expect(got.message).toContain('al6153 commit refused');
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON asset_public_link_audits`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
    // Without the trigger the same act records its one event.
    await instructed();
    expect(await events()).toHaveLength(1);
  }, 30_000);
});
