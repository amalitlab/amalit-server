/**
 * #6919: the share merge judges which share is live by one reading of the database clock. That reading is naive UTC, like
 * `memory_shares.ends_at`, and has to reach the comparisons as UTC text: bound back as a `Date`, Postgres reads it in the
 * session's zone and the clock shifts by the zone's offset. The merge runs on connections with their own zone, never
 * changing the shared database zone (the pattern of mergeUsers.timezone3197.test.ts). Every end time is fixed, built once
 * from one base `Date`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../test/mergeConsent.js';

const HOUR = 3_600_000;
const clients: PrismaClient[] = [];
beforeEach(async () => { await cleanDb(db); });
afterAll(async () => { await Promise.all(clients.map((c) => c.$disconnect())); });

type Role = 'reader' | 'writer';
type Share = { role: Role; endsAt: Date | null };

/** The target's share of one memory after the merge, for a source and a target holding the given shares. */
async function merged(zone: string, source: Share, target: Share): Promise<Share> {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('options', `-c TimeZone=${zone}`);
  const client = new PrismaClient({ datasourceUrl: url.toString() });
  clients.push(client);
  expect((await client.$queryRawUnsafe<Array<{ zone: string }>>('SELECT current_setting(\'TimeZone\') AS zone'))[0]!.zone).toBe(zone);
  const [from, to, grantor] = await Promise.all(['from', 'to', 'grantor'].map((handle) => db.user.create({ data: { handle: `clock6919-${handle}` } })));
  const org = await db.organization.create({ data: { name: 'Clock', urn: 'clock6919.test' } });
  const memory = await db.memory.create({ data: { name: 'shared', urn: 'clock6919.test:shared', class: 'knowledge', organizationId: org.id } });
  for (const [user, share] of [[from!, source], [to!, target]] as const) {
    await db.memoryShare.create({ data: { memoryId: memory.id, granteeId: user.id, grantorId: grantor!.id, role: share.role, endsAt: share.endsAt } });
  }
  await mergeUsers(client, { sourceUserId: from!.id, targetUserId: to!.id });
  const row = await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: memory.id, granteeId: to!.id } } });
  expect(await db.memoryShare.count({ where: { memoryId: memory.id } })).toBe(1);
  return { role: row.role as Role, endsAt: row.endsAt };
}

describe.each(['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])('#6919 the share merge reads the clock as UTC in %s', (zone) => {
  const base = Date.now();
  const at = (hours: number) => new Date(base + hours * HOUR);

  it('target ended, source live and ending in 1 hour: the source\'s whole share wins (east of UTC reads it as ended)', async () => {
    expect(await merged(zone, { role: 'writer', endsAt: at(1) }, { role: 'reader', endsAt: at(-3) })).toEqual({ role: 'writer', endsAt: at(1) });
  });

  it('both ended, the target 2 hours ago as reader and the source 1 hour ago as writer: the target\'s row stays (west of UTC reads both as live)', async () => {
    expect(await merged(zone, { role: 'writer', endsAt: at(-1) }, { role: 'reader', endsAt: at(-2) })).toEqual({ role: 'reader', endsAt: at(-2) });
  });

  it('equal end times still ahead: the stronger role wins, the source\'s here', async () => {
    const same = at(2);
    expect(await merged(zone, { role: 'writer', endsAt: same }, { role: 'reader', endsAt: same })).toEqual({ role: 'writer', endsAt: same });
  });

  it('equal end times still ahead: a weaker source role leaves the target\'s share', async () => {
    const same = at(2);
    expect(await merged(zone, { role: 'reader', endsAt: same }, { role: 'writer', endsAt: same })).toEqual({ role: 'writer', endsAt: same });
  });
});
