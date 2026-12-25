/**
 * #8528 (cor:acl:140:03, Vera V2(c); QACO = A): deleting an App secret ends every grant that names it as SECRET_DELETED, in the
 * delete's own transaction. The stamp is a fact (`grants.secret_deleted_at`), the state is derived, the first end stands (ruling 0259).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { createPendingGrant } from '../../../lib/grants/create.js';
import { deriveGrantState, grantStateSql } from '../../../lib/grants/state.js';
import { getGrantForManager, listGrantsForPerson } from '../../../lib/grants/read.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { readGrantForUpdate, isGrantLive, grantLiveSql } from '../../../lib/grants/live.js';
import { workersReachedByGrant } from '../../../lib/grants/reach.js';
import { endGrant } from '../../../lib/grants/manage.js';
import { deleteLockedAppSecret } from '../../../lib/secrets/autoDelete.js';
import { lockSecretRow } from '../../../lib/secrets/appSecrets.js';
import { READ_CLIENT_GRANT_ACTIONS } from '../../../lib/secrets/endReadClients.js';
import { createGrantSigningRequestInTransaction } from '../../../lib/signing/grantRequests.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string, appId: string, workerId: string;
const ctxOf = (): Context => ({ db, userId: ownerId, roles: [] } as unknown as Context);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { extensions?: { code?: string }; code?: string }) => e.extensions?.code ?? e.code ?? String(e));
const typeDefsText = () => (Array.isArray(typeDefs) ? typeDefs.map(String).join('\n') : String(typeDefs));
const PREFIX = 'https://api.example.test/v1/';

async function secret(kind: 'generic' | 'webfetch-auth' = 'generic', name = `s-${generateId()}`): Promise<string> {
  const base = { ownerType: 'app', ownerRef: appId, name };
  const args = kind === 'generic' ? { ...base, kind, value: 'v' } : { ...base, kind, metadata: { urlPrefix: PREFIX }, value: { type: 'bearer', token: 't' } };
  return (await resolvers.Mutation.createSecret({}, args, ctxOf())).id;
}
/** A pending grant through the real door, for `secret.reveal` (worker holder) or `secret.use` (the App itself). */
async function pending(secretId: string, action: 'secret.reveal' | 'secret.use' = 'secret.reveal'): Promise<string> {
  const input = action === 'secret.reveal'
    ? { secretRef: secretId, holderKind: 'WORKER', holderRef: workerId, autoDelete: false, maxReads: 2, reason: 'r' }
    : { secretRef: secretId, mode: 'USE', holderKind: 'APP', holderRef: appId, bindingPrefix: PREFIX, bindingHeader: 'Authorization', reason: 'r' };
  return (await resolvers.Mutation.issueSecretReadClient({}, { input }, ctxOf()) as { grantId: string }).grantId;
}
async function activate(id: string) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(`UPDATE grants SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute', verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2 WHERE id = $1`, id, ownerId);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
}
const stateOf = async (id: string) => (await db.$queryRaw<Array<{ s: string }>>(Prisma.sql`SELECT ${grantStateSql('g')} AS s FROM grants g WHERE g.id = ${id}`))[0]!.s;
const del = (id: string) => resolvers.Mutation.deleteSecret({}, { ref: id }, ctxOf());

