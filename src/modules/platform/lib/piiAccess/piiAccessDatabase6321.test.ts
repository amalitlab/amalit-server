/**
 * #6321: what the database itself guarantees of the personal-data access record: append-only, 13 months, no cascade. What the
 * serve role loses besides is in scripts/db/revoke-runtime-migrations.test.ts. The rows carry their own recorded_at, so the retention boundary is driven, not waited for.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { purgeExpiredPiiAccessRecords } from './purge.js';
import { suiteRoleCapabilities } from '../../../../shared/test/roleCapabilities.js';

const caps = await suiteRoleCapabilities();

const file = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
/** One ACCESS row recorded `age` ago (a Postgres interval). */
async function row(age: string, appId = 'app-x'): Promise<string> {
  const id = generateId();
  await db.$executeRaw`INSERT INTO pii_access_records (id, app_id, kind, actor_user_id, tool_name, harness, path, list_revision, recorded_at)
    VALUES (${id}, ${appId}, 'ACCESS', 'u1', 'Read', 'claude', 'data/a', 1, (clock_timestamp() AT TIME ZONE 'UTC') - ${age}::interval)`;
  return id;
}
const ids = async () => (await db.piiAccessRecord.findMany({ select: { id: true } })).map((r) => r.id).sort();

beforeEach(async () => { await cleanDb(db); });

it('each migration ends with its invariants file verbatim, and post-push includes it', () => {
  expect(file('migrations/20261215180000_pii_access_records/migration.sql').endsWith(file('pii-access-invariants.sql'))).toBe(true);
  expect(file('post-push.sql')).toContain('\\ir pii-access-invariants.sql');
  expect(file('migrations/20261216010000_pii_access_app_owners/migration.sql').endsWith(file('pii-access-app-owner-invariants.sql'))).toBe(true);
  expect(file('post-push.sql')).toContain('\\ir pii-access-app-owner-invariants.sql');
});

describe('the append-only guard', () => {
  it('refuses every update, at any age, and the delete of a row younger than 13 months', async () => {
    const young = await row('12 months'), old = await row('13 months 1 day');
    for (const id of [young, old]) await expect(db.$executeRaw`UPDATE pii_access_records SET path = 'x' WHERE id = ${id}`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM pii_access_records WHERE id = ${young}`).rejects.toThrow(/append-only/);
    expect(await db.$executeRaw`DELETE FROM pii_access_records WHERE id = ${old}`).toBe(1);
    expect(await ids()).toEqual([young]);
  });

  it('refuses a row with two actors, none, a worker without its session, or the other kind\'s fields', async () => {
    const insert = (over: Record<string, unknown>) => db.piiAccessRecord.create({ data: { appId: 'a', kind: 'ACCESS', actorUserId: 'u', toolName: 'Read', harness: 'claude', path: 'p', listRevision: 1, ...over } as never });
    for (const over of [{ workerId: 'w', sessionId: 's' }, { actorUserId: null }, { actorUserId: null, workerId: 'w' }, { sessionId: 's' }, { missedCount: 1 }, { settings: [] }, { kind: 'OTHER' },
      { path: 'x'.repeat(1025) }, { kind: 'GAP' }]) {
      await expect(insert(over), JSON.stringify(over)).rejects.toThrow(/chk_pii_access/);
    }
  });
});

describe('the 13-month purge', () => {
  it('deletes a row 13 months and a day old and keeps one 12 months old', async () => {
    const young = await row('12 months');
    await row('13 months 1 day');
    expect(await purgeExpiredPiiAccessRecords(db)).toBe(1);
    expect(await ids()).toEqual([young]);
  });

  // #8028: creates a role (CREATEROLE or a superuser); skips, visibly, under the merge train's role, and runs in hosted CI.
  it.skipIf(!caps.createRole)('runs with the grants of the serve role, which may not update the table', async () => {
    const young = await row('12 months');
    await row('13 months 1 day');
    const role = `pii_sweep_probe_${generateId()}`;
    const undo = new Error('undo');
    let purged: number | undefined;
    // The role exists only inside this transaction: roles are shared by the whole cluster.
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`CREATE ROLE "${role}" NOLOGIN`);
      await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await tx.$executeRawUnsafe(`GRANT SELECT, INSERT, DELETE ON pii_access_records TO "${role}"`);
      await tx.$executeRawUnsafe(`GRANT SELECT, DELETE ON pii_access_app_owners TO "${role}"`);
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
      purged = await purgeExpiredPiiAccessRecords(tx as never);
      expect((await tx.piiAccessRecord.findMany({ select: { id: true } })).map((r) => r.id)).toEqual([young]);
      throw undo;
    })).rejects.toBe(undo);
    expect(purged).toBe(1);
  });

  it('works in bounded batches, and the rest waits for the next pass', async () => {
    for (let i = 0; i < 5; i++) await row('14 months');
    expect(await purgeExpiredPiiAccessRecords(db, { batchSize: 2, maxBatches: 2 })).toBe(4);
    expect(await purgeExpiredPiiAccessRecords(db, { batchSize: 2, maxBatches: 2 })).toBe(1);
  });

  it('a hard-deleted App keeps its rows until then', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: 'pii-db.example' } });
    const app = await db.app.create({ data: { id: generateId(), name: 'a', urn: 'pii-db.example:a', organizationId: org.id } });
    const young = await row('12 months', app.id);
    await row('13 months 1 day', app.id);
    await db.app.delete({ where: { id: app.id } });
    expect(await ids()).toHaveLength(2);
    await purgeExpiredPiiAccessRecords(db);
    expect(await ids()).toEqual([young]);
  });
});

describe('the stored owner of a deleted App (#6737)', () => {
  const stored = () => db.piiAccessAppOwner.findMany();
  async function app(slug: string) {
    const org = await db.organization.upsert({ where: { urn: 'pii-db.example' }, create: { id: generateId(), name: 'o', urn: 'pii-db.example' }, update: {} });
    return db.app.create({ data: { id: generateId(), name: slug, urn: `pii-db.example:${slug}`, organizationId: org.id } });
  }

  it('is written by the first deletion alone, and only for an App with a record', async () => {
    const [a, bare] = [await app('a'), await app('bare')];
    await row('1 day', a.id);
    const first = new Date('2026-01-02T03:04:05.678Z');
    await db.app.updateMany({ data: { name: 'last' } });
    await db.app.updateMany({ data: { uninstalledAt: first } });
    expect(await stored()).toEqual([]);
    await db.app.updateMany({ data: { deletedAt: first } });
    const owner = { appId: a.id, appName: 'last', organizationId: a.organizationId, ownerUserId: null, deletedAt: first };
    expect(await stored()).toEqual([expect.objectContaining(owner)]);
    await db.app.updateMany({ data: { deletedAt: new Date(), name: 'later' } });
    await db.app.update({ where: { id: a.id }, data: { deletedAt: null } });
    await db.app.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    await db.app.deleteMany({ where: { id: { in: [a.id, bare.id] } } });
    expect(await stored()).toEqual([expect.objectContaining(owner)]);
  });

  it('names one owner, never two and never none', async () => {
    const make = (over: object) => db.piiAccessAppOwner.create({ data: { appId: generateId(), appName: 'n', deletedAt: new Date(), ...over } });
    for (const over of [{}, { organizationId: 'o', ownerUserId: 'u' }]) await expect(make(over)).rejects.toThrow(/chk_pii_access_app_owner/);
    await make({ ownerUserId: 'u' });
  });
});
