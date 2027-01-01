import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #5870 — `chk_relaunch_stuck_episodes_shape` (#5826, prisma/relaunch-stuck-invariants.sql) refuses a RELAUNCH_REFUSED
 * or RELAUNCH_FAILED episode whose `repair_reason` is NULL. Before, `repair_reason IN (…)` evaluated to NULL for a NULL
 * reason and a CHECK passes on NULL, so the row was admitted. The door already refuses that report
 * (`repairRefusal`, REPAIR_REASON_INVALID, cor:agt:070:01); the database now refuses it too.
 *
 * The migration that tightens it refuses on data with SQLSTATE HDPRF (CLAUDE.md, #3770), so a violating row stops
 * neither boot nor the image with a raw 23514 (the P3009 crash loop of #3236). The migration tests put the database back
 * into its shape before the migration (the #5826 CHECK), seed through it, and run the migration file in one batch, as
 * `prisma migrate deploy` sends it.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const NAME = '20261215000000_relaunch_stuck_reason_required';
const prismaFile = (rel: string) => new URL(`../../../../../prisma/${rel}`, import.meta.url);
const SOURCE = readFileSync(prismaFile('relaunch-stuck-invariants.sql'), 'utf8');
/** Read lazily: on main the file does not exist, and only the tests that need it should fail for that. */
const migration = () => readFileSync(prismaFile(`migrations/${NAME}/migration.sql`), 'utf8');

/** The #5826 CHECK, as 20261201160000_relaunch_stuck created it: the shape of the database before this migration. */
const CHECK_5826 = `ALTER TABLE relaunch_stuck_episodes DROP CONSTRAINT IF EXISTS chk_relaunch_stuck_episodes_shape;
ALTER TABLE relaunch_stuck_episodes ADD CONSTRAINT chk_relaunch_stuck_episodes_shape CHECK (
  (ended_at IS NULL OR ended_at >= opened_at) AND (
    (repair = 'RELAUNCH_REFUSED' AND repair_reason IN ('IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'NO_LAUNCHER_PROFILE'))
    OR (repair = 'RELAUNCH_FAILED' AND repair_reason IN ('LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED'))
    OR (repair IN ('CAP_REACHED', 'NO_SNAPSHOT') AND repair_reason IS NULL)
  )
);`;

async function sql(text: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return await c.query(text); } finally { await c.end(); }
}

let appId: string;
const workers: string[] = [];

/** One worker per episode: at most one OPEN episode per worker (relaunch_stuck_episodes_one_open_uniq). */
async function worker(): Promise<string> {
  const owner = (await db.app.findUniqueOrThrow({ where: { id: appId }, select: { ownerUserId: true } })).ownerUserId!;
  const agent = await db.agent.create({
    data: { id: generateId(), name: 'A', urn: `a-${generateId().toLowerCase()}`, ownerUserId: owner },
    select: { id: true },
  });
  const n = `w${workers.length}`;
  const w = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: n, slug: n },
    select: { id: true },
  });
  workers.push(w.id);
  return w.id;
}

