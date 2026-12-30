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
import { reconcileCreate, WORKING_CONNECTION_LIMIT } from './restore-with-rebase.js';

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

const XID_SPAN = 2n ** 32n;
const HALF_SPAN = 2n ** 31n;
/** A `before` lying `ahead` xids below `xmin` in the 32-bit circle, i.e. `xmin` is `ahead` past it. */
const beforeBehind = (xmin: number, ahead: bigint): string => String((BigInt(xmin) - ahead + XID_SPAN) % XID_SPAN);

/**
 * Make this database's catalog row frozen (xmin 2, the special FrozenTransactionId). No ordinary statement writes that
 * xid, so the private cluster's superuser uses the contrib extension pg_surgery.
 */
async function freezeDatabaseRow(name: string): Promise<void> {
  const c = new Client({ connectionString: B.url() });
  await c.connect();
  try {
    await c.query('CREATE EXTENSION IF NOT EXISTS pg_surgery');
    // Two statements: a scan of pg_database still pins the page heap_force_freeze has to lock for cleanup.
    const row = await c.query<{ ctid: string }>('SELECT ctid::text AS ctid FROM pg_database WHERE datname = $1', [name]);
    await c.query(`SELECT heap_force_freeze('pg_database'::regclass, ARRAY[$1::tid])`, [row.rows[0].ctid]);
    const x = await c.query<{ x: string }>('SELECT xmin::text AS x FROM pg_database WHERE datname = $1', [name]);
    expect(x.rows[0].x).toBe('2');
  } finally {
    await c.end();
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
    try {
      await holdOpenXids(c.xmin - Number(BigInt(c.before) % XID_SPAN) + 1);
      expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, c.before)).toEqual({ oid: c.oid, mine: true });
    } finally {
      await releaseHolders();
    }
  });

  it('a database created before `before` is not made mine by open xids', async () => {
    const c = await createLikeS1();
    const afterIt = String(c.xmin + 1); // the xmax read after the CREATE committed
    try {
      await holdOpenXids(3);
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

  it('a `before` just under 2^32, read before the xid counter wrapped, still precedes a small xmin', async () => {
    const c = await createLikeS1();
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, String(XID_SPAN - 5n))).toEqual({ oid: c.oid, mine: true });
  });

  it('the far edge of the window: xmin less than 2^31 past `before` is mine, 2^31 or more past it is not', async () => {
    const c = await createLikeS1();
    const mine = async (ahead: bigint) => reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, beforeBehind(c.xmin, ahead));
    expect(await mine(HALF_SPAN - 1n)).toEqual({ oid: c.oid, mine: true });
    expect(await mine(HALF_SPAN)).toEqual({ oid: c.oid, mine: false });
    expect(await mine(HALF_SPAN + 1000n)).toEqual({ oid: c.oid, mine: false });
  });

  it('a frozen row (xmin 2) is never mine, even where the window alone would accept it', async (ctx) => {
    // pg_surgery is a contrib extension: a server with the binaries and pgvector may not ship it (#8784). Skip there, unless
    // hosted CI's REQUIRE_PRIVATE_CLUSTER=1 asks for the case: then it runs and fails loudly on the missing extension.
    const probe = new Client({ connectionString: B.url() });
    await probe.connect();
    let hasSurgery: boolean;
    try {
      hasSurgery = (await probe.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'pg_surgery'`)).rowCount === 1;
    } finally {
      await probe.end();
    }
    if (!hasSurgery && process.env.REQUIRE_PRIVATE_CLUSTER !== '1') ctx.skip('the contrib extension pg_surgery is not installed');
    const c = await createLikeS1();
    const wrapped = String(XID_SPAN - 5n); // 2 is 7 past this in the circle
    await freezeDatabaseRow(c.name);
    expect(await reconcileCreate(F.adminUrl(B), c.name, c.oid, F.ROLES.owner, wrapped)).toEqual({ oid: c.oid, mine: false });
  });
});
