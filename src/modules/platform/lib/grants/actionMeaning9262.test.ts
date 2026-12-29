/**
 * amalit-server#9262 (QAAI = A, hrn:node:hadronmemory.com:specs:cor:acl:140:02): an action's meaning never changes under its name, and a
 * change of meaning is a new action with a new name. The code list (`PLATFORM_ACTIONS`) is the source of truth; the `actions` table is
 * a copy the deploy writes and may lag. Pins, red on main:
 *  1. the deploy-time upsert REFUSES a changed meaning under an existing name, one case per stored field, names the action and the
 *     field, and writes nothing (the changed row keeps its tuple, and a new name in the same list is not inserted);
 *  2. a new name inserts and an unchanged list is a no-op;
 *  3. a rolling deploy (the table holds another definition than the code for the same name): grant creation, the issuer gate and the
 *     ceremony's summary give one answer, a refusal; with the table in step they all read the code list's definition;
 *  4. a refused deploy leaves an already-signed grant CURRENT and its action row byte-identical;
 *  5. the read-only drift check names each drifted action and field and writes nothing; on a fresh seeded database it finds none.
 * The code-only fields (reach, reachesRuns, listParameters) are pinned by actionMeaningSnapshot9262.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey } from '../../../auth/test/softPasskey.js';
import { DB_NOW, dropTestActions, insertGrant, seedWorld, type World } from '../../test/grantFixtures3668.js';
import { createPendingGrant } from './create.js';
import { requireActionIssuer } from './issuers.js';
import { grantTermsFromRow, grantTermsHash } from './terms.js';
import { personContext, summaryFor, type GrantRow } from '../signing/grantCeremony.js';
import { grantSignaturePayloadBytes, GRANT_SIGNATURE_PAYLOAD_V1 } from '../signing/grantPayload.js';
import { loadGrantSignatureStatuses } from '../signing/grantStatus.js';
import { newSigningRequestId } from '../../../core/lib/signing/requests.js';
import { PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from './actions.js';

const exec = (sql: string, ...params: unknown[]) => db.$executeRawUnsafe(sql, ...params);

const act = (name: string, over: Partial<ActionDefinition> = {}): ActionDefinition => ({
  name, source: 'PLATFORM', parameters: [{ name: 'entryNode', type: 'node-ref', refusesWildcard: true }], tool: null,
  enforcement: 'SERVER', issuerRule: 'APP_SCHEDULE_ADMIN', summaryTemplate: 'Create a thing in {app} at {entryNode}', ...over,
});

interface StoredRow {
  name: string; xmin: string; source: string; parameters: unknown; tool: string | null; enforcement: string; issuer_rule: string;
  summary_template: string; max_uses: number | null; lifetime_seconds: number | null; updated_at: Date;
}
const stored = (pattern: string) => db.$queryRawUnsafe<StoredRow[]>(
  `SELECT name, xmin::text AS xmin, source, parameters, tool, enforcement, issuer_rule, summary_template, max_uses, lifetime_seconds, updated_at
     FROM actions WHERE name LIKE $1 ORDER BY name`, pattern);

/** Puts a platform action's stored row back to the code list's definition (a test that made it lag restores it). */
async function restore(name: string): Promise<void> {
  const a = PLATFORM_ACTIONS.find((x) => x.name === name)!;
  await exec(`UPDATE actions SET parameters = $2::jsonb, tool = $3, enforcement = $4, issuer_rule = $5, summary_template = $6, max_uses = $7::int,
      lifetime_seconds = $8::int WHERE name = $1`,
  a.name, JSON.stringify(a.parameters), a.tool, a.enforcement, a.issuerRule, a.summaryTemplate, a.maxUses ?? null, a.lifetimeSeconds ?? null);
}

