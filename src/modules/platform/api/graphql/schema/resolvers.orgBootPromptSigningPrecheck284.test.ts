/**
 * hadron-internal#284 (cor:agt:040:09): the order of checks at `setOrgBootPromptSigning`. The audience is judged first,
 * unlocked; the locked gate inside `authorize` decides (its pin: the revoker-during-anchor-wait test in
 * `resolvers.orgBootPromptSigning2973.test.ts`).
 *
 * Each pin holds the organisation's anchor on a raw connection and runs the door; a wait is observed with
 * `pg_blocking_pids`, never inferred from timing.
 */
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { backendPid, deadline, within } from '../../../../../shared/test/lockObserver.js';
import { authorityAnchorDomain } from '../../../../auth/lib/auth/authorityAnchors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

let org: any, other: any, gone: any, app: any;
let admin: any, owner: any, contributor: any, revoked: any, outsider: any, platformAdmin: any, goneAdmin: any;
let seq = 0;

const ctxOf = (u: any, extra: Partial<Context> = {}): Context => ({ db, userId: u.id, roles: u.roles ?? [], workerCredential: null, ...extra });
/** The whole refusal as a caller sees it: message and every extension. */
const outcome = async (p: Promise<unknown>) => {
  try { await p; return { ok: true as const }; } catch (e: any) { return { ok: false as const, message: e?.message as string, extensions: JSON.stringify(e?.extensions ?? null) }; }
};
const user = (name: string, roles: string[] = []) =>
  db.user.create({ data: { githubId: 284000 + ++seq, githubUsername: `${name}-${seq}-${generateId().slice(0, 4)}`, roles: roles as never } });
const status = () => db.organization.findUniqueOrThrow({ where: { id: org.id }, select: { bootPromptSigningRequired: true } }).then((o) => o.bootPromptSigningRequired);

let holder: Client | null = null;
/** Hold the organisation's authority anchor exclusively on its own connection; returns that backend's pid. */
async function holdAnchor(orgId: string): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is unset: the holder must use the per-worker test database');
  holder = new Client({ connectionString: url });
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [authorityAnchorDomain('org'), orgId]);
  return backendPid(holder);
}
async function releaseAnchor() {
  if (!holder) return;
  const h = holder;
  holder = null;
  try { await h.query('ROLLBACK'); } finally { await h.end(); }
}

/**
 * Run `call` while `holderPid` holds the anchor. 'BLOCKED' as soon as any backend is seen waiting on the holder;
 * otherwise the call's outcome, which then settled while the anchor was still held.
 */
