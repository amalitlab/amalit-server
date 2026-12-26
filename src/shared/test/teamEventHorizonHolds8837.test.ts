/**
 * amalit-server#8837: a refused horizon wait lists the instance's sessions (#5165), most of which cannot hold THIS database's
 * horizon since #8569, so another run's long idle transaction read like the cause when it was only listed. Each listed session
 * now says whether it may hold: `may_hold_horizon` is true for a transaction with an id in this database (or one whose database
 * is unknown, as the horizon's own rule has it) and false for one in another database or one with a snapshot and no id
 * (autovacuum, a reader). The ones that may come first, after the blockers, so the list's cap cannot cut one behind older
 * sessions that cannot hold.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../integrations/db/client.js';
import { maintenanceUrl } from './dbWorkers.js';
import { describeHorizonHolders } from './teamEventHorizon.js';

const opened: Client[] = [];
async function session(url: string, applicationName: string, begin: string, then: string): Promise<void> {
  const u = new URL(url);
  u.searchParams.set('application_name', applicationName);
  const client = new Client({ connectionString: u.toString() });
  await client.connect();
  opened.push(client);
  await client.query(begin);
  await client.query(then);
}
afterEach(async () => {
  for (const client of opened.splice(0)) {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
});

const listed = async (limit?: number): Promise<Array<Record<string, unknown>>> => JSON.parse(await describeHorizonHolders(db, { limit }));

describe('#8837 the holder list says which sessions may hold this database\'s horizon', () => {
  it('a transaction with an id here may; one in another database, and one with a snapshot and no id, may not', async () => {
    // Oldest first, so the old ordering would list the two that cannot hold ahead of the one that can.
    await session(maintenanceUrl(), 'foreign-8837', 'BEGIN', 'SELECT pg_current_xact_id()');
    await session(process.env.DATABASE_URL!, 'snapshot-only-8837', 'BEGIN ISOLATION LEVEL REPEATABLE READ', 'SELECT 1');
    await session(process.env.DATABASE_URL!, 'here-8837', 'BEGIN', 'SELECT pg_current_xact_id()');
    const rows = await listed(1_000); // the instance's list is capped at 10 by default: a shared host has older sessions
    const by = (name: string) => rows.find((r) => r.application_name === name);
    expect(by('here-8837')?.may_hold_horizon).toBe(true);
    expect(by('foreign-8837')?.may_hold_horizon).toBe(false);
    expect(by('snapshot-only-8837')?.may_hold_horizon).toBe(false);
    // Blockers come first by design (#6697), whatever they hold: the order claim is about the rest.
    const blockers = new Set(rows.flatMap((r) => r.blocked_by as number[]));
    const rest = rows.filter((r) => !blockers.has(r.pid as number)).map((r) => r.may_hold_horizon);
    expect(rest.lastIndexOf(true), 'the ones that may hold come before the ones that cannot').toBeLessThan(rest.indexOf(false) === -1 ? Infinity : rest.indexOf(false));
  });

  it('with the default cap, a holder stays listed behind eleven older sessions that cannot hold', async () => {
    for (let i = 0; i < 11; i++) await session(maintenanceUrl(), `older-foreign-8837-${i}`, 'BEGIN', 'SELECT pg_current_xact_id()');
    await session(process.env.DATABASE_URL!, 'late-holder-8837', 'BEGIN', 'SELECT pg_current_xact_id()');
    const rows = await listed();
    expect(rows.length).toBeLessThanOrEqual(10);
    expect(rows.find((r) => r.application_name === 'late-holder-8837')?.may_hold_horizon).toBe(true);
  });
});
