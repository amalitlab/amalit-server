/**
 * #8536 (follow-up of #8528): the contract migration that ends every grant naming a deleted secret, on a seeded database. Each case is
 * a grant of a different shape; the migration file itself is run (twice), and the grants are read back. Red on main: no migration.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../lib/grants/actions.js';
import { createPendingGrant } from '../../lib/grants/create.js';
import { endGrant } from '../../lib/grants/manage.js';
import { grantStateSql } from '../../lib/grants/state.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

const MIGRATION = '20261225190000_end_grants_of_deleted_secrets';
const sql = () => readFileSync(new URL(`../../../../../prisma/migrations/${MIGRATION}/migration.sql`, import.meta.url), 'utf8');
const PREFIX = 'https://api.example.test/v1/';

let pg: Client;
let ownerId: string, appId: string, workerId: string;
const ctxOf = (): Context => ({ db, userId: ownerId, roles: [] } as unknown as Context);
const hours = (h: number) => new Date(Date.now() + h * 3_600_000);

beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db); await upsertPlatformActions(db);
  ownerId = (await db.user.create({ data: { email: `${generateId()}@m.test` } })).id;
  appId = (await db.app.create({ data: { name: 'M', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:m8536` } })).id;
  const agent = await db.agent.create({ data: { ownerUserId: ownerId, name: 'a', urn: `${generateId().toLowerCase()}:ag` } as never });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'w', slug: 'w' } })).id;
});

const secret = async (kind: 'generic' | 'webfetch-auth' = 'generic') => {
  const base = { ownerType: 'app', ownerRef: appId, name: `s-${generateId()}` };
  const args = kind === 'generic' ? { ...base, kind, value: 'v' } : { ...base, kind, metadata: { urlPrefix: PREFIX }, value: { type: 'bearer', token: 't' } };
  return (await resolvers.Mutation.createSecret({}, args, ctxOf())).id as string;
};
/** A grant WITH its read client (the issue door), for secret.reveal (worker) or secret.use (the App). */
const withClient = async (secretId: string, action: 'secret.reveal' | 'secret.use' = 'secret.reveal', maxReads = 3) => {
  const input = action === 'secret.reveal'
    ? { secretRef: secretId, holderKind: 'WORKER', holderRef: workerId, autoDelete: false, maxReads, reason: 'r' }
    : { secretRef: secretId, mode: 'USE', holderKind: 'APP', holderRef: appId, bindingPrefix: PREFIX, bindingHeader: 'Authorization', reason: 'r' };
  return (await resolvers.Mutation.issueSecretReadClient({}, { input }, ctxOf()) as { grantId: string; clientId: string });
};
/** A grant with NO read client (the generic door), so the migration has only the event or its own time to date it from. */
const noClient = (secretId: string) => db.$transaction((tx) => createPendingGrant(tx, { appId, requester: { userId: ownerId, workerId: null, sessionId: null },
  holder: { kind: 'worker', id: workerId }, action: 'secret.reveal', values: { secret: secretId, 'auto-delete': 'keep' }, maxUses: 5, reason: 'r', canReadMemory: async () => false }));
const guardOff = (fn: (tx: Prisma.TransactionClient) => Promise<void>) => db.$transaction(async (tx) => {
  await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard'); await fn(tx); await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
});
const setGrant = (id: string, set: string, ...params: unknown[]) => guardOff((tx) => tx.$executeRawUnsafe(`UPDATE grants SET ${set} WHERE id = $1`, id, ...params).then(() => undefined));
const activate = (id: string) => setGrant(id, `activated_at = created_at + interval '1 minute', verification_kind = 'passkey', verified_by = '${ownerId}', issuer_user_id = '${ownerId}'`);
const event = (secretId: string, kind: string, at: Date, clientId: string | null = null, outcome = 'OK') =>
  db.secretEvent.create({ data: { ownerType: 'app', ownerId: appId, secretId, secretName: 'n', kind, outcome, clientId, at } });
const gone = (secretId: string) => db.$executeRawUnsafe('DELETE FROM secrets WHERE id = $1', secretId);
// A Date bound to a timestamp column follows the DATABASE SESSION's time zone (a non-UTC runner shifted it by an hour, #8597 train 300); bind it as UTC.
const CREATED_AT_UTC = "created_at = ($2::timestamptz AT TIME ZONE 'UTC')";
const backdate = (id: string, at: Date) => setGrant(id, CREATED_AT_UTC, at);
const stamp = async (id: string) => (await db.grant.findUniqueOrThrow({ where: { id } })).secretDeletedAt;
const state = async (id: string) => (await db.$queryRaw<Array<{ s: string }>>(Prisma.sql`SELECT ${grantStateSql('g')} AS s FROM grants g WHERE g.id = ${id}`))[0]!.s;
const run = () => pg.query(sql());
const near = (a: Date | null, b: Date) => expect(Math.abs(a!.getTime() - b.getTime())).toBeLessThan(5);

