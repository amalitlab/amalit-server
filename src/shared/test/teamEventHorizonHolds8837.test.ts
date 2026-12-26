/**
 * amalit-server#8837: a refused horizon wait lists the instance's sessions (#5165), most of which cannot hold THIS database's
 * horizon since #8569, so a long idle transaction of another run read like the cause when it was only listed (a report named
 * another run's 40 s `moveTimeout5230` session; an expression run against 250 open transactions of another database never held).
 * Each listed session now says whether it can: `holds_horizon` is true for a transaction with an id in this database and false
 * for one in another database or one with a snapshot and no id (autovacuum, a reader), and the holders that can come first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../integrations/db/client.js';
import { maintenanceUrl } from './dbWorkers.js';
import { settleTeamEventHorizon } from './teamEventHorizon.js';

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

async function holdersOfRefusal(): Promise<Array<Record<string, unknown>>> {
  const message = await settleTeamEventHorizon(db, { budgetMs: 0 }).then(() => '', (e: Error) => e.message);
  return JSON.parse(message.split('; holders: ')[1]!.split('; failing: ')[0]!);
}

describe('#8837 the holder list says which sessions can hold this database\'s horizon', () => {
  it('a transaction with an id here holds; one in another database, and one with a snapshot and no id, do not', async () => {
    // Oldest first, so the LIMIT and the old ordering would list the two that cannot hold ahead of the one that can.
    await session(maintenanceUrl(), 'foreign-8837', 'BEGIN', 'SELECT pg_current_xact_id()');
    await session(process.env.DATABASE_URL!, 'snapshot-only-8837', 'BEGIN ISOLATION LEVEL REPEATABLE READ', 'SELECT 1');
    await session(process.env.DATABASE_URL!, 'here-8837', 'BEGIN', 'SELECT pg_current_xact_id()');
    const rows = await holdersOfRefusal();
    const by = (name: string) => rows.find((r) => r.application_name === name);
    expect(by('here-8837')?.holds_horizon).toBe(true);
    expect(by('foreign-8837')?.holds_horizon).toBe(false);
    expect(by('snapshot-only-8837')?.holds_horizon).toBe(false);
    // Blockers come first by design (#6697), whatever they hold: the order claim is about the rest. The list is the
    // instance's, so another test's blocker can be in it.
    const blockers = new Set(rows.flatMap((r) => r.blocked_by as number[]));
    const rest = rows.filter((r) => !blockers.has(r.pid as number)).map((r) => r.holds_horizon);
    expect(rest.lastIndexOf(true), 'the holders that can hold come before the ones that cannot').toBeLessThan(rest.indexOf(false) === -1 ? Infinity : rest.indexOf(false));
  });
});