beforeEach(async () => { await cleanDb(db); await dropTestActions(); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('#9262 the deploy refuses a changed meaning under an existing name', () => {
  // Every column the upsert writes, by its code name. `source` is not here: the list only ever carries PLATFORM (validate refuses
  // anything else), so no definition can change it.
  const CASES: Array<[field: string, over: Partial<ActionDefinition>]> = [
    ['parameters', { parameters: [{ name: 'entryNode', type: 'node-ref', refusesWildcard: false }] }],
    ['issuerRule', { issuerRule: 'APP_WEBHOOK_ADMIN' }],
    ['enforcement', { enforcement: 'CREDENTIAL' }],
    ['summaryTemplate', { summaryTemplate: 'Create another thing in {app} at {entryNode}' }],
    ['tool', { tool: 'hadrontool-x' }],
    ['maxUses', { maxUses: 3 }],
    ['lifetimeSeconds', { lifetimeSeconds: 60 }],
  ];

  for (const [field, over] of CASES) {
    it(`${field}: refused with the action and the field named, and nothing is written`, async () => {
      await upsertPlatformActions(db, [act('test.s1a.m9262')]);
      const before = await stored('test.s1a.%');
      const run = upsertPlatformActions(db, [act('test.s1a.m9262', over), act('test.s1a.m9262new')]);
      await expect(run).rejects.toMatchObject({ name: 'ActionMeaningChangedError', changes: [{ action: 'test.s1a.m9262', field }] });
      await expect(run).rejects.toThrow(new RegExp(`test\\.s1a\\.m9262\\b.*\\b${field}\\b.*new action with a new name`));
      expect(await stored('test.s1a.%')).toEqual(before); // the changed row keeps its tuple, and the new name was not inserted
    });
  }

  it('every changed field of every action is named, in list order, and the refusal still writes nothing', async () => {
    await upsertPlatformActions(db, [act('test.s1a.m9262a'), act('test.s1a.m9262b')]);
    const before = await stored('test.s1a.%');
    await expect(upsertPlatformActions(db, [
      act('test.s1a.m9262a', { enforcement: 'CREDENTIAL', maxUses: 2 }), act('test.s1a.m9262b', { summaryTemplate: 'Other {app} {entryNode}' }),
    ])).rejects.toMatchObject({ changes: [
      { action: 'test.s1a.m9262a', field: 'enforcement' }, { action: 'test.s1a.m9262a', field: 'maxUses' },
      { action: 'test.s1a.m9262b', field: 'summaryTemplate' },
    ] });
    expect(await stored('test.s1a.%')).toEqual(before);
  });

  it('parameters compare as stored JSON: the same parameters in another key order are no change', async () => {
    await exec(`INSERT INTO actions (name, source, parameters, enforcement, issuer_rule, summary_template, created_at, updated_at)
      VALUES ('test.s1a.m9262k', 'PLATFORM', '[{"type":"node-ref","refusesWildcard":true,"name":"entryNode"}]'::jsonb, 'SERVER', 'APP_SCHEDULE_ADMIN',
              'Create a thing in {app} at {entryNode}', ${DB_NOW}, ${DB_NOW})`);
    const before = await stored('test.s1a.%');
    expect(await upsertPlatformActions(db, [act('test.s1a.m9262k')])).toEqual({ inserted: 0, unchanged: 1 });
    expect(await stored('test.s1a.%')).toEqual(before);
  });
});

describe('#9262 a new name inserts; an unchanged list is a no-op', () => {
  it('inserts a new name beside an unchanged one, and a repeat writes nothing', async () => {
    await upsertPlatformActions(db, [act('test.s1a.m9262')]);
    expect(await upsertPlatformActions(db, [act('test.s1a.m9262'), act('test.s1a.m9262new', { summaryTemplate: 'New {app} {entryNode}' })]))
      .toEqual({ inserted: 1, unchanged: 1 });
    const after = await stored('test.s1a.%');
    expect(after.map((r) => r.name)).toEqual(['test.s1a.m9262', 'test.s1a.m9262new']);
    expect(await upsertPlatformActions(db, [act('test.s1a.m9262'), act('test.s1a.m9262new', { summaryTemplate: 'New {app} {entryNode}' })]))
      .toEqual({ inserted: 0, unchanged: 2 });
    expect(await stored('test.s1a.%')).toEqual(after);
  });

  it('the shipped list against its own seed is a no-op', async () => {
    await upsertPlatformActions(db);
    const before = await stored('%');
    expect(await upsertPlatformActions(db)).toEqual({ inserted: 0, unchanged: PLATFORM_ACTIONS.length });
    expect(await stored('%')).toEqual(before);
  });
});

describe('#9262 a rolling deploy: the table holds another definition than the code for the same name', () => {
  const ACTION = 'workers.staff';
  let w: World;
  beforeEach(async () => {
    await upsertPlatformActions(db);
    w = await seedWorld();
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.userId, role: 'OWNER' } });
  });
  afterEach(async () => { await restore(ACTION); });

  const create = () => db.$transaction((tx) => createPendingGrant(tx, {
    canReadMemory: async () => true, appId: w.appId, requester: { userId: w.userId, workerId: w.workerId, sessionId: w.sessionId },
    holder: { kind: 'worker', id: w.workerId }, action: ACTION, values: {}, reason: 'staff the team',
  }));
  const issue = async () => {
    const ctx = await db.$transaction((tx) => personContext(tx, w.userId));
    return requireActionIssuer({ ...ctx!, db } as never, ACTION, w.appId).then(() => 'issuer', (e: { message?: string }) => `refused: ${e.message}`);
  };
  const summary = async () => {
    const g = { id: generateId(), app_id: w.appId, action: ACTION, action_values: {} } as unknown as GrantRow;
    const ctx = await db.$transaction((tx) => personContext(tx, w.userId));
    return db.$transaction((tx) => summaryFor(ctx!, tx, g, 'hrn:app:g.test:app'));
  };

  it('in step (control): creation, the issuer gate and the ceremony all read the code list\'s definition', async () => {
    await expect(create()).resolves.toEqual(expect.any(String));
    expect(await issue()).toBe('issuer');
    expect(await summary()).toBe('Staff workers in hrn:app:g.test:app');
  });

  it('lagging: all three refuse (creation GRANT_ACTION_UNKNOWN and no row, the issuer gate "Unknown action.", no sentence to sign)', async () => {
    await exec(`UPDATE actions SET summary_template = 'Staff workers in {app}, any number' WHERE name = $1`, ACTION);
    await expect(create()).rejects.toMatchObject({ code: 'GRANT_ACTION_UNKNOWN' });
    expect(await db.grant.count({ where: { appId: w.appId, action: ACTION } })).toBe(0);
    expect(await issue()).toBe('refused: Unknown action.');
    expect(await summary()).toBeNull();
  });

  it('lagging on a stored limit (max_uses): all three refuse the same way', async () => {
    await exec(`UPDATE actions SET max_uses = 5 WHERE name = $1`, ACTION);
    await expect(create()).rejects.toMatchObject({ code: 'GRANT_ACTION_UNKNOWN' });
    expect(await issue()).toBe('refused: Unknown action.');
    expect(await summary()).toBeNull();
  });

  it('a name the table holds but the code list does not is refused by all three (the old pod in a rolling deploy)', async () => {
    const ghost = 'test.s1a.m9262ghost';
    await upsertPlatformActions(db, [{ ...PLATFORM_ACTIONS.find((a) => a.name === ACTION)!, name: ghost }]);
    const make = () => db.$transaction((tx) => createPendingGrant(tx, {
      canReadMemory: async () => true, appId: w.appId, requester: { userId: w.userId, workerId: w.workerId, sessionId: w.sessionId },
      holder: { kind: 'worker', id: w.workerId }, action: ghost, values: {}, reason: 'staff the team',
    }));
    await expect(make()).rejects.toMatchObject({ code: 'GRANT_ACTION_UNKNOWN' });
    const ctx = await db.$transaction((tx) => personContext(tx, w.userId));
    await expect(requireActionIssuer({ ...ctx!, db } as never, ghost, w.appId)).rejects.toThrow('Unknown action.');
    const g = { id: generateId(), app_id: w.appId, action: ghost, action_values: {} } as unknown as GrantRow;
    expect(await db.$transaction((tx) => summaryFor(ctx!, tx, g, 'hrn:app:g.test:app'))).toBeNull();
  });
});

