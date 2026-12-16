/** #1162: deployment parity and the closed, typed writer-fence inventory. */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { workerReferenceError } from './workerReferenceError.js';

const source = readFileSync(new URL('../../../../prisma/worker-reference-invariants.sql', import.meta.url), 'utf8');
// A table created AFTER the closed #1162 migration cannot be added to it (the migration replays in order, so a trigger on
// a later table would fail a fresh deploy). Such a table puts its fence trigger in its own invariants file; the inventory
// is the union. The later files are read from the directory (#6734), so a new one needs no edit here; post-push.sql
// must apply every one of them (checked below), so a file that is not applied cannot make a fence look present.
const prismaDir = new URL('../../../../prisma/', import.meta.url);
const invariantFiles = readdirSync(prismaDir).filter((f) => f.endsWith('-invariants.sql')).sort();
// The inventory order matters: the checks below read the LAST trigger on a table, and a later file may re-create one
// (agent-task-carried-finish re-creates agent_tasks with the carrier added), so the #1162 file comes first.
const laterFences = invariantFiles.filter((f) => f !== 'worker-reference-invariants.sql').map((f) => readFileSync(new URL(f, prismaDir), 'utf8'));
const inventory = [source, ...laterFences].join('\n');
/** The files a psql script includes with a real `\\ir <file>` line: an include commented out on a line or inside a (multi-line) block comment, or a longer name, does not count. */
// psql nests block comments, so a closing delimiter ends only the innermost one.
const stripBlockComments = (sql: string) => {
  let depth = 0;
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    if (sql.startsWith('/*', i)) { depth++; i++; } else if (depth > 0 && sql.startsWith('*/', i)) { depth--; i++; } else if (depth === 0) out += sql[i];
  }
  return out;
};
const appliedBy = (sql: string) =>
  new Set([...stripBlockComments(sql).matchAll(/^[ \t]*\\ir[ \t]+(\S+)[ \t]*(?:--.*)?$/gm)].map((m) => m[1]));
describe('#1162 reference fence deployment', () => {
  it('ships byte-identical migration and post-push guards', () => {
    // The guard file is its migrations, in order: the #1162 fence, then each later table that joined the inventory.
    const migrations = ['20261016050000_worker_reference_fence', '20261019040100_worker_wake_acks_fence', '20261020030200_stop_signal_worker_fence', '20261022000100_compiled_prompt_worker_fence', '20261024100300_context_reset_worker_fence', '20261024120100_ticker_generated_worker_fence', '20261105170100_content_validation_reporter_worker_fence', '20261107010100_grants_worker_fence', '20261109200100_grant_signing_worker_fence', '20261110102100_supersession_reference_fence']
      .map((m) => readFileSync(new URL(`../../../../prisma/migrations/${m}/migration.sql`, import.meta.url), 'utf8'));
    expect(migrations.join('')).toBe(source);
    expect(readFileSync(new URL('../../../../prisma/post-push.sql', import.meta.url), 'utf8')).toContain('\\ir worker-reference-invariants.sql');
  });

  it('applies every invariants file the inventory reads (#6734)', () => {
    const applied = appliedBy(readFileSync(new URL('post-push.sql', prismaDir), 'utf8'));
    const notApplied = invariantFiles.filter((f) => !applied.has(f));
    expect(notApplied, 'an invariants file post-push.sql does not apply').toEqual([]);
  });

  it('counts only an executable psql include as applying a file (#6734)', () => {
    const sql = ['\\ir a-invariants.sql', '-- \\ir b-invariants.sql', '  \\ir c-invariants.sql -- trailing note', '\\ir d-invariants.sql.bak', '/* \\ir e-invariants.sql */', '/* a note', '\\ir g-invariants.sql', 'end of note */', '/* outer /* inner */', '\\ir h-invariants.sql', '*/', '\\ir f-invariants.sql'].join('\n');
    const applied = appliedBy(sql);
    expect(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].filter((x) => applied.has(`${x}-invariants.sql`))).toEqual(['a', 'c', 'f']);
  });

  it('enumerates every typed scalar Worker/session column in the current schema', () => {
    for (const model of Prisma.dmmf.datamodel.models) {
      const table = model.dbName ?? model.name;
      const trigger = inventory.split(`CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "${table}"`).at(-1)?.split(';')[0];
      for (const field of model.fields.filter((f) => f.kind === 'scalar' && /(?:worker|session)Id$/i.test(f.name))) {
        expect(trigger, `${model.name}.${field.name} missing from closed fence inventory`).toContain(`'${/workerId$/i.test(field.name) ? 'w' : 's'}:$.${field.dbName ?? field.name}'`);
      }
    }
  });

  it('only maps the typed guard marker, never arbitrary database failures', () => {
    const missing = 'missing-worker';
    const typed = new Prisma.PrismaClientUnknownRequestError(`PostgresError { code: "P1162", message: "WORKER_REFERENCE_NOT_FOUND ref=${Buffer.from(missing).toString('hex')} kind=worker writer=nodes" }`, { clientVersion: 'test' });
    expect(workerReferenceError(typed)?.extensions).toMatchObject({ code: 'WORKER_REFERENCE_NOT_FOUND', workerRef: missing, writer: 'nodes' });
    expect(workerReferenceError(new Prisma.PrismaClientUnknownRequestError('some other failure', { clientVersion: 'test' }))).toBeNull();
    expect(workerReferenceError(new Error(typed.message))).toBeNull();
    expect(workerReferenceError(new Prisma.PrismaClientUnknownRequestError(
      'Invocation input: WORKER_REFERENCE_NOT_FOUND ref=616263 kind=worker writer=nodes', { clientVersion: 'test' },
    ))).toBeNull();
  });
});