beforeEach(async () => {
  process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db); await upsertPlatformActions(db);
  ownerId = (await db.user.create({ data: { email: `${generateId()}@d.test` } })).id;
  appId = (await db.app.create({ data: { name: 'D', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:d8528` } })).id;
  const agent = await db.agent.create({ data: { ownerUserId: ownerId, name: 'a', urn: `${generateId().toLowerCase()}:ag` } as never });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'w', slug: 'w' } })).id;
});

describe('#8528 deleting an App secret ends its grants', () => {
  it('a pending and an active grant, for secret.reveal and secret.use, end SECRET_DELETED with the read client; another secret is untouched', async () => {
    const s = await secret(); const u = await secret('webfetch-auth'); const other = await secret();
    const pReveal = await pending(s); const aReveal = await pending(s); await activate(aReveal);
    const pUse = await pending(u, 'secret.use'); const aUse = await pending(u, 'secret.use'); await activate(aUse);
    const keep = await pending(other);
    await del(s); await del(u);
    for (const id of [pReveal, aReveal, pUse, aUse]) {
      expect(await stateOf(id), id).toBe('SECRET_DELETED');
      const row = await db.grant.findUniqueOrThrow({ where: { id } });
      expect(row.secretDeletedAt).not.toBeNull();
      expect(row.revokedAt).toBeNull(); expect(row.holderDepartedAt).toBeNull();
      expect(deriveGrantState({ ...row, appDeletedAt: null, withdrawnAt: null, actionMaxUses: null, actionLifetimeSeconds: null }, new Date())).toBe('SECRET_DELETED');
    }
    expect(await stateOf(keep)).toBe('PENDING');
    expect((await db.grant.findUniqueOrThrow({ where: { id: keep } })).secretDeletedAt).toBeNull();
    // The read clients ended in the same transaction (the trigger), so no live client outlives its grant.
    expect(await db.secretReadClient.count({ where: { grantId: { in: [pReveal, aReveal, pUse, aUse] }, endedAt: null } })).toBe(0);
  });

  it('a stamped grant frees its pending-cap slot (it no longer reads PENDING)', async () => {
    const s = await secret(); await pending(s); await pending(s);
    const count = () => db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n FROM grants g WHERE ${grantStateSql('g')} = 'PENDING'`).then((r) => Number(r[0]!.n));
    expect(await count()).toBe(2);
    await del(s);
    expect(await count()).toBe(0);
  });

  it('the first end stands: a revoked, a departed and a spent grant keep their own end', async () => {
    const s = await secret();
    const revoked = await pending(s); const departed = await pending(s); const spent = await pending(s); await activate(spent);
    await db.$transaction((tx) => endGrant(tx, revoked, { userId: ownerId, workerId: null, sessionId: null }, { kind: 'revoke', authorize: () => undefined }));
    // Setup rows the guard would not let a test write: the departure and the spent count are stamped with the guard off.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED' WHERE id = $1`, departed);
      await tx.$executeRawUnsafe(`UPDATE grants SET max_uses = 1, use_count = 1 WHERE id = $1`, spent);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    await del(s);
    expect(await stateOf(revoked)).toBe('REVOKED');
    expect(await stateOf(departed)).toBe('HOLDER_GONE');
    expect(await stateOf(spent)).toBe('SPENT');
    for (const id of [revoked, departed, spent]) expect((await db.grant.findUniqueOrThrow({ where: { id } })).secretDeletedAt, id).toBeNull();
  });

  it('a later revoke of a stamped grant changes nothing', async () => {
    const s = await secret(); const g = await pending(s); await del(s);
    const out = await db.$transaction((tx) => endGrant(tx, g, { userId: ownerId, workerId: null, sessionId: null }, { kind: 'revoke', authorize: () => undefined }));
    expect(out.changed).toBe(false);
    expect(await stateOf(g)).toBe('SECRET_DELETED');
    expect((await db.grant.findUniqueOrThrow({ where: { id: g } })).revokedAt).toBeNull();
  });

  it('the guard refuses a direct stamp while the secret exists', async () => {
    const s = await secret(); const g = await pending(s);
    await expect(db.$executeRawUnsafe(`UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1`, g)).rejects.toThrow();
    expect((await db.grant.findUniqueOrThrow({ where: { id: g } })).secretDeletedAt).toBeNull();
  });

  it('the guard still raises 23514 on a direct stamp, clear or move; a stamp needs a secret, a secret action, a past-or-now time', async () => {
    const s = await secret(); const g = await pending(s); await del(s);
    for (const sql of [
      `UPDATE grants SET secret_deleted_at = NULL WHERE id = $1`,
      `UPDATE grants SET secret_deleted_at = secret_deleted_at - interval '1 minute' WHERE id = $1`,
      `UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = NULL WHERE id = $1`,
    ]) await expect(db.$executeRawUnsafe(sql, g), sql).rejects.toThrow(/append-only|23514/);
    // A stamp aimed at a fresh, unstamped grant of a gone secret: a future time, no `secret` value, a non-secret action all refuse.
    const s2 = await secret(); const g2 = await pending(s2); await db.$executeRawUnsafe('DELETE FROM secrets WHERE id = $1', s2);
    await expect(db.$executeRawUnsafe(`UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 hour' WHERE id = $1`, g2)).rejects.toThrow();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET action_values = action_values - 'secret' WHERE id = $1`, g2);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    await expect(db.$executeRawUnsafe(`UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1`, g2)).rejects.toThrow();
  });

  it('rollout skip: an old-image set-based revoke over one stamped row finishes, the stamped row keeps its first end, the others end', async () => {
    const gone = await secret(); const other = await secret();
    const stamped = await pending(gone); const plain = await pending(other);
    await del(gone);
    // The previous image's door: no secret_deleted_at filter, one statement over every pending grant of the worker.
    const n = await db.$executeRawUnsafe(
      `UPDATE grants SET revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = $2, updated_at = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE worker_id = $1 AND revoked_at IS NULL AND holder_departed_at IS NULL`, workerId, ownerId);
    expect(n).toBe(1);
    expect(await stateOf(stamped)).toBe('SECRET_DELETED');
    const row = await db.grant.findUniqueOrThrow({ where: { id: stamped } });
    expect(row.revokedAt).toBeNull(); expect(row.secretDeletedAt).not.toBeNull();
    expect(await stateOf(plain)).toBe('REVOKED');
  });

  it('rollout skip: an old-image departure stamp on a stamped row is skipped and the statement completes', async () => {
    const s = await secret(); const g = await pending(s); await del(s);
    const n = await db.$executeRawUnsafe(`UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED' WHERE id = $1`, g);
    expect(n).toBe(0);
    expect(await stateOf(g)).toBe('SECRET_DELETED');
  });

  it('the rollout skip is narrow: an updated_at-only update of a stamped row applies; a revoke AND a departure together, or a revoke that touches the stamp, still raise 23514', async () => {
    const s = await secret(); const g = await pending(s); await del(s);
    // Not a revoke or a departure at all: the skip must not swallow it (a swallowed no-op would return 0 rows).
    expect(await db.$executeRawUnsafe(`UPDATE grants SET updated_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1`, g)).toBe(1);
    // A revoke and a departure in one statement is neither of the two shapes the skip names.
    await expect(db.$executeRawUnsafe(`UPDATE grants SET revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = $2,
      holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED' WHERE id = $1`, g, ownerId)).rejects.toThrow(/append-only|23514/);
    // A revoke that also moves the stamp is not the skip's shape either.
    await expect(db.$executeRawUnsafe(`UPDATE grants SET revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = $2, secret_deleted_at = NULL WHERE id = $1`, g, ownerId)).rejects.toThrow(/append-only|23514/);
    await expect(db.$executeRawUnsafe(`UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED', secret_deleted_at = secret_deleted_at - interval '1 minute' WHERE id = $1`, g)).rejects.toThrow(/append-only|23514/);
    expect(await stateOf(g)).toBe('SECRET_DELETED');
  });

  it('the stamp rule itself refuses: a non-secret action, an already revoked or departed row, a stamp that moves another end', async () => {
    const goneSecret = async () => { const x = await secret(); const id = await pending(x); await db.$executeRawUnsafe('DELETE FROM secrets WHERE id = $1', x); return id; };
    const stamp = (id: string, extra = '') => db.$executeRawUnsafe(`UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC')${extra} WHERE id = $1`, id);
    // G2: only secret.reveal and secret.use. The row's action is switched with the guard off, to another registered action.
    const [other] = await db.$queryRaw<Array<{ name: string }>>(Prisma.sql`SELECT name FROM actions WHERE name NOT LIKE 'secret.%' ORDER BY name LIMIT 1`);
    const g2 = await goneSecret();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET action = $2 WHERE id = $1`, g2, other!.name);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    await expect(stamp(g2)).rejects.toThrow(/append-only|23514/);
    // G3: a row already revoked (the first end stands) or departed takes no stamp.
    const g3 = await goneSecret();
    await db.$transaction((tx) => endGrant(tx, g3, { userId: ownerId, workerId: null, sessionId: null }, { kind: 'revoke', authorize: () => undefined }));
    await expect(stamp(g3)).rejects.toThrow(/append-only|23514/);
    const g3b = await goneSecret();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), holder_departure_reason = 'WORKER_RETIRED' WHERE id = $1`, g3b);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    await expect(stamp(g3b)).rejects.toThrow(/append-only|23514/);
    // G5: a stamp in the same statement as a (well-formed, paired) revoke: the revoke shape passes, the stamp rule must refuse it.
    const g5 = await goneSecret();
    await expect(stamp(g5, `, revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = '${ownerId}'`)).rejects.toThrow(/append-only|23514/);
    // The same stamp alone on a clean row is admitted (the control: these refusals are the rule's, not the row's).
    const ok = await goneSecret();
    expect(await stamp(ok)).toBe(1);
  });

  it('a stamped grant allows nothing and reaches nothing (isGrantLive, grantLiveSql, workersReachedByGrant)', async () => {
    const s = await secret(); const g = await pending(s); await activate(g);
    const live = async () => db.$transaction(async (tx) => (await readGrantForUpdate(tx, g))!.live);
    expect(await live()).toBe(true);
    expect(await workersReachedByGrant(db, g)).toEqual([workerId]);
    await del(s);
    expect(await live()).toBe(false);
    const row = await db.grant.findUniqueOrThrow({ where: { id: g } });
    expect(isGrantLive({ activatedAt: row.activatedAt, revokedAt: null, holderDepartedAt: null, secretDeletedAt: row.secretDeletedAt, appDeletedAt: null, startsAt: null,
      expiresAt: null, maxUses: null, useCount: 0, actionMaxUses: null, actionLifetimeSeconds: null }, new Date())).toBe(false);
    expect((await db.$queryRaw<Array<{ ok: boolean }>>(Prisma.sql`SELECT ${grantLiveSql('g')} AS ok FROM grants g WHERE g.id = ${g}`))[0]!.ok).toBe(false);
    expect(await workersReachedByGrant(db, g)).toEqual([]);
  });

  it('an open signing request goes stale when the secret is deleted', async () => {
    const s = await secret(); const g = await pending(s);
    const req = await db.$transaction((tx) => createGrantSigningRequestInTransaction(tx, g, { appId, requester: { userId: ownerId, appId: null, workerId: null, sessionId: null } }));
    await del(s);
    const [{ state }] = await db.$queryRaw<Array<{ state: string }>>(Prisma.sql`SELECT state FROM grant_signing_requests WHERE id = ${req.id}`);
    expect(state).toBe('stale');
  });

  it('a grant already expired but never revoked keeps EXPIRED as its first end', async () => {
    const s = await secret(); const g = await pending(s); await activate(g);
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET starts_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '3 hours', expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour' WHERE id = $1`, g);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    await del(s);
    expect(await stateOf(g)).toBe('EXPIRED');
    expect((await db.grant.findUniqueOrThrow({ where: { id: g } })).secretDeletedAt).toBeNull();
  });

  it('a grant for a secret that is gone is refused at the door, for secret.reveal too', async () => {
    const s = await secret(); await del(s);
    const ask = () => db.$transaction((tx) => createPendingGrant(tx, { appId, requester: { userId: ownerId, workerId: null, sessionId: null },
      holder: { kind: 'worker', id: workerId }, action: 'secret.reveal', values: { secret: s, 'auto-delete': 'keep' }, maxUses: 1, reason: 'r', canReadMemory: async () => false }));
    expect(await code(ask())).toBe('GRANT_VALUES_INVALID');
  });

  it('a signing request for a stamped grant is refused', async () => {
    const s = await secret(); const g = await pending(s); await del(s);
    expect(await code(db.$transaction((tx) => createGrantSigningRequestInTransaction(tx, g, { appId, requester: { userId: ownerId, appId: null, workerId: null, sessionId: null } })))).toBe('GRANT_NOT_PENDING');
  });

  it('a secret.reveal ask racing the delete is refused or stamped, never left PENDING on a deleted secret', async () => {
    const s = await secret();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void; const holding = new Promise<void>((r) => { locked = r; });
    // The delete's transaction takes the secret row lock and waits before it commits (the door, run by hand so the ask can arrive in between).
    const deleting = db.$transaction(async (tx) => {
      await lockSecretRow(tx, s);
      locked(); await gate;
      await deleteLockedAppSecret(tx, { id: s, ownerId: appId, name: 'n' });
    }, { timeout: 30_000 });
    await holding;
    const ask = db.$transaction((tx) => createPendingGrant(tx, { appId, requester: { userId: ownerId, workerId: null, sessionId: null },
      holder: { kind: 'worker', id: workerId }, action: 'secret.reveal', values: { secret: s, 'auto-delete': 'keep' }, maxUses: 1, reason: 'r', canReadMemory: async () => false }));
    const outcome = code(ask);
    await new Promise((r) => setTimeout(r, 300)); // the ask is now parked on the secret row lock
    release(); await deleting;
    // Parked on the secret row lock, then the secret is gone: refused. Without the lock the ask would pass its ownership read and write a grant.
    expect(await outcome).toBe('GRANT_VALUES_INVALID');
    expect(await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n FROM grants g WHERE g.action_values->>'secret' = ${s} AND ${grantStateSql('g')} = 'PENDING'`).then((r) => Number(r[0]!.n))).toBe(0);
  });

  it('the guard admits a PAST stamp, on a row whose expiry has since passed (the backfill #8536 stamps at the deletion\'s own time)', async () => {
    const s = await secret(); const g = await pending(s); await activate(g);
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRawUnsafe(`UPDATE grants SET starts_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '3 hours', expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour' WHERE id = $1`, g);
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    // The secret goes without this door (a row deleted by hand, as the backfill finds one): the grant is unstamped and past its expiry.
    await db.$executeRawUnsafe('DELETE FROM secrets WHERE id = $1', s);
    await db.$executeRawUnsafe(`UPDATE grants SET secret_deleted_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '2 hours' WHERE id = $1`, g);
    expect((await db.grant.findUniqueOrThrow({ where: { id: g } })).secretDeletedAt).not.toBeNull();
    // The stamp (-2h) is before the expiry (-1h), so the first end is the deletion.
    expect(await stateOf(g)).toBe('SECRET_DELETED');
  });

  it('GraphQL Grant.secretDeletedAt reads the stamp, and null when unstamped', async () => {
    const s = await secret(); const kept = await pending(s); const other = await secret(); const live = await pending(other);
    await del(s);
    // The manager's read and the person's read both carry it (the field has no audience gate: it is a stamp on a grant the reader can read).
    const read = async (id: string) => (await getGrantForManager(db, appId, id, true, false))!.secretDeletedAt;
    const asPerson = async () => (await listGrantsForPerson(db, ownerId, { take: 50 })).items.map((g) => [g.id, g.secretDeletedAt] as const);
    expect(await read(kept)).toBeInstanceOf(Date);
    expect(await read(live)).toBeNull();
    for (const [id, at] of await asPerson()) if (id === kept) expect(at).toBeInstanceOf(Date);
    expect(typeDefsText()).toMatch(/secretDeletedAt: DateTime/);
  });

  it('the restore step names secret.use as a read-client action (cor:sec:010:03)', () => {
    expect([...READ_CLIENT_GRANT_ACTIONS].sort()).toEqual(['secret.reveal', 'secret.use']);
  });
});

