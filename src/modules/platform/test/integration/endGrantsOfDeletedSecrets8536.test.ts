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

const MIGRATION = '20261225180000_end_grants_of_deleted_secrets';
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
const backdate = (id: string, at: Date) => setGrant(id, 'created_at = $2', at);
const stamp = async (id: string) => (await db.grant.findUniqueOrThrow({ where: { id } })).secretDeletedAt;
const state = async (id: string) => (await db.$queryRaw<Array<{ s: string }>>(Prisma.sql`SELECT ${grantStateSql('g')} AS s FROM grants g WHERE g.id = ${id}`))[0]!.s;
const run = () => pg.query(sql());
const near = (a: Date | null, b: Date) => expect(Math.abs(a!.getTime() - b.getTime())).toBeLessThan(5);

describe('migration 20261225180000: end the grants that name a deleted secret', () => {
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
    const s5 = await secret(); const g5 = (await withClient(s5)).grantId; await setGrant(g5, 'created_at = $2', created5); await event(s5, 'DELETE', D); await gone(s5);
    const before = new Date(Date.now() - 1000);
    await run();
    near(await stamp(g1), D); near(await stamp(g2), D);
    expect(client3.endReason).toBe('SECRET_DELETED'); near(await stamp(g3Id(c3)), client3.endedAt!);
    expect((await stamp(g4))!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    near(await stamp(g5), created5);
    for (const id of [g1, g2, g3Id(c3), g4, g5]) expect(await state(id), id).toBe('SECRET_DELETED');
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

// grant id of a client issue result, named so the dating test reads in order
function g3Id(c: { grantId: string }) { return c.grantId; }
