/**
 * #6856: `reportAccountLoginExpiry` judges the caller's access (and the App's state) INSIDE the transaction that
 * stores the report, under the App's authority anchors, not before the wait. Each pin stands in for a revoker /
 * uninstaller on its own transaction: it takes the App's authority anchor EXCLUSIVELY, changes the world, and commits
 * only after the report has been started. Before the fix the report never waited on the anchor and stored its row.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { lockAuthorityAnchors } from '../../auth/lib/auth/authorityAnchors.js';
import { serveEveryAgent } from '../../platform/test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const HOUR = 3_600_000;
const ID = { label: 'max-1', host: 'orca1', family: 'claude' };

let org: { id: string; urn: string };
let manager: { id: string };
let writer: { id: string };
let app: { id: string };

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const report = (c: Context, hours = 23) =>
  M.reportAccountLoginExpiry({}, { input: { appRef: app.id, ...ID, expiresAt: new Date(Date.now() + hours * HOUR) } }, c);
const rows = () => db.accountLogin.count({ where: { appId: app.id } });
const codeOf = (e: unknown) => (e instanceof GraphQLError ? e.extensions?.code : `not a GraphQLError: ${String(e)}`);

/**
 * Hold the App's authority anchor exclusively on a second transaction, run `change` under it, start the report, show
 * the report is still waiting, then commit. Resolves to the report's outcome.
 */
type Kind = 'org' | 'app' | 'user';
async function reportWhileRevoking(c: Context, change: (tx: any) => Promise<void>, kinds: Kind[] = ['org', 'app']): Promise<{ ok: true } | { ok: false; code: unknown }> {
  const callerId = c.userId as string;
  let release!: () => void;
  let locked!: () => void;
  const held = new Promise<void>((r) => (locked = r));
  const gate = new Promise<void>((r) => (release = r));
  const revoker = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, kinds.map((kind) => ({ kind, id: kind === 'org' ? org.id : kind === 'user' ? callerId : app.id })), 'exclusive');
    await change(tx);
    locked();
    await gate;
  });
  await held;
  let settled = false;
  const outcome = report(c).then(() => ({ ok: true as const }), (e: unknown) => ({ ok: false as const, code: codeOf(e) }));
  void outcome.then(() => { settled = true; });
  // The report is waiting when a backend of this database waits on a lock (the anchor the revoker holds), not before.
  let waited = false;
  for (let i = 0; i < 100 && !settled && !waited; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
    waited = n > 0;
    if (!waited) await new Promise((r) => setTimeout(r, 50));
  }
  waited = waited && !settled;
  release();
  await revoker;
  const result = await outcome;
  expect(waited, 'the report must wait on the App authority anchor the revoker holds').toBe(true);
  return result;
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'al-org', urn: `al6856-${n}.example` }, select: { id: true, urn: true } });
  const mkUser = (tag: string, gh: number) =>
    db.user.create({ data: { id: generateId(), githubId: gh + n, githubUsername: `al6856-${tag}-${n}`, handle: `al6856${tag}${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await mkUser('mgr', 91_000_000);
  writer = await mkUser('wrt', 92_000_000);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` }, select: { id: true } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id));
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveEveryAgent(db);
  await M.createTeamChatMessage({}, { appRef: app.id, body: 'seed' }, ctx(manager.id)); // creates the App's team space
  // A person who may write the team space as an organization contributor, and manages nothing.
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' } });
});

