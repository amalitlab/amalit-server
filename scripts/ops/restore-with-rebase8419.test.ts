/**
 * #8419 (the recurrence of #5782): `reconcileCreate` judged this run's own CREATE DATABASE as "not provably this run's"
 * (`mine = false`, teardown `uncertain`, the database left behind) on the PostgreSQL 16 lane of `restore-private-cluster`.
 * The CI log of the failing attempt names the branch: `[S1] ... CREATE DATABASE outcome uncertain: restored_56 exists (oid
 * 243511651) but is not provably this run's`, so the re-read worked and `mine` was false. Only one term of `mine` depends on
 * what else the cluster is doing: the xid window `pg_snapshot_xmax(...) - age(d.xmin) >= before`. `age` counts back from the
 * NEXT xid and `xmax` stops at the last COMPLETED one, so each xid another session holds open (autovacuum, a client) lowers the
 * answer by one: with the CREATE's xid equal to `before`, a single xid taken after the CREATE and not yet finished made
 * this run's own database look older than the run.
 *
 * Runs against a private throwaway cluster, like `restore-with-rebase.test.ts`; skipped where no PostgreSQL server
 * binaries with pgvector are installed (hosted CI sets REQUIRE_PRIVATE_CLUSTER=1).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomInt } from 'node:crypto';
import { startPrivateCluster, pgBinDir, type PrivateCluster } from './privateCluster.js';
import * as F from './restoreFixture.js';
import { reconcileCreate } from './restore-with-rebase.js';
const WORKING_CONNECTION_LIMIT = 4; // the tool's own constant; exported by the fix commit

const enabled = pgBinDir() !== null;
let B: PrivateCluster;
let n = 0;
const holders: Client[] = [];

beforeAll(async () => {
  if (!enabled) return;
  B = await startPrivateCluster('dst8419');
  await F.provisionTarget(B);
}, 120_000);

afterAll(async () => {
  await Promise.all(holders.map((h) => h.end().catch(() => undefined)));
  B?.destroy();
});

/** The xmax a run reads just before its CREATE, then a CREATE the way S1 issues it, under an oid this test chose. */
async function createLikeS1(): Promise<{ name: string; oid: number; before: string; xmin: number }> {
  const name = `restored_8419_${++n}`;
  const maint = new Client({ connectionString: F.adminUrl(B) });
  await maint.connect();
  try {
    const before = (await maint.query<{ x: string }>('SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x')).rows[0].x;
    const oid = randomInt(16384, 2 ** 31);
    await maint.query(
      `CREATE DATABASE ${name} OWNER ${F.ROLES.owner} TEMPLATE ${F.TEMPLATE}
         ALLOW_CONNECTIONS false CONNECTION LIMIT ${WORKING_CONNECTION_LIMIT} OID ${oid}`,
    );
    const xmin = Number((await maint.query<{ x: string }>('SELECT xmin::text AS x FROM pg_database WHERE datname = $1', [name])).rows[0].x);
    return { name, oid, before, xmin };
  } finally {
    await maint.end();
  }
}

/** `count` other sessions, each holding an xid it took AFTER the CREATE committed and has not finished. */
async function holdOpenXids(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const c = new Client({ connectionString: B.url() });
    await c.connect();
    await c.query('BEGIN');
    await c.query('SELECT pg_current_xact_id()');
    holders.push(c);
  }
}
async function releaseHolders(): Promise<void> {
  await Promise.all(holders.splice(0).map((h) => h.end().catch(() => undefined)));
}

describe.skipIf(!enabled)('#8419 reconcileCreate: the xid window does not depend on what else the cluster is doing', { timeout: 120_000 }, () => {
  it('a quiet cluster: this run\'s own CREATE is mine', async () => {
    const c = await createLikeS1();
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, c.before)).toEqual({ oid: c.oid, mine: true });
  });

  it('other sessions hold open xids taken after the CREATE: this run\'s own CREATE is still mine', async () => {
    const c = await createLikeS1();
    // One more open xid than the distance from `before` to the CREATE's xid is what lowers the old arithmetic below `before`.
    await holdOpenXids(c.xmin - Number(c.before) + 1);
    try {
      expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, c.before)).toEqual({ oid: c.oid, mine: true });
    } finally {
      await releaseHolders();
    }
  });

  it('a database created before `before` is never mine, with or without open xids', async () => {
    const c = await createLikeS1();
    const afterIt = String(Number(c.before) + (c.xmin - Number(c.before)) + 1); // the xmax read after the CREATE committed
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, afterIt)).toEqual({ oid: c.oid, mine: false });
    await holdOpenXids(3);
    try {
      expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, afterIt)).toEqual({ oid: c.oid, mine: false });
    } finally {
      await releaseHolders();
    }
  });

  it('the boundary: a CREATE whose xid equals `before` is mine, one whose xid is below it is not', async () => {
    const c = await createLikeS1();
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, String(c.xmin))).toEqual({ oid: c.oid, mine: true });
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, String(c.xmin + 1))).toEqual({ oid: c.oid, mine: false });
  });

  it('the window is circular in 32 bits, as the server orders xids: a `before` from another epoch of the same xid is still compared by its low 32 bits', async () => {
    const c = await createLikeS1();
    const epoch = 3n * 2n ** 32n;
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, String(epoch + BigInt(c.xmin)))).toEqual({ oid: c.oid, mine: true });
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, String(epoch + BigInt(c.xmin) + 1n))).toEqual({ oid: c.oid, mine: false });
  });
});
