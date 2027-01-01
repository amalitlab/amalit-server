/**
 * #6518 part 4 (hrn:node:hadronmemory.com:specs:cor:acl:140:03, "The Note On A Recorded Use", QHB/QHM answer A): the database
 * half of blanking a use's note, tested at the database with real UPDATEs. `hadron_append_only_grant_event` admits exactly one
 * UPDATE (a USE event's `detail` from a value to NULL, both blanking columns from NULL to a value in the same statement, every other
 * column unchanged) and `chk_grant_events_shape` keeps the blanking columns' shape. Acceptance 5 of the issue.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { dropTestActions, insertEvent, insertGrant, seedWorld, type World } from '../../test/grantFixtures3668.js';

let w: World;
beforeEach(async () => { await cleanDb(db); w = await seedWorld(); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const exec = (sql: string, ...params: unknown[]) => db.$executeRawUnsafe(sql, ...params);
const row = async (id: string) => (await db.$queryRawUnsafe<any[]>('SELECT * FROM grant_events WHERE id = $1', id))[0];
const NOTE = 'reading the deploy log for the 16:20 release';
const BLANK = `detail = NULL, detail_blanked_at = TIMESTAMP '2000-01-01 00:00:00', detail_blanked_by_user_id = 'manager-1'`;

async function useWithNote(over: Record<string, unknown> = {}): Promise<{ g: string; e: string }> {
  const g = await insertGrant(w);
  const e = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId, session_id: w.sessionId, detail: NOTE, ...over } as never);
  return { g, e };
}
/** A refused write leaves the row exactly as it was. */
async function refusedAndUnchanged(id: string, sql: string, pattern: RegExp) {
  const before = await row(id);
  await expect(exec(sql, id)).rejects.toThrow(pattern);
  expect(await row(id)).toEqual(before);
}

describe('#6518: the one UPDATE grant_events admits (blanking a use\'s note)', () => {
  it('B1: detail to NULL with both stamps in one statement passes; the time is the database clock, whatever the statement wrote', async () => {
    const { e } = await useWithNote();
    const before = await row(e);
    await exec(`UPDATE grant_events SET ${BLANK} WHERE id = $1`, e);
    const after = await row(e);
    expect(after.detail).toBeNull();
    expect(after.detail_blanked_by_user_id).toBe('manager-1');
    expect(Math.abs(new Date(after.detail_blanked_at).getTime() - Date.now())).toBeLessThan(60_000);
    // Every other column is as it was.
    for (const k of ['id', 'grant_id', 'app_id', 'action', 'at', 'actor_user_id', 'worker_id', 'session_id', 'run_id']) expect(after[k], k).toEqual(before[k]);
  });

  it('B2: refused, the row unchanged: detail to other text; NULL without stamps; stamps with detail kept; one stamp alone', async () => {
    const { e } = await useWithNote();
    for (const set of [
      `detail = 'other words'`,
      `detail = NULL`,
      `detail_blanked_at = TIMESTAMP '2000-01-01', detail_blanked_by_user_id = 'manager-1'`,
      `detail = NULL, detail_blanked_at = TIMESTAMP '2000-01-01'`,
      `detail = NULL, detail_blanked_by_user_id = 'manager-1'`,
      `detail = NULL, detail_blanked_at = TIMESTAMP '2000-01-01', detail_blanked_by_user_id = ''`,
    ]) await refusedAndUnchanged(e, `UPDATE grant_events SET ${set} WHERE id = $1`, /grant events are append-only|chk_grant_events_shape/);
  });

  it('B3: refused, the row unchanged: any other column changed, alone or together with a valid blanking', async () => {
    const { e } = await useWithNote();
    for (const set of [
      // Worker and session ids are fenced against identities that exist (#1162), so they are changed to NULL, which that fence admits.
      `action = 'REVOKE'`, `actor_user_id = 'x'`, `worker_id = NULL`, `session_id = NULL`, `run_id = 'r-1'`,
      `at = TIMESTAMP '2000-01-01'`, `app_id = '${w.app2Id}'`, `id = 'another-id'`, `grant_id = 'another-grant'`,
    ]) {
      await refusedAndUnchanged(e, `UPDATE grant_events SET ${set} WHERE id = $1`, /grant events are append-only/);
      await refusedAndUnchanged(e, `UPDATE grant_events SET ${BLANK}, ${set} WHERE id = $1`, /grant events are append-only/);
    }
  });

  it('B4: after a blanking nothing moves again: the stamps can be neither changed nor cleared, and the note cannot come back', async () => {
    const { e } = await useWithNote();
    await exec(`UPDATE grant_events SET ${BLANK} WHERE id = $1`, e);
    for (const set of [
      `detail_blanked_by_user_id = 'manager-2'`,
      `detail_blanked_at = TIMESTAMP '2001-01-01'`,
      `detail_blanked_at = NULL, detail_blanked_by_user_id = NULL`,
      `detail = 'restored', detail_blanked_at = NULL, detail_blanked_by_user_id = NULL`,
      BLANK,
    ]) await refusedAndUnchanged(e, `UPDATE grant_events SET ${set} WHERE id = $1`, /grant events are append-only|chk_grant_events_shape/);
  });

  it('B5: a USE event with no note, and an event of another kind, cannot be blanked', async () => {
    const g = await insertGrant(w);
    const bare = await insertEvent(w, g, { action: 'USE' });
    const create = await insertEvent(w, g, { action: 'CREATE' });
    for (const e of [bare, create]) await refusedAndUnchanged(e, `UPDATE grant_events SET ${BLANK} WHERE id = $1`, /grant events are append-only|chk_grant_events_shape/);
  });

  it('B6: DELETE stays refused while the App exists, blanked or not', async () => {
    const { e } = await useWithNote();
    await exec(`UPDATE grant_events SET ${BLANK} WHERE id = $1`, e);
    await refusedAndUnchanged(e, 'DELETE FROM grant_events WHERE id = $1', /grant events are append-only/);
  });
});

describe('#6518: chk_grant_events_shape keeps the blanking columns\' shape', () => {
  it('S1: both set or both NULL; set only on a USE event, with no detail, and a non-empty blanker', async () => {
    const g = await insertGrant(w);
    const stamps = { detail_blanked_at: new Date(), detail_blanked_by_user_id: 'manager-1' };
    await insertEvent(w, g, { action: 'USE', ...stamps } as never);
    for (const over of [
      { action: 'USE', detail_blanked_at: new Date() },
      { action: 'USE', detail_blanked_by_user_id: 'manager-1' },
      { action: 'USE', detail: NOTE, ...stamps },
      { action: 'USE', detail_blanked_at: new Date(), detail_blanked_by_user_id: '' },
      { action: 'CREATE', ...stamps },
    ]) await expect(insertEvent(w, g, over as never), JSON.stringify(Object.keys(over))).rejects.toThrow(/chk_grant_events_shape/);
  });
});