describe('#9262 an already-signed grant keeps verifying', () => {
  it('a grant signed before a refused deploy reads CURRENT after it, and its action row is byte-identical', async () => {
    await upsertPlatformActions(db);
    const w = await seedWorld();
    const g = await insertGrant(w, { user_id: null, worker_id: w.workerId, action: 'app.members', action_values: {} });
    const row = await db.grant.findUniqueOrThrow({ where: { id: g } });
    const termsHash = grantTermsHash(grantTermsFromRow({
      appId: row.appId, userId: row.userId, agentId: row.agentId, workerId: row.workerId, granteeAppId: row.granteeAppId,
      action: row.action, values: row.values, startsAt: row.startsAt, expiresAt: row.expiresAt, maxUses: row.maxUses, reason: row.reason,
    }));
    const r = newSigningRequestId();
    await exec(`INSERT INTO grant_signing_requests (id, grant_id, version, terms_hash, payload_version, requester_user_id, created_at, expires_at)
      VALUES ($1, $2, 1, $3, $4, $5, ${DB_NOW}, ${DB_NOW} + interval '1 hour')`, r, g, termsHash, GRANT_SIGNATURE_PAYLOAD_V1, w.userId);
    const key = softPasskey();
    const passkeyId = await insertSoftPasskey(db, w.user2Id, key, { rpId: 'example.test', label: 'Signer key' });
    const a = key.assert({
      payload: grantSignaturePayloadBytes(GRANT_SIGNATURE_PAYLOAD_V1, { grantId: g, recordVersion: 1, termsHash, requestId: r }),
      origin: 'https://sign.example.test', rpId: 'example.test',
    });
    await exec(`INSERT INTO grant_signatures (id, grant_id, signing_request_id, signer_id, passkey_credential_id, version, terms_hash,
        holder_kind, holder_id, payload_version, rp_id, authenticator_data, client_data_json, signature)
      VALUES ($1, $2, $3, $4, $5, 1, $6, 'worker', $7, $8, $9, $10, $11, $12)`,
    `gs-${g}`, g, r, w.user2Id, passkeyId, termsHash, w.workerId, GRANT_SIGNATURE_PAYLOAD_V1, 'example.test', a.authenticatorData, a.clientDataJson, a.signature);
    await exec(`UPDATE grant_signing_requests SET state = 'completed' WHERE id = $1`, r);
    const read = async () => (await loadGrantSignatureStatuses(db, [g])).get(g)!;
    expect(await read()).toMatchObject({ state: 'CURRENT', integrityProblems: 0 });

    const before = await stored('app.members');
    // The next image changes app.members' sentence under its name: the deploy refuses, and the signed grant is untouched.
    const changed = PLATFORM_ACTIONS.map((x) => (x.name === 'app.members' ? { ...x, summaryTemplate: 'Manage every member in {app}' } : x));
    await expect(upsertPlatformActions(db, changed)).rejects.toMatchObject({ changes: [{ action: 'app.members', field: 'summaryTemplate' }] });
    expect(await stored('app.members')).toEqual(before);
    expect(await read()).toMatchObject({ state: 'CURRENT', integrityProblems: 0 });
    // And the image that keeps the meaning deploys as a no-op over it.
    expect(await upsertPlatformActions(db)).toEqual({ inserted: 0, unchanged: PLATFORM_ACTIONS.length });
    expect(await read()).toMatchObject({ state: 'CURRENT', integrityProblems: 0 });
  });
});

