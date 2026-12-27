/** #1077: the names table's raw SQL has one source, and its backfill covers the workers that were there before it. */
import { Client } from 'pg';
import { readFileSync } from 'fs';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';

const file = (name: string) => readFileSync(new URL(`../../../../prisma/${name}`, import.meta.url), 'utf8');

beforeEach(() => cleanDb(db));

it('the migration ends with the invariants file verbatim, and post-push applies it after the fence it uses', () => {
  expect(file('migrations/20261227010000_worker_names_history_8884/migration.sql').endsWith(file('worker-name-invariants.sql'))).toBe(true);
  const postPush = file('post-push.sql');
  expect(postPush.indexOf('\\ir worker-name-invariants.sql')).toBeGreaterThan(postPush.indexOf('\\ir worker-reference-invariants.sql'));
});

it('the backfill records each worker that has no row, retired ones too, and a second run adds nothing', async () => {
  const org = await db.organization.create({ data: { name: 'Backfill', urn: `names-${generateId().toLowerCase()}.example` } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, personaRole: 'role' } });
  for (const [name, retiredAt] of [['Ada', null], ['Bo', new Date()]] as const) {
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), retiredAt } });
  }
  await db.$executeRaw`DELETE FROM worker_names WHERE app_id = ${app.id}`;
  const backfill = /INSERT INTO worker_names \(id, app_id, worker_id, name, created_at, taken_at\)[\s\S]*?;/.exec(file('worker-name-invariants.sql'))![0];
  await db.$executeRawUnsafe(backfill);
  await db.$executeRawUnsafe(backfill);
  const rows = await db.workerName.findMany({ where: { appId: app.id }, orderBy: { name: 'asc' }, include: { worker: true } });
  expect(rows.map((r) => r.name)).toEqual(['Ada', 'Bo']);
  for (const r of rows) expect(r).toMatchObject({ name: r.worker.name, createdAt: r.worker.createdAt });
});

it('#8827: the backfill skips a Worker with no name, and post-push can run it again', async () => {
  const org = await db.organization.create({ data: { name: 'Nameless', urn: `nameless-${generateId().toLowerCase()}.example` } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, personaRole: 'role' } });
  const id = generateId();
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: agent.id, name: null, slug: id.toLowerCase() } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Cy', slug: 'cy' } });
  await db.$executeRaw`DELETE FROM worker_names WHERE app_id = ${app.id}`;
  const backfill = /INSERT INTO worker_names \(id, app_id, worker_id, name, created_at, taken_at\)[\s\S]*?;/.exec(file('worker-name-invariants.sql'))![0];
  await db.$executeRawUnsafe(backfill);
  expect((await db.workerName.findMany({ where: { appId: app.id } })).map((r) => r.name)).toEqual(['Cy']);
  // The whole file, twice, as post-push runs it on every deploy: no error on the nameless row, and nothing more written.
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  try {
    await pg.query(file('worker-name-invariants.sql'));
    await pg.query(file('worker-name-invariants.sql'));
  } finally {
    await pg.end();
  }
  expect((await db.workerName.findMany({ where: { appId: app.id } })).map((r) => r.name)).toEqual(['Cy']);
});