const episode = async (repair: string, repairReason: string | null) =>
  db.relaunchStuckEpisode.create({ data: { appId, workerId: await worker(), repair, repairReason, openedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  workers.length = 0;
  const owner = await db.user.create({ data: { id: generateId(), roles: ['READER'] }, select: { id: true } });
  appId = (await db.app.create({
    data: { id: generateId(), name: 'R', urn: `r5870-${generateId().toLowerCase()}:team`, ownerUserId: owner.id },
    select: { id: true },
  })).id;
});
// Leave the database in the shape of the checked-in source, whatever a test did to it.
afterAll(async () => { await cleanDb(db); await sql(SOURCE); });

describe('#5870 the CHECK refuses a refused or failed episode with no reason', () => {
  it.each(['RELAUNCH_REFUSED', 'RELAUNCH_FAILED'])('%s with a NULL repair_reason is refused (23514, the shape CHECK)', async (repair) => {
    const err = await episode(repair, null).then(() => null, (e: unknown) => String((e as Error)?.message ?? e));
    expect(err).toMatch(/chk_relaunch_stuck_episodes_shape/);
    expect(err).toMatch(/23514/);
    expect(await db.relaunchStuckEpisode.count()).toBe(0);
  });

  it('every shape the door writes is still admitted (each reason of each set, and the two kinds with none)', async () => {
    const shapes: [string, string | null][] = [
      ...['IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'NO_LAUNCHER_PROFILE'].map((r): [string, string] => ['RELAUNCH_REFUSED', r]),
      ...['LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED'].map((r): [string, string] => ['RELAUNCH_FAILED', r]),
      ['CAP_REACHED', null], ['NO_SNAPSHOT', null],
    ];
    for (const [repair, reason] of shapes) await episode(repair, reason);
    expect(await db.relaunchStuckEpisode.count()).toBe(shapes.length);
  });

  it('a reason from the other set, or a reason on a kind that takes none, is still refused', async () => {
    await expect(episode('RELAUNCH_REFUSED', 'TIMEOUT')).rejects.toThrow(/chk_relaunch_stuck_episodes_shape/);
    await expect(episode('RELAUNCH_FAILED', 'DUPLICATE_AGENT')).rejects.toThrow(/chk_relaunch_stuck_episodes_shape/);
    await expect(episode('CAP_REACHED', 'TIMEOUT')).rejects.toThrow(/chk_relaunch_stuck_episodes_shape/);
  });
});

describe(`#5870 migration ${NAME}`, () => {
  // "Sorts last" held when it was written (after 20261204000000_chat_turns); pinning it would fail the next migration's
  // author, so the pin asserts only that it runs after the #5826 one it tightens.
  it('exists, runs after the #5826 migration, and carries prisma/relaunch-stuck-invariants.sql verbatim', () => {
    expect(existsSync(prismaFile(`migrations/${NAME}/migration.sql`))).toBe(true);
    const dirs = readdirSync(prismaFile('migrations')).filter((d) => /^\d{14}_/.test(d)).sort();
    const predecessor = dirs.indexOf('20261201160000_relaunch_stuck');
    expect(predecessor).toBeGreaterThan(-1);
    expect(dirs.indexOf(NAME)).toBeGreaterThan(predecessor);
    expect(migration().endsWith(`\n${SOURCE}`)).toBe(true);
  });

  it('guards with HDPRF before the CHECK is re-added, under the lock the ALTER takes', () => {
    const src = SOURCE;
    const guard = src.indexOf("USING ERRCODE = 'HDPRF'");
    expect(guard).toBeGreaterThan(-1);
    expect(src.indexOf('LOCK TABLE relaunch_stuck_episodes IN ACCESS EXCLUSIVE MODE')).toBeGreaterThan(-1);
    expect(src.indexOf('LOCK TABLE relaunch_stuck_episodes IN ACCESS EXCLUSIVE MODE')).toBeLessThan(guard);
    expect(guard).toBeLessThan(src.indexOf('ADD CONSTRAINT chk_relaunch_stuck_episodes_shape'));
  });

  it('on a clean database it applies, keeps one valid episode of each kind, and the tightened CHECK holds', async () => {
    await sql(CHECK_5826);
    const kept = [
      await episode('RELAUNCH_REFUSED', 'NO_LAUNCHER_PROFILE'),
      await episode('RELAUNCH_FAILED', 'VERIFY_FAILED'),
      await episode('CAP_REACHED', null),
      await episode('NO_SNAPSHOT', null),
    ];
    await sql(migration());
    const after = await db.relaunchStuckEpisode.findMany({ select: { id: true, repair: true, repairReason: true } });
    expect(after.map((r) => r.id).sort()).toEqual(kept.map((r) => r.id).sort());
    // The hole the issue names, closed by this migration itself (the old CHECK admitted both just before it ran).
    await expect(episode('RELAUNCH_REFUSED', null)).rejects.toThrow(/chk_relaunch_stuck_episodes_shape/);
    await expect(episode('RELAUNCH_FAILED', null)).rejects.toThrow(/chk_relaunch_stuck_episodes_shape/);
  });

  it.each(['RELAUNCH_REFUSED', 'RELAUNCH_FAILED'])('refuses with HDPRF, not 23514, when a %s row has no reason, and changes nothing', async (repair) => {
    await sql(CHECK_5826);
    const good = await episode('CAP_REACHED', null);
    const bad = await episode(repair, null); // admitted by the #5826 CHECK: the defect
    const err = await sql(migration()).then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(err?.code).toBe('HDPRF');
    expect(err?.message).toMatch(/#5870: 1 relaunch_stuck_episodes row\(s\)/);
    // Rolled back whole: both rows stand and the old CHECK is still the one in force (it admits another such row).
    expect((await db.relaunchStuckEpisode.findMany({ select: { id: true } })).map((r) => r.id).sort()).toEqual([good.id, bad.id].sort());
    await expect(episode(repair, null)).resolves.toBeTruthy();
  });
});
