/**
 * amalit-server#9970, slice 2: the administrator's list of open sign-in removals to stop, and `ALREADY_OPEN` returning the id.
 * The door through the resolver map with a real portal sign-in context; the rows on the real database. The query adds no write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signInRemovalMutations, signInRemovalQueries } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { portalPersonCtx } from '../../test/portalPerson.js';

const M = signInRemovalMutations as any;
const Q = signInRemovalQueries as any;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));
const errOf = (p: Promise<unknown>) => p.then(() => null as any, (e) => e as { extensions?: Record<string, unknown> });

let admin: string; let admin2: string; let sue: string; let tom: string; let vic: string;
const REASON = 'Lost the phone; support verified the person by video call.';
const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;
const request = async (by: string, userRef: string, provider = 'APPLE') =>
  M.requestSignInRemoval({}, { userRef, provider, reason: REASON }, await portalPersonCtx(db, by));
const list = async (by: string, over: Record<string, unknown> = {}) =>
  Q.openSignInRemovals({}, {}, { ...(await portalPersonCtx(db, by, { ageMs: 60 * 60_000 })), ...over });
const events = () => db.$queryRaw<any[]>`SELECT * FROM sign_in_removal_events`;

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada9970', { roles: ['ADMIN'] });
  admin2 = await mkUser('bea9970', { roles: ['ADMIN'] });
  sue = await mkUser('sue9970');
  tom = await mkUser('tom9970');
  vic = await mkUser('vic9970');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('openSignInRemovals', () => {
  it('lists the open requests, oldest first, with the door\'s view and the account id and nothing else', async () => {
    const a = await request(admin, sue);
    const b = await request(admin2, tom, 'GOOGLE');
    const out = await list(admin);
    expect(out.map((r: any) => r.id)).toEqual([a.id, b.id]);
    expect(out[0]).toMatchObject({ id: a.id, userId: sue, provider: 'APPLE', state: 'OPEN' });
    expect(out[1]).toMatchObject({ id: b.id, userId: tom, provider: 'GOOGLE', state: 'OPEN' });
    for (const r of out) expect(Object.keys(r).sort()).toEqual(['effectiveAt', 'id', 'provider', 'requestedAt', 'state', 'userId']);
    expect(JSON.stringify(out)).not.toMatch(/example\.test|video call|requestedBy/);
  });

  it('lists a request another administrator made: any live administrator may stop it, and the id works at the stop door', async () => {
    const r = await request(admin2, sue);
    const [row] = await list(admin);
    expect(row.id).toBe(r.id);
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: row.id }, await portalPersonCtx(db, admin)))).toBe('NO_ERROR');
    expect(await list(admin)).toEqual([]);
  });

  it('leaves out a stopped request', async () => {
    const a = await request(admin, sue);
    const c = await request(admin, vic);
    await M.stopSignInRemoval({}, { requestId: a.id }, await portalPersonCtx(db, sue));
    expect((await list(admin)).map((r: any) => r.id)).toEqual([c.id]);
  });

  it('keeps a request whose notice period has passed while it is still open (it is still stoppable)', async () => {
    const r = await request(admin, sue);
    await db.$executeRaw`ALTER TABLE sign_in_removal_events DISABLE TRIGGER USER`;
    try {
      await db.$executeRaw`UPDATE sign_in_removal_events SET occurred_at = occurred_at - interval '9 days', effective_at = effective_at - interval '9 days' WHERE request_id = ${r.id}`;
    } finally { await db.$executeRaw`ALTER TABLE sign_in_removal_events ENABLE TRIGGER USER`; }
    const out = await list(admin);
    expect(out.map((x: any) => x.id)).toEqual([r.id]);
    expect(new Date(out[0].effectiveAt).getTime()).toBeLessThan(Date.now());
  });

  it('refuses a non-administrator with the one FORBIDDEN, whether or not requests exist', async () => {
    expect(await codeOf(list(tom))).toBe('FORBIDDEN');
    await request(admin, sue);
    expect(await codeOf(list(tom))).toBe('FORBIDDEN');
    expect(await codeOf(list(sue))).toBe('FORBIDDEN');
  });

  it('refuses an administrator whose role was removed after the token was signed (judged on the row)', async () => {
    await request(admin, sue);
    const ctx = await portalPersonCtx(db, admin2);
    await db.user.update({ where: { id: admin2 }, data: { roles: ['READER'] } });
    expect(await codeOf(Q.openSignInRemovals({}, {}, ctx))).toBe('FORBIDDEN');
  });

  it('refuses an ended (deleted) administrator and a suspended one', async () => {
    await request(admin, sue);
    const ctx = await portalPersonCtx(db, admin2);
    await db.user.update({ where: { id: admin2 }, data: { deletedAt: new Date() } });
    expect(await codeOf(Q.openSignInRemovals({}, {}, ctx))).toBe('FORBIDDEN');
    const ctx1 = await portalPersonCtx(db, admin);
    await db.user.update({ where: { id: admin }, data: { localSuspendedAt: new Date() } });
    expect(await codeOf(Q.openSignInRemovals({}, {}, ctx1))).toBe('FORBIDDEN');
  });

  it('refuses keys, Apps, sessions, workers, runs and impersonation, and an unauthenticated call', async () => {
    await request(admin, sue);
    for (const over of [{ apiKeyId: 'k' }, { appId: 'a' }, { appKeyId: 'k' }, { sessionId: 's' }, { impersonation: { adminUserId: tom } },
      { workerCredential: {} }, { clientId: 'run:r9970' }]) {
      expect(await codeOf(list(admin, over))).toBe('FORBIDDEN');
    }
    expect(await codeOf(Q.openSignInRemovals({}, {}, { ...(await portalPersonCtx(db, admin)), userId: undefined }))).toBe('FORBIDDEN');
  });

  it('needs no fresh sign-in (it only reads) and writes nothing', async () => {
    await request(admin, sue);
    const before = await events();
    const notices = await db.signInRemovalNotice.count();
    expect(await codeOf(Q.openSignInRemovals({}, {}, await portalPersonCtx(db, admin, { ageMs: 5 * 60 * 60_000 })))).toBe('NO_ERROR');
    expect(await events()).toEqual(before);
    expect(await db.signInRemovalNotice.count()).toBe(notices);
  });
});

describe('ALREADY_OPEN returns the id of the open request', () => {
  it('carries the open request\'s id, for the administrator who asked again and for a second administrator', async () => {
    const first = await request(admin, sue);
    const again = await errOf(request(admin, sue));
    expect(again.extensions).toMatchObject({ code: 'SIGN_IN_REMOVAL_ALREADY_OPEN', requestId: first.id });
    const other = await errOf(request(admin2, sue));
    expect(other.extensions).toMatchObject({ code: 'SIGN_IN_REMOVAL_ALREADY_OPEN', requestId: first.id });
    expect((await list(admin2)).map((r: any) => r.id)).toContain(first.id);
  });

  it('names the request of that provider, not another open one of the same account', async () => {
    const apple = await request(admin, sue, 'APPLE');
    const google = await request(admin, sue, 'GOOGLE');
    expect((await errOf(request(admin, sue, 'GOOGLE'))).extensions?.requestId).toBe(google.id);
    expect((await errOf(request(admin, sue, 'APPLE'))).extensions?.requestId).toBe(apple.id);
  });

  it('is refused before the target is read for a non-administrator: no id leaks', async () => {
    await request(admin, sue);
    const err = await errOf(request(tom, sue));
    expect(err.extensions).toEqual({ code: 'FORBIDDEN' });
  });
});
