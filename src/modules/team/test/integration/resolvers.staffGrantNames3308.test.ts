/**
 * #3308 PR A staged the grant names; #6242 removed WORKERS_STAFF and APP_MEMBERS (the refusals are pinned in
 * appGrantNamesContract6242.test.ts). What stays here: the closed list rejects unknown names, the ticker grant works, and the
 * CHECK's migration history replays (the older migration 20261103160000 widens it, so the replay below is in a rolled-back transaction).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
const M = resolvers.Mutation as any;
/** The two names the older migration 20261103160000 allows and #6242 removed: only its replay can store them. */
const names = [['WORKERS_STAFF', 'workers.staff'], ['APP_MEMBERS', 'app.members']] as const;
let f: Awaited<ReturnType<typeof fixture>>;
async function fixture() {
 const holder = await db.user.create({ data: { handle: 'grant-owner', roles: ['READER'] } });
 const target = await db.user.create({ data: { handle: 'grant-target', roles: ['READER'] } });
 const org = await db.organization.create({ data: { name: 'Grant names', urn: 'grant3308.test' } });
 await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
 await db.orgMember.create({ data: { organizationId: org.id, userId: target.id, role: 'READER' } }); // #6154: an owner of an org App is an org member
 const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'grant3308.test:team' } });
 await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'owner' } });
 const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: 'grant3308.test:role' } });
 await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
 const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'GrantHolder', slug: 'grant-holder', heldByUserId: holder.id } });
 const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holder.id, tool: 'vitest' } });
 return { holder, target, org, app, agent, worker, session };
}
beforeEach(async () => { await cleanDb(db); f = await fixture(); });
const person = (extra: Partial<Context> = {}): Context => ({ db, userId: f.holder.id, roles: ['READER'], workerCredential: null, ...extra });
const grant = (name: string, c = person(), extra = {}) => M.grantApp({}, { appRef: f.app.id, workerRef: f.worker.id, name, ...extra }, c);

describe('#3308 staged grant-name provisioning', () => {
 it('schema-only migration upgrades the old CHECK, replays, preserves grants and creates no grants itself', async () => {
  const existing = await grant('TICKER_SUBSCRIBE_WORKERS');
  // #3341: a REVOKED grant is preserved as it is; a migration that revived it would fail here.
  const revokedSibling = await db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'ticker.subscribe-workers', grantedBy: f.holder.id, revokedAt: new Date('2026-01-01T00:00:00Z'), revokedBy: f.holder.id } });
  const live = await db.appGrant.findUniqueOrThrow({ where: { id: existing.id } });
  const before = [live, revokedSibling].sort((x, y) => x.id.localeCompare(y.id));
  const sql = readFileSync(new URL('../../../../../prisma/migrations/20261103160000_staff_member_grant_names/migration.sql', import.meta.url), 'utf8');
  const sentinel = new Error('rollback sentinel');
  const constraintDef = async () => (await db.$queryRaw<Array<{ def: string }>>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_app_grants_shape'`)[0].def;
  const original = await constraintDef();
  // #3341: the replay runs in one transaction that always ends in the sentinel, so its DDL is rolled back and
  // the shared test database keeps the constraint it started with.
  await expect(db.$transaction(async tx => {
   await tx.$executeRawUnsafe('ALTER TABLE app_grants DROP CONSTRAINT chk_app_grants_shape');
   await tx.$executeRawUnsafe("ALTER TABLE app_grants ADD CONSTRAINT chk_app_grants_shape CHECK(name IN ('ticker.subscribe-workers'))");
   for (let replay = 0; replay < 2; replay++) {
    for (const statement of sql.split(';').filter(part => part.trim())) await tx.$executeRawUnsafe(statement);
    expect((await tx.appGrant.findMany({ where: { appId: f.app.id } })).sort((x, y) => x.id.localeCompare(y.id))).toEqual(before);
   }
   for (const [, name] of names) await tx.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name, grantedBy: f.holder.id } });
   await tx.$executeRawUnsafe('SAVEPOINT invalid_name');
   await expect(tx.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'unknown.grant', grantedBy: f.holder.id } })).rejects.toThrow(/chk_app_grants_shape/);
   await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_name');
   expect(await tx.appGrant.count({ where: { appId: f.app.id } })).toBe(4);
   throw sentinel;
  })).rejects.toBe(sentinel);
  expect(await constraintDef()).toBe(original);
  expect(await db.appGrant.count({ where: { appId: f.app.id } })).toBe(2);
 });
 it('unknown names remain rejected at both the mutation and the database', async () => {
  await expect(grant('UNKNOWN_GRANT')).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  await expect(db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'unknown.grant', grantedBy: f.holder.id } })).rejects.toThrow(/chk_app_grants_shape/);
  expect(await db.appGrant.count({ where: { appId: f.app.id } })).toBe(0);
 });
 it('the existing ticker grant remains supported', async () => {
  expect((await grant('TICKER_SUBSCRIBE_WORKERS')).name).toBe('ticker.subscribe-workers');
 });
});
