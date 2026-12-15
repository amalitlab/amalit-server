/**
 * #6321: what the database itself guarantees of the personal-data access record: append-only, 13 months, no cascade, and the
 * serve role's lost privileges. The rows carry their own recorded_at, so the retention boundary is driven, not waited for.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { revokeRuntimeMigrations } from '../../../../../scripts/db/revoke-runtime-migrations.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { purgeExpiredPiiAccessRecords } from './purge.js';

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

it('the migration ends with the invariants file verbatim, and post-push includes it', () => {
  expect(file('migrations/20261215180000_pii_access_records/migration.sql').endsWith(file('pii-access-invariants.sql'))).toBe(true);
  expect(file('post-push.sql')).toContain('\\ir pii-access-invariants.sql');
});

describe('the append-only guard', () => {
  it('refuses every update, at any age, and the delete of a row younger than 13 months', async () => {
    const young = await row('12 months'), old = await row('13 months 1 day');
    for (const id of [young, old]) await expect(db.$executeRaw`UPDATE pii_access_records SET path = 'x' WHERE id = ${id}`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM pii_access_records WHERE id = ${young}`).rejects.toThrow(/append-only/);
    expect(await db.$executeRaw`DELETE FROM pii_access_records WHERE id = ${old}`).toBe(1);
    expect(await ids()).toEqual([young]);
  });

  it('holds for the serve role, which also loses UPDATE and TRUNCATE themselves', async () => {
    const young = await row('12 months'), old = await row('13 months 1 day');
    const role = `pii_serve_${randomBytes(5).toString('hex')}`;
    const owner = new Client({ connectionString: process.env.DATABASE_URL });
    await owner.connect();
    try {
      await owner.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER`);
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON pii_access_records TO ${role}`);
      await revokeRuntimeMigrations(owner, role);
      await owner.query(`SET ROLE ${role}`);
      for (const sql of [`UPDATE pii_access_records SET path = 'x'`, 'TRUNCATE pii_access_records']) await expect(owner.query(sql), sql).rejects.toMatchObject({ code: '42501' });
      await expect(owner.query('DELETE FROM pii_access_records WHERE id = $1', [young])).rejects.toMatchObject({ code: '23514' });
      expect((await owner.query('DELETE FROM pii_access_records WHERE id = $1', [old])).rowCount).toBe(1);
    } finally {
      await owner.query('RESET ROLE').catch(() => undefined);
      await owner.query(`DROP OWNED BY ${role}`).catch(() => undefined);
      await owner.query(`DROP ROLE IF EXISTS ${role}`);
      await owner.end();
    }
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