/**
 * Every place that ends a grant, or decides whether one is still live, reads `holder_departed_at` and must read `secret_deleted_at`
 * beside it. Display-only readers are listed with the reason; a new reader of the departure stamp fails here until it does one or the other.
 */
describe('#8528 every reader of holder_departed_at also reads secret_deleted_at', () => {
  const DISPLAY_ONLY: Record<string, string> = {
    'modules/platform/api/graphql/schema/resolvers.grant.ts': 'projects the departure stamp to a manager; the state comes from grantStateSql',
    'modules/platform/lib/grants/read.ts': 'projects the stamp and the SQL-derived state (grantStateSql / grantLiveSql carry secret_deleted_at)',
    'modules/platform/lib/secrets/readClientList.ts': 'lists clients; liveness is grantLiveSql, and a deleted secret ended the client itself',
    'modules/platform/lib/secrets/readClientReveal.ts': 'a read on a deleted secret refuses SECRET_DELETED on the ended client before it judges the grant',
    'composition/api/graphql/schema/typeDefs.ts': 'the schema text',
  };
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'generated' || n === 'test' ? [] : walk(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
  const root = new URL('../../../../../', import.meta.url).pathname;
  it('holds', () => {
    const missing: string[] = [];
    for (const f of walk(root)) {
      const rel = f.slice(root.length);
      const text = readFileSync(f, 'utf8');
      if (!/holder_departed_at|holderDepartedAt/.test(text) || /secret_deleted_at|secretDeletedAt/.test(text)) continue;
      if (!(rel in DISPLAY_ONLY)) missing.push(rel);
    }
    expect(missing).toEqual([]);
  });
});