describe('#9262 the read-only drift check', () => {
  const run = async (env: NodeJS.ProcessEnv) => {
    const { main } = await import('../../../../../scripts/db/check-action-drift.js');
    const lines: string[] = [];
    const code = await main(env, (l: string) => lines.push(l));
    return { code, lines };
  };
  afterEach(async () => { await restore('prod.read'); await restore('memory.write'); });

  it('a fresh seeded database: every action checked, none missing, none drifted (exit 0); the output names no URL', async () => {
    await upsertPlatformActions(db);
    const before = await stored('%');
    const { code, lines } = await run({ DATABASE_URL: process.env.DATABASE_URL });
    expect(code).toBe(0);
    expect(lines).toEqual([`db.actions_drift checked=${PLATFORM_ACTIONS.length} missing=0 drifted=0`]);
    expect(lines.join('\n')).not.toContain(process.env.DATABASE_URL!);
    expect(await stored('%')).toEqual(before);
  });

  it('names each drifted action and its fields and each missing one, exits 3, and writes nothing', async () => {
    await upsertPlatformActions(db);
    await exec(`UPDATE actions SET enforcement = 'SERVER', summary_template = 'Read {target}, {query-shape}' WHERE name = 'prod.read'`);
    await exec(`UPDATE actions SET lifetime_seconds = 60 WHERE name = 'memory.write'`);
    await exec(`DELETE FROM actions WHERE name = 'act.described'`);
    const before = await stored('%');
    const { code, lines } = await run({ DATABASE_URL: process.env.DATABASE_URL });
    expect(code).toBe(3);
    expect(lines).toEqual([
      'db.actions_drift.changed action=memory.write fields=lifetimeSeconds',
      'db.actions_drift.changed action=prod.read fields=enforcement,summaryTemplate',
      'db.actions_drift.missing action=act.described',
      `db.actions_drift checked=${PLATFORM_ACTIONS.length} missing=1 drifted=2`,
    ]);
    expect(await stored('%')).toEqual(before);
    await upsertPlatformActions(db); // put act.described back
  });

  it('with no database URL it exits 2 and reads nothing', async () => {
    expect(await run({})).toEqual({ code: 2, lines: ['db.actions_drift.database_url_missing'] });
  });
});
