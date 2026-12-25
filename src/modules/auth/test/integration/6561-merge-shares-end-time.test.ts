/**
 * #6561 (cor:dmo:060:08): an account merge never brings an ended share back, and never pairs one share's role with the
 * other's end time. Real Postgres, the real merge.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../mergeConsent.js';

type Role = 'reader' | 'writer';
let sourceId: string;
let targetId: string;
let ownerId: string;
let memoryId: string;

const HOUR = 3_600_000;
const ended = () => new Date(Date.now() - HOUR);
const inHours = (h: number) => new Date(Date.now() + h * HOUR);

beforeEach(async () => {
  await cleanDb(db);
  const mk = (n: string, gid: number) => db.user.create({ data: { githubUsername: `${n}-6561`, githubId: gid, roles: ['CONTRIBUTOR'] } });
  ownerId = (await mk('owner', 6561001)).id;
  sourceId = (await mk('src', 6561002)).id;
  targetId = (await mk('tgt', 6561003)).id;
  memoryId = (await db.memory.create({ data: { name: 'shared 6561', urn: 'own6561:knowledge', class: 'knowledge', ownerUserId: ownerId, tags: [] } as never })).id;
});

async function merged(target: { role: Role; endsAt: Date | null }, source: { role: Role; endsAt: Date | null }) {
  await db.memoryShare.create({ data: { memoryId, granteeId: targetId, grantorId: ownerId, ...target } });
  await db.memoryShare.create({ data: { memoryId, granteeId: sourceId, grantorId: ownerId, ...source } });
  await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
  const rows = await db.memoryShare.findMany({ where: { memoryId } });
  expect(rows).toHaveLength(1);
  expect(rows[0]!.granteeId).toBe(targetId);
  return rows[0]!;
}

describe('mergeUsers and a share end time (#6561)', () => {
  it('reader forever + ended writer: the ended share adds nothing', async () => {
    const r = await merged({ role: 'reader', endsAt: null }, { role: 'writer', endsAt: ended() });
    expect(r.role).toBe('reader');
    expect(r.endsAt).toBeNull();
  });

  it('reader forever + writer for 1 h: the longer-lasting share wins with its own role', async () => {
    const r = await merged({ role: 'reader', endsAt: null }, { role: 'writer', endsAt: inHours(1) });
    expect(r.role).toBe('reader');
    expect(r.endsAt).toBeNull();
  });

  it('writer for 1 h (target) + reader forever (source): the source, longer-lasting, wins', async () => {
    const r = await merged({ role: 'writer', endsAt: inHours(1) }, { role: 'reader', endsAt: null });
    expect(r.role).toBe('reader');
    expect(r.endsAt).toBeNull();
  });

  it('both ending, different times: the later end wins in each direction', async () => {
    const later = inHours(5);
    const a = await merged({ role: 'reader', endsAt: inHours(1) }, { role: 'writer', endsAt: later });
    expect(a.role).toBe('writer');
    expect(a.endsAt?.getTime()).toBe(later.getTime());
  });

  it('both ending, the target later: the target row is untouched', async () => {
    const later = inHours(5);
    const r = await merged({ role: 'reader', endsAt: later }, { role: 'writer', endsAt: inHours(1) });
    expect(r.role).toBe('reader');
    expect(r.endsAt?.getTime()).toBe(later.getTime());
  });

  it('two shares without an end keep the stronger role (source stronger)', async () => {
    expect((await merged({ role: 'reader', endsAt: null }, { role: 'writer', endsAt: null })).role).toBe('writer');
  });

  it('two shares without an end, target stronger', async () => {
    expect((await merged({ role: 'writer', endsAt: null }, { role: 'reader', endsAt: null })).role).toBe('writer');
  });

  it('reader for 5 h + ended writer: stays reader for 5 h', async () => {
    const end = inHours(5);
    const r = await merged({ role: 'reader', endsAt: end }, { role: 'writer', endsAt: ended() });
    expect(r.role).toBe('reader');
    expect(r.endsAt?.getTime()).toBe(end.getTime());
  });

  it('ended writer (target) + reader forever (source): the live share is kept, not deleted', async () => {
    const r = await merged({ role: 'writer', endsAt: ended() }, { role: 'reader', endsAt: null });
    expect(r.role).toBe('reader');
    expect(r.endsAt).toBeNull();
  });

  it('both ended: stays ended', async () => {
    const r = await merged({ role: 'reader', endsAt: ended() }, { role: 'writer', endsAt: ended() });
    expect(r.endsAt!.getTime()).toBeLessThan(Date.now());
    expect(r.role).toBe('reader');
  });
});