async function whileHeld(holderPid: number, call: () => Promise<unknown>) {
  const dl = deadline(10_000);
  let settled = false;
  const result = outcome(call()).finally(() => { settled = true; });
  const watch = (async () => {
    while (!settled) {
      const [r] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
      if (r!.n > 0) return 'BLOCKED' as const;
      if (dl.left() === 0) throw new Error('the door neither settled nor waited on the anchor');
      await new Promise((res) => setTimeout(res, 25));
    }
    return null;
  })();
  const first = await within(dl, 'the door under a held anchor', Promise.race([result, watch]));
  return { first, result };
}

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase().slice(0, 8);
  org = await db.organization.create({ data: { name: 'Sw', urn: `sw284-${n}.example` } });
  other = await db.organization.create({ data: { name: 'Other', urn: `other284-${n}.example` } });
  gone = await db.organization.create({ data: { name: 'Gone', urn: `gone284-${n}.example`, deletedAt: new Date() } });
  [admin, owner, contributor, revoked, outsider, goneAdmin] = await Promise.all(
    ['admin', 'owner', 'contrib', 'revoked', 'outsider', 'goneadmin'].map((x) => user(x)));
  platformAdmin = await user('platform', ['ADMIN']);
  for (const [u, role] of [[admin, 'ADMIN'], [owner, 'OWNER'], [contributor, 'CONTRIBUTOR']] as const) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role } });
  }
  await db.orgMember.create({ data: { organizationId: org.id, userId: revoked.id, role: 'ADMIN', deletedAt: new Date() } });
  await db.orgMember.create({ data: { organizationId: other.id, userId: outsider.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: gone.id, userId: goneAdmin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
});
afterEach(async () => { await releaseAnchor(); });

/** Every caller outside the audience, and the organisation reference each one names. */
const refused: Array<[string, () => Context, () => string]> = [
  ['a non-member', () => ctxOf(outsider), () => org.id],
  ['a revoked member', () => ctxOf(revoked), () => org.id],
  ['a member below ADMIN', () => ctxOf(contributor), () => org.id],
  ['a platform ADMIN who is not a member', () => ctxOf(platformAdmin), () => org.id],
  ['a worker session, even one an admin holds', () => ctxOf(admin, { sessionId: generateId() }), () => org.id],
  ['an App key', () => ctxOf(admin, { appId: app.id, appKeyId: generateId() }), () => org.id],
  ['impersonation', () => ctxOf(admin, { impersonation: { orgId: org.id } as never }), () => org.id],
  ['an admin naming an unknown organisation', () => ctxOf(admin), () => 'urn:org:unknown-284.example'],
  ['an admin of a deleted organisation', () => ctxOf(goneAdmin), () => gone.id],
];
const doors: Array<[string, (c: Context, orgRef: string) => Promise<unknown>]> = [
  ['switch-on', (c, orgRef) => M.setOrgBootPromptSigning({}, { orgRef, required: true, previewToken: 'not-a-token' }, c)],
  ['switch-off', (c, orgRef) => M.setOrgBootPromptSigning({}, { orgRef, required: false }, c)],
];

describe.each(doors)('%s: the order of checks for a caller outside the audience', (_door, door) => {
  it.each(refused)('%s is refused while the anchor is held, with the same refusal as with it free', async (_who, mk, ref) => {
    // Start from the state the door would change, so a wrongly applied change shows.
    const before = _door === 'switch-off';
    await db.organization.update({ where: { id: org.id }, data: { bootPromptSigningRequired: before } });
    const free = await outcome(door(mk(), ref()));
    expect(free).toEqual({ ok: false, message: 'Forbidden', extensions: JSON.stringify({ code: 'FORBIDDEN' }) });

    const pid = await holdAnchor(org.id);
    const { first, result } = await whileHeld(pid, () => door(mk(), ref()));
    await releaseAnchor();
    await result;
    expect(first).not.toBe('BLOCKED');
    expect(first).toEqual(free);
    expect(await status()).toBe(before);
  });
});

describe('an admitted caller still queues behind the anchor (the holder holds the anchor the door takes)', () => {
  it.each([['an ADMIN', () => ctxOf(admin)], ['an OWNER', () => ctxOf(owner)]] as const)('%s waits on the holder, then switches off', async (_who, mk) => {
    await db.organization.update({ where: { id: org.id }, data: { bootPromptSigningRequired: true } });
    const pid = await holdAnchor(org.id);
    const { first, result } = await whileHeld(pid, () => M.setOrgBootPromptSigning({}, { orgRef: org.id, required: false }, mk()));
    expect(first).toBe('BLOCKED');
    await releaseAnchor();
    expect(await result).toEqual({ ok: true });
    expect(await status()).toBe(false);
  });
});

describe('the reads take no anchor and are unchanged', () => {
  it('a non-member is refused the read and the preview the same way while the anchor is held', async () => {
    const pid = await holdAnchor(org.id);
    for (const call of [
      () => Q.orgBootPromptSigning({}, { orgRef: org.id }, ctxOf(outsider)),
      () => Q.orgBootPromptSigningPreview({}, { orgRef: org.id }, ctxOf(outsider)),
    ]) {
      const { first } = await whileHeld(pid, call);
      expect(first).toEqual({ ok: false, message: 'Forbidden', extensions: JSON.stringify({ code: 'FORBIDDEN' }) });
    }
  });
});