describe('#6856: the report judges access inside the storing transaction', () => {
  it('a caller who may write but does not manage the App still reports', async () => {
    await report(ctx(writer.id));
    expect(await rows()).toBe(1);
  });

  it('access revoked while the report waits: APP_NOT_FOUND and no row', async () => {
    const out = await reportWhileRevoking(ctx(writer.id), async (tx) => {
      await tx.orgMember.deleteMany({ where: { organizationId: org.id, userId: writer.id } });
    });
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  it('access revoked while the report waits on an existing login: its expiry is unchanged', async () => {
    const before = new Date(Date.now() + 2 * HOUR);
    const login = await db.accountLogin.create({ data: { id: generateId(), appId: app.id, ...ID, loginExpiresAt: before } });
    const out = await reportWhileRevoking(ctx(writer.id), async (tx) => {
      await tx.orgMember.deleteMany({ where: { organizationId: org.id, userId: writer.id } });
    });
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect((await db.accountLogin.findUniqueOrThrow({ where: { id: login.id } })).loginExpiresAt?.getTime()).toBe(before.getTime());
  });

  it('the App is uninstalled while the report waits: refused as it is when already uninstalled, and no row', async () => {
    // What an already-uninstalled App answers today: the shared memory-write gate refuses an uninstalled App's team space
    // before the APP_UNINSTALLED branch can run, so the answer is the stranger's APP_NOT_FOUND (a pre-existing property of
    // main, raised on the PR). The wait must not change it.
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const already = await report(ctx(manager.id)).then(() => 'stored', (e: unknown) => codeOf(e));
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: null } });
    expect(await rows()).toBe(0);
    const out = await reportWhileRevoking(ctx(manager.id), async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    });
    expect(out).toEqual({ ok: false, code: already });
    expect(await rows()).toBe(0);
  });

  it('a caller who lost access while the App is full still gets APP_NOT_FOUND, not the limit refusal', async () => {
    await db.accountLogin.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ id: generateId(), appId: app.id, label: `l${i}`, host: 'h', family: 'claude' })) });
    const out = await reportWhileRevoking(ctx(writer.id), async (tx) => {
      await tx.orgMember.deleteMany({ where: { organizationId: org.id, userId: writer.id } });
    });
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(200);
  });

  // Each anchor the report takes has its own pin: a revoker of that kind alone must be waited for.
  it('an organization role revoked under the organization anchor alone: APP_NOT_FOUND and no row', async () => {
    const out = await reportWhileRevoking(ctx(writer.id), async (tx) => {
      await tx.orgMember.deleteMany({ where: { organizationId: org.id, userId: writer.id } });
    }, ['org']);
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  it('the App anchor alone is waited for', async () => {
    const out = await reportWhileRevoking(ctx(manager.id), async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    }, ['app']);
    // The shared memory-write gate refuses an uninstalled App's team space, so the answer is the stranger's.
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  // The anchors are taken for the App's owner as read before the wait. An App moved to another organization meanwhile is
  // refused as a stranger's, though the caller keeps write access to its team space through the organization it left
  // (and belongs to the new one, so no other gate refuses): only the fresh owner comparison stops the report.
  it('the App moves to another organization while the report waits: APP_NOT_FOUND and no row', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'al-org-2', urn: `al6856-moved-${generateId()}.example` }, select: { id: true } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: manager.id, role: 'ADMIN' } });
    const out = await reportWhileRevoking(ctx(manager.id), async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { organizationId: other.id } });
      // The team space follows its App (the shared filter keys it by the App's tenant), so the gate alone would admit the
      // caller, an administrator of both organizations; only the owner comparison refuses.
      await tx.memory.updateMany({ where: { appId: app.id, class: 'app' }, data: { organizationId: other.id } });
    }, ['app']);
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  it('the organization is deleted while the report waits: the anchor denial is a stranger\'s APP_NOT_FOUND, no row', async () => {
    const out = await reportWhileRevoking(ctx(manager.id), async (tx) => {
      await tx.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } });
    }, ['org']);
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  it('a report that waits on no revoker stores at once (a non-conflicting report is not delayed)', async () => {
    await report(ctx(manager.id));
    await report(ctx(writer.id), 22);
    expect(await rows()).toBe(1);
  });

  it('the caller is deleted while the report waits (the user anchor): the denial is a stranger\'s APP_NOT_FOUND, no row', async () => {
    const out = await reportWhileRevoking(ctx(writer.id), async (tx) => {
      await tx.user.update({ where: { id: writer.id }, data: { deletedAt: new Date() } });
    }, ['user']);
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });

  it('the gate reads the transaction, not the request: a membership cached on the request context before the wait does not admit a revoked caller', async () => {
    // The server's middleware gives each request a membership memo; the test context carries one the same way.
    const c = { ...ctx(writer.id), membershipReadsCache: new Map() } as Context;
    await report(c); // primes whatever the request context caches about the caller's access
    await db.accountLogin.deleteMany({ where: { appId: app.id } });
    const out = await reportWhileRevoking(c, async (tx) => {
      await tx.orgMember.deleteMany({ where: { organizationId: org.id, userId: writer.id } });
    });
    expect(out).toEqual({ ok: false, code: 'APP_NOT_FOUND' });
    expect(await rows()).toBe(0);
  });
});