describe('migration 20261225190000: end the grants that name a deleted secret', () => {
  it('dates each grant from the DELETE event, else its ended read client, else the migration; a stamp never precedes its grant', async () => {
    const D = hours(-2);
    // 1 and 2: a DELETE event dates a pending reveal and an active use.
    const s1 = await secret(); const g1 = (await withClient(s1)).grantId; await backdate(g1, hours(-5));
    const s2 = await secret('webfetch-auth'); const g2 = (await withClient(s2, 'secret.use')).grantId; await backdate(g2, hours(-5)); await activate(g2);
    await event(s1, 'DELETE', D); await event(s2, 'DELETE', D); await gone(s1); await gone(s2);
    // 3: no event; the read client the delete ended gives the time.
    const s3 = await secret(); const c3 = await withClient(s3); await backdate(c3.grantId, hours(-5)); await gone(s3);
    const client3 = await db.secretReadClient.findUniqueOrThrow({ where: { id: c3.clientId } });
    // 4: neither record (no client, no event): the migration's own time.
    const s4 = await secret(); const g4 = await noClient(s4); await backdate(g4, hours(-5)); await gone(s4);
    // 5: created AFTER the event: stamped at its own creation, never before it.
    const created5 = hours(-1);
    const s5 = await secret(); const g5 = (await withClient(s5)).grantId; await setGrant(g5, CREATED_AT_UTC, created5); await event(s5, 'DELETE', D); await gone(s5);
    const before = new Date(Date.now() - 1000);
    await run();
    near(await stamp(g1), D); near(await stamp(g2), D);
    expect(client3.endReason).toBe('SECRET_DELETED'); near(await stamp(c3.grantId), client3.endedAt!);
    expect((await stamp(g4))!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    near(await stamp(g5), created5);
    for (const id of [g1, g2, c3.grantId, g4, g5]) expect(await state(id), id).toBe('SECRET_DELETED');
  });

  it('judges "already ended" at the deletion\'s time: expired or spent AFTER it is stamped at it; BEFORE it keeps its own end', async () => {
    const D = hours(-3);
    const mk = async (over: string, events?: Date[]) => {
      const s = await secret(); const c = await withClient(s, 'secret.reveal', 2); await backdate(c.grantId, hours(-8)); await activate(c.grantId);
      if (over) await setGrant(c.grantId, over);
      for (const at of events ?? []) await event(s, 'REVEAL', at, c.clientId);
      await event(s, 'DELETE', D); await gone(s); return c.grantId;
    };
    const expiredAfter = await mk(`starts_at = created_at, expires_at = '${hours(-1).toISOString()}'`);
    const expiredBefore = await mk(`starts_at = created_at, expires_at = '${hours(-4).toISOString()}'`);
    const spentAfter = await mk('use_count = 2', [hours(-5), hours(-2)]);
    const spentBefore = await mk('use_count = 2', [hours(-6), hours(-5)]);
    const spentNoRecord = await mk('use_count = 2');
    await run();
    near(await stamp(expiredAfter), D); expect(await stamp(expiredBefore)).toBeNull();
    near(await stamp(spentAfter), D); expect(await stamp(spentBefore)).toBeNull();
    expect(await stamp(spentNoRecord)).toBeNull();
    expect(await state(expiredBefore)).toBe('EXPIRED'); expect(await state(spentBefore)).toBe('SPENT');
    expect(await state(expiredAfter)).toBe('SECRET_DELETED');
  });

  it('covers the other end branches: a pending grant past its expiry, the action\'s lifetime, the lower of the grant\'s and the action\'s limit, a spent use grant, events that do not count', async () => {
    const D = hours(-3);
    const mk = async (action: 'secret.reveal' | 'secret.use', opts: { over?: string; events?: Array<[Date, string, string]>; activate?: boolean; maxReads?: number }) => {
      const s = await secret(action === 'secret.use' ? 'webfetch-auth' : 'generic'); const c = await withClient(s, action, opts.maxReads ?? 3);
      await backdate(c.grantId, hours(-8)); if (opts.activate !== false) await activate(c.grantId);
      if (opts.over) await setGrant(c.grantId, opts.over);
      for (const [at, kind, outcome] of opts.events ?? []) await event(s, kind, at, c.clientId, outcome);
      await event(s, 'DELETE', D); await gone(s); return c.grantId;
    };
    // A pending (never activated) grant: expired before D keeps EXPIRED, expiring after D is stamped at D.
    const pendingExpBefore = await mk('secret.reveal', { activate: false, over: `starts_at = created_at, expires_at = '${hours(-4).toISOString()}'` });
    const pendingExpAfter = await mk('secret.reveal', { activate: false, over: `starts_at = created_at, expires_at = '${hours(-1).toISOString()}'` });
    // Spent use grant: the 2nd OK USE event is before D. The refused event and a REVEAL-kind-less kind do not count toward the limit.
    const useSpentBefore = await mk('secret.use', { maxReads: 2, over: 'use_count = 2, max_uses = 2', events: [[hours(-7), 'USE', 'OK'], [hours(-6), 'USE', 'REFUSED'], [hours(-5), 'USE', 'OK']] });
    // Same events, but the 2nd OK is AFTER D once the refused one is ignored: stamped.
    const useSpentAfter = await mk('secret.use', { maxReads: 2, over: 'use_count = 2, max_uses = 2', events: [[hours(-7), 'USE', 'OK'], [hours(-4), 'USE', 'REFUSED'], [hours(-1), 'USE', 'OK']] });
    // Events written in the opposite order of time: the limit-th by TIME, not by insertion, decides (the discriminating case).
    const unordered = await mk('secret.reveal', { maxReads: 2, over: 'use_count = 2, max_uses = 2', events: [[hours(-1), 'REVEAL', 'OK'], [hours(-6), 'REVEAL', 'OK']] });
    await run();
    expect(await stamp(pendingExpBefore)).toBeNull(); near(await stamp(pendingExpAfter), D);
    expect(await stamp(useSpentBefore)).toBeNull(); near(await stamp(useSpentAfter), D);
    near(await stamp(unordered), D); // by time the 2nd OK is -1h (after D); by insertion it would be -6h (before D) and keep its end

    // Phase 2: the ACTION's own limits. They are set after the grants exist (the issue door re-registers the platform actions, which
    // resets them). The lower of the grant's and the action's use limit is the limit; the lifetime runs from activation.
    const lowerAction = await mk('secret.reveal', { maxReads: 3, over: `use_count = 1, max_uses = 5, activated_at = '${hours(-3.2).toISOString()}'`, events: [[hours(-6), 'REVEAL', 'OK']] });
    const lifetimeBefore = await mk('secret.reveal', { maxReads: 3, over: `activated_at = '${hours(-7.5).toISOString()}'` });
    const lifetimeAfter = await mk('secret.reveal', { maxReads: 3, over: `activated_at = '${hours(-3.2).toISOString()}'` });
    await db.action.update({ where: { name: 'secret.reveal' }, data: { maxUses: 1, lifetimeSeconds: 3600 } });
    await run();
    await db.action.update({ where: { name: 'secret.reveal' }, data: { maxUses: null, lifetimeSeconds: null } });
    expect(await stamp(lowerAction)).toBeNull();     // limit 1 (the action's), reached by the one OK event at -6h, before D; activated recently, so the lifetime does not explain it
    expect(await stamp(lifetimeBefore)).toBeNull();  // activated -7.5h + 1h lifetime ended before D
    near(await stamp(lifetimeAfter), D);             // activated -3.2h + 1h lifetime ends after D: not yet ended at D
  });

  it('dates from the EARLIEST DELETE event of this App only, and a tie at the deletion\'s time keeps the grant\'s own end; a grant spent after the deletion still reads SPENT', async () => {
    const D = new Date(hours(-3).getTime() - (hours(-3).getTime() % 1000)); // a whole second, so equal-time seeds compare exactly
    const s = await secret(); const c = await withClient(s, 'secret.reveal', 2); await backdate(c.grantId, hours(-8)); await activate(c.grantId);
    // Two DELETE events of the secret (the earlier is the deletion) and another App's event naming the same secret id, earlier still.
    const other = await db.app.create({ data: { name: 'O', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:o8536` } });
    await db.secretEvent.create({ data: { ownerType: 'app', ownerId: other.id, secretId: s, secretName: 'n', kind: 'DELETE', outcome: 'OK', at: hours(-7) } });
    await event(s, 'DELETE', new Date(D.getTime() + 3_600_000)); await event(s, 'DELETE', D); await gone(s);
    // Equal-time boundaries: expiry exactly at D, and the limit-th use exactly at D, had ended AT D: they keep their end.
    const sx = await secret(); const cx = await withClient(sx); await backdate(cx.grantId, hours(-8)); await activate(cx.grantId);
    await setGrant(cx.grantId, `starts_at = created_at, expires_at = '${D.toISOString()}'`); await event(sx, 'DELETE', D); await gone(sx);
    const sy = await secret(); const cy = await withClient(sy, 'secret.reveal', 1); await backdate(cy.grantId, hours(-8)); await activate(cy.grantId);
    await setGrant(cy.grantId, 'use_count = 1'); await event(sy, 'REVEAL', D, cy.clientId); await event(sy, 'DELETE', D); await gone(sy);
    // Spent AFTER the deletion: stamped at D, and the state (SPENT first) still reads SPENT.
    const sz = await secret(); const cz = await withClient(sz, 'secret.reveal', 1); await backdate(cz.grantId, hours(-8)); await activate(cz.grantId);
    await setGrant(cz.grantId, 'use_count = 1'); await event(sz, 'REVEAL', new Date(D.getTime() + 60_000), cz.clientId); await event(sz, 'DELETE', D); await gone(sz);
    await run();
    near(await stamp(c.grantId), D);
    expect(await stamp(cx.grantId)).toBeNull(); expect(await state(cx.grantId)).toBe('EXPIRED');
    expect(await stamp(cy.grantId)).toBeNull(); expect(await state(cy.grantId)).toBe('SPENT');
    near(await stamp(cz.grantId), D); expect(await state(cz.grantId)).toBe('SPENT');
  });

  it('leaves a revoked, withdrawn or holder-gone grant its own end; stamps a soft-deleted App\'s grant; leaves a live secret\'s grant alone', async () => {
    const s = await secret();
    const revoked = (await withClient(s)).grantId; const withdrawn = (await withClient(s)).grantId; const departed = (await withClient(s)).grantId;
    await db.$transaction((tx) => endGrant(tx, revoked, { userId: ownerId, workerId: null, sessionId: null }, { kind: 'revoke', authorize: () => undefined }));
    await db.$transaction((tx) => endGrant(tx, withdrawn, { userId: ownerId, workerId: null, sessionId: null }, { kind: 'withdraw', authorize: () => undefined }));
    await setGrant(departed, `holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED'`);
    const inGoneApp = (await withClient(s)).grantId;
    const live = (await withClient(await secret())).grantId;
    await gone(s);
    await db.app.update({ where: { id: appId }, data: { deletedAt: new Date() } });
    await run();
    expect(await state(revoked)).toBe('REVOKED'); expect(await state(withdrawn)).toBe('WITHDRAWN'); expect(await state(departed)).toBe('HOLDER_GONE');
    for (const id of [revoked, withdrawn, departed, live]) expect(await stamp(id), id).toBeNull();
    expect(await stamp(inGoneApp)).not.toBeNull();
  });

  it('frees the pending-cap slots, and a second run changes nothing', async () => {
    const s = await secret(); const gs = [(await withClient(s)).grantId, (await withClient(s)).grantId];
    await gone(s);
    const pendingCount = async () => Number((await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n FROM grants g WHERE ${grantStateSql('g')} = 'PENDING'`))[0]!.n);
    expect(await pendingCount()).toBe(2);
    await run();
    expect(await pendingCount()).toBe(0);
    const once = await db.grant.findMany({ where: { id: { in: gs } }, orderBy: { id: 'asc' } });
    await run();
    expect(await db.grant.findMany({ where: { id: { in: gs } }, orderBy: { id: 'asc' } })).toEqual(once);
  });

  it('refuses with SQLSTATE HDPRF, stamping nothing, when a deletion is dated in the future', async () => {
    const ok = await secret(); const gOk = (await withClient(ok)).grantId; await event(ok, 'DELETE', hours(-1)); await gone(ok);
    const bad = await secret(); const gBad = (await withClient(bad)).grantId; await backdate(gBad, hours(-9)); await event(bad, 'DELETE', hours(24)); await gone(bad);
    await expect(run()).rejects.toMatchObject({ code: 'HDPRF' });
    expect(await stamp(gOk)).toBeNull(); expect(await stamp(gBad)).toBeNull();
  });
});
