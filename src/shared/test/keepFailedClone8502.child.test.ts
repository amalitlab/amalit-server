/**
 * #8502: the worker half, end to end. Each case runs a child `vitest run` (vitest.keepFailed8502.config.ts) with
 * AMALIT_TEST_KEEP_FAILED_CLONE=1 on a probe file, then checks what a person would: the clone the teardown names is
 * really there (so `workerDbName` matches what perWorkerDb created), it carries a keep note, and the output has the
 * state read at the failure. A failing test and a throwing beforeAll are kept; a passing file is not.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { baseDbName, maintenanceUrl, parseWorkerDbName, quoteDbIdent } from './dbWorkers.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const vitestBin = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));

function child(probe: string, flag: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env };
  // The child is its own run: it stamps its own id and scope, and is not a worker of this one.
  for (const k of Object.keys(env)) if (k.startsWith('VITEST') || k === 'AMALIT_TEST_RUN_ID' || k === 'AMALIT_TEST_RUN_SCOPE') delete env[k];
  delete env.HADRON_TEST_KEEP_FAILED_CLONE;
  if (flag === undefined) delete env.AMALIT_TEST_KEEP_FAILED_CLONE; else env.AMALIT_TEST_KEEP_FAILED_CLONE = flag;
  const r = spawnSync(process.execPath, [vitestBin, 'run', '--config', 'vitest.keepFailed8502.config.ts', `src/shared/test/fixtures/keepFailed8502/${probe}.probe.ts`], { cwd: root, env, encoding: 'utf8', timeout: 150_000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '') };
}

async function withAdmin<T>(f: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: maintenanceUrl() });
  await c.connect();
  try { return await f(c); } finally { await c.end(); }
}

/** Read the named clone's keep note, then drop it (only a worker clone of this base that carries the note). */
async function noteThenDrop(name: string): Promise<string | null> {
  return withAdmin(async (c) => {
    expect(parseWorkerDbName(name, baseDbName()), `${name} is a worker clone name`).not.toBeNull();
    const { rows } = await c.query<{ note: string | null }>("SELECT shobj_description(oid, 'pg_database') AS note FROM pg_database WHERE datname = $1", [name]);
    const note = rows[0]?.note ?? null;
    if (rows.length && note?.startsWith('amalit-keep-failed-clone until=')) await c.query(`DROP DATABASE ${quoteDbIdent(name)} WITH (FORCE)`);
    return rows.length ? note : null;
  });
}

describe('#8502 a child vitest run with the flag set', () => {
  for (const probe of ['failing', 'hook'] as const) {
    it(`keeps the clone of a ${probe === 'failing' ? 'failing test' : 'file whose beforeAll throws'}, with a keep note and the state read at the failure`, () => {
      const r = child(probe, '1');
      expect(r.code).not.toBe(0);
      const name = /keeping clone (\S+)/.exec(r.out)?.[1];
      expect(name, r.out.slice(-1500)).toBeTruthy();
      expect(r.out).toMatch(/state read by the failing worker at the failure: \{"at":"[^"]+","dims":\[\],"indexSize":\[\{"size":"[0-9]+"\}\]\}/);
      expect(r.out).toContain('after');
      return noteThenDrop(name!).then((note) => expect(note, `${name} exists and is noted`).toMatch(/^amalit-keep-failed-clone until=/));
    }, 170_000);
  }

  it('keeps nothing for a passing file', () => {
    const r = child('passing', '1');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('keeping clone');
  }, 170_000);

  it('keeps nothing and prints nothing for a failing file with the flag unset', () => {
    const r = child('failing', undefined);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('[keep-failed-clone]');
  }, 170_000);
});
