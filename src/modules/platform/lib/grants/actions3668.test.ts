/**
 * #3668 S1a — the `actions` table and its ONE writer: an idempotent deploy-time upsert from a list in the server
 * (cor:acl:140:02). The platform list carried no action in S1a (S1b #3707 seeds two: see seed3707.test.ts); nothing else seeds one, and no GraphQL, MCP, CLI or run-tool
 * surface can write one. Synthetic rows below live only inside this isolated test.
 */
import { ApolloServer } from '@apollo/server';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { dropTestActions } from '../../test/grantFixtures3668.js';
import { PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from './actions.js';

const act = (name: string, over: Partial<ActionDefinition> = {}): ActionDefinition => ({
  name, source: 'PLATFORM', parameters: [{ name: 'entryNode', type: 'node-ref', refusesWildcard: true }], tool: null,
  // #3730: a REAL closed-set key — the upsert refuses anything else now, and these rows only exercise upsert mechanics.
  enforcement: 'SERVER', issuerRule: 'APP_SCHEDULE_ADMIN', summaryTemplate: 'Create a thing in {app} at {entryNode}', ...over,
});
type Row = { name: string; xmin: string; updated_at: Date; summary_template: string };
const rows = () => db.$queryRawUnsafe<Row[]>(`SELECT name, xmin::text AS xmin, updated_at, summary_template FROM actions WHERE name LIKE 'test.s1a.%' ORDER BY name`);

beforeEach(async () => { await cleanDb(db); await dropTestActions(); });
afterAll(async () => { await dropTestActions(); });

describe('the platform list', () => {
  it('#3707 (S1b): the shipped list is exactly the thirteen seeded actions (#5321 added memory.read, #5404 memory.write, #6405 prod.read, #6406 act.described), and a repeat of the upsert changes nothing (terms: seed3707.test.ts)', async () => {
    expect(PLATFORM_ACTIONS.map((a) => a.name).sort()).toEqual(['act.described', 'app.members', 'bootprompt.compile.approve', 'bootprompt.source.edit', 'memory.read', 'memory.write', 'prod.read', 'schedule.create', 'secret.reveal', 'secret.use', 'webhook.create', 'worker.session.restart', 'workers.staff']);
    await upsertPlatformActions(db);
    const before = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM actions`);
    expect(await upsertPlatformActions(db)).toEqual({ inserted: 0, unchanged: PLATFORM_ACTIONS.length });
    expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM actions`)).toEqual(before);
  });
});

describe('upsertPlatformActions is idempotent and never deletes', () => {
  it('a first run inserts; a second run changes NOTHING (same tuple versions, same updated_at)', async () => {
    const list = [act('test.s1a.one'), act('test.s1a.two', { enforcement: 'CREDENTIAL', tool: 'hadrontool-x' })];
    expect(await upsertPlatformActions(db, list)).toEqual({ inserted: 2, unchanged: 0 });
    const first = await rows();
    expect(first).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 25));
    expect(await upsertPlatformActions(db, list)).toEqual({ inserted: 0, unchanged: 2 });
    expect(await rows()).toEqual(first);
  });
  it('#9262 (cor:acl:140:02): a changed definition is REFUSED and no row changes (it used to update that row in place)', async () => {
    await upsertPlatformActions(db, [act('test.s1a.one'), act('test.s1a.two')]);
    const first = await rows();
    await new Promise((r) => setTimeout(r, 25));
    await expect(upsertPlatformActions(db, [act('test.s1a.one', { summaryTemplate: 'Changed {entryNode}' }), act('test.s1a.two')]))
      .rejects.toMatchObject({ name: 'ActionMeaningChangedError', changes: [{ action: 'test.s1a.one', field: 'summaryTemplate' }] });
    expect(await rows()).toEqual(first);
  });
  it('a row missing from the list is never deleted (a grant may name it), even with an empty list', async () => {
    await upsertPlatformActions(db, [act('test.s1a.one'), act('test.s1a.two')]);
    await upsertPlatformActions(db, [act('test.s1a.one')]);
    await upsertPlatformActions(db, []);
    expect((await rows()).map((r) => r.name)).toEqual(['test.s1a.one', 'test.s1a.two']);
  });
  it('refuses a malformed definition before writing anything', async () => {
    await expect(upsertPlatformActions(db, [act('test.s1a.ok'), act('')])).rejects.toThrow(/action/i);
    await expect(upsertPlatformActions(db, [act('test.s1a.dup'), act('test.s1a.dup')])).rejects.toThrow(/duplicate/i);
    await expect(upsertPlatformActions(db, [act('test.s1a.bad', { enforcement: 'WISHFUL' as never })])).rejects.toThrow(/enforcement/i);
    expect(await rows()).toEqual([]);
  });
  // #3730 item 1: the issuer-rule registry is CLOSED. A key that only LOOKS like one — an inherited property name such as
  // 'toString'/'__proto__', or a typo — is refused at validation, before any write, instead of reaching the issuer door
  // where a plain Record lookup would answer it with a "gate" that either never refuses or is not callable.
  it('#3730: refuses an issuerRule outside the closed set before writing anything — including inherited property names', async () => {
    for (const bad of ['toString', '__proto__', 'constructor', 'APP_SCHEDULE_ADMIX', '']) {
      await expect(upsertPlatformActions(db, [act(`test.s1a.k${bad.length}`, { issuerRule: bad as never })]),
        JSON.stringify(bad)).rejects.toThrow(/issuerRule/i);
    }
    expect(await rows()).toEqual([]);
  });
});

describe('the table itself', () => {
  it('constrains the enforcement level and the source, and never holds a blank name', async () => {
    const ins = (name: string, source: string, enforcement: string) => db.$executeRawUnsafe(
      `INSERT INTO actions (name, source, parameters, enforcement, issuer_rule, summary_template, created_at, updated_at)
       VALUES ($1, $2, '[]'::jsonb, $3, 'X', 's', now(), now())`, name, source, enforcement);
    await expect(ins('test.s1a.e', 'PLATFORM', 'WISHFUL')).rejects.toThrow(/chk_actions_shape/);
    await expect(ins('test.s1a.s', '', 'SERVER')).rejects.toThrow(/chk_actions_shape/);
    await expect(ins('', 'PLATFORM', 'SERVER')).rejects.toThrow(/chk_actions_shape/);
    for (const e of ['SERVER', 'CREDENTIAL', 'HARNESS_INSTRUCTION', 'RECORDED_ONLY']) await ins(`test.s1a.${e}`, 'PLATFORM', e);
    await expect(ins('test.s1a.SERVER', 'PLATFORM', 'SERVER')).rejects.toThrow(/23505|actions_pkey/i);
  });
});

describe('action-register and grant GraphQL surface inventory', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers });
  beforeAll(() => server.start());
  afterAll(() => server.stop());
  const ctx: Context = { workerCredential: null, db, userId: 'u', roles: ['ADMIN'] };
  const run = async (query: string) => {
    const r = await server.executeOperation({ query }, { contextValue: ctx });
    if (r.body.kind !== 'single') throw new Error('single result expected');
    return r.body.singleResult;
  };

  it('answers unknown-field errors for unimplemented action and grant operations', async () => {
    for (const field of ['createAction', 'upsertAction', 'setAction', 'updateAction', 'deleteAction', 'registerAction', 'activateGrant', 'updateGrant', 'deleteGrant']) {
      const out = await run(`mutation { ${field}(input: {}) { id } }`);
      expect(out.errors?.[0]?.message, field).toContain(`Cannot query field "${field}" on type "Mutation"`);
    }
    for (const field of ['grantEvents', 'actions']) {
      const out = await run(`query { ${field} { id } }`);
      expect(out.errors?.[0]?.message, field).toContain(`Cannot query field "${field}" on type "Query"`);
    }
  });

  it('pins the current action- and grant-named GraphQL inventory', () => {
    const doc = parse(typeDefs as unknown as string);
    const found: string[] = [];
    for (const d of doc.definitions as unknown as Array<{ kind: string; name?: { value: string }; fields?: Array<{ name: { value: string } }> }>) {
      const n = d.name?.value;
      if (!n) continue;
      if (/action|grant/i.test(n)) found.push(`TYPE ${n}`);
      if (n === 'Query' || n === 'Mutation') for (const f of d.fields ?? []) if (/action|grant/i.test(f.name.value)) found.push(`${n}.${f.name.value}`);
    }
    expect(found.sort()).toEqual(BASELINE);
  });

  // A LIMITED regression check (it recognises a few client names and SQL spellings, under src only, and skips src/modules/platform/lib/grants and the one grant fixture
  // src/modules/platform/test/grantFixtures3668.ts):
  // the real guarantees are the database permission pins (verify-runtime-role.test.ts, revoke-runtime-migrations.test.ts) and the
  // GraphQL surface pins above.
  it('limited scan: no non-test source outside platform/lib/grants and the grantFixtures3668 fixture names the actions table in a write', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== 'generated' && name !== 'node_modules') walk(p); continue; }
        // The fixture below is exempt by its exact path, NOT the whole of platform/test: another fixture there that writes actions rows needs its own exemption on this line.
        if (!/\.(ts|mjs|js)$/.test(name) || /\.test\.ts$/.test(name) || p.includes(join('src', 'modules', 'platform', 'lib', 'grants') + '/') || p.endsWith(join('src', 'modules', 'platform', 'test', 'grantFixtures3668.ts'))) continue;
        if (/\b(?:db|tx|prisma|client)\.action\.|\b(?:FROM|INTO|UPDATE|JOIN)\s+"?actions\b/i.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(new URL('../../../..', import.meta.url).pathname);
    expect(offenders).toEqual([]);
  });
});

// Current inventory of the grant- and action-named GraphQL surface. A new entry here is a new surface and needs its own gate.
// #3711 (S2b) adds Query.appGrants and Mutation.revokeGrant / withdrawGrant (the manager's list, revoke and the requester's withdrawal); revokeGrant is
// therefore no longer an unknown field and leaves the plausible-write loop below. At that stage no surface activated a grant.
// #3708 (S1c) added read-only Query.grantActions / Query.action and their types; later slices added grant writers.
// #3789 (S2a-read, gated T3 Hardened) added the read-only Query.grant/grants (#3800 adds Query.myGrants) and their types.
// #3649 slice B added grant signing requests: requestGrantSignature / withdrawGrantSigningRequest write a REQUEST row,
// never a grant or an action, and grantSigningRequest reads one.
// #5001 added the selection calls (requestGrantSelectionSignature / withdrawGrantSigningSelection write a selection REQUEST and its item
// request rows, never a grant or an action; grantSigningSelection reads one) and GrantSigningSelection(State).
// #3649 slice D added the READ projection of a grant's signatures: GrantSignature, GrantSignatureState, GrantSignatureStatus
// (Grant.signatureStatus). Types only, no query or mutation.
// #7219 adds Query.appWorkerGrants (a manager's read of the AppGrant rows, gated as appGrants) with AppGrantsPage and AppGrantState; no writer.
// #3690 added createGrant; #4175 and #5525 add install-derived writes and report successors.
// #9342 adds the page types of the two grant lists (Agent.orgGrantsPage, Organization.agentOrgGrantsPage).
const BASELINE = [
  'Mutation.addAgentToAppWithGrantReport', 'Mutation.blankGrantUseNote', 'Mutation.cloneAgentWithGrantReport', 'Mutation.createAgentOrgGrant', 'Mutation.createAgentOrgGrantWithGrantReport', 'Mutation.createAppWithGrantReport',
  'Mutation.createConnectionGrant', 'Mutation.createGrant', 'Mutation.createPrincipalGrant', 'Mutation.grantApp', 'Mutation.grantAppKeyScope',
  'Mutation.grantCredits', 'Mutation.mintActionTickets', 'Mutation.publishAgentImportWithGrantReport', 'Mutation.recordAppAction', 'Mutation.recordGrantUse', 'Mutation.redeemLaunchGrant', 'Mutation.redeemRelaunchGrant', 'Mutation.reinstallAppWithGrantReport', 'Mutation.requestGrantSelectionSignature',
  'Mutation.requestGrantSignature', 'Mutation.revokeAgentOrgGrant', 'Mutation.revokeAppGrant', 'Mutation.revokeAutomationTeamSnapshotGrant', 'Mutation.revokeConnectionGrant',
  'Mutation.revokeGrant', 'Mutation.revokePrincipalGrant', 'Mutation.setAutomationTeamSnapshotGrant', 'Mutation.withdrawGrant', 'Mutation.withdrawGrantSigningRequest',
  'Mutation.withdrawGrantSigningSelection', 'Query.action', 'Query.actionRegisterIndex', 'Query.actionTickets', 'Query.appGrants', 'Query.appWorkerGrants',
  'Query.automationTeamSnapshotGrant', 'Query.automationTeamSnapshotGrants', 'Query.connectionGrant', 'Query.connectionGrants', 'Query.effectiveActionPolicy',
  'Query.grant', 'Query.grantActions', 'Query.grantSigningRequest', 'Query.grantSigningSelection', 'Query.grants',
  'Query.myGrants', 'Query.principalGrant', 'Query.principalGrants', 'TYPE AccessGrant', 'TYPE ActionRegisterIndexEntry',
  'TYPE ActionRegisterIndexPage', 'TYPE ActionRegisterIndexState', 'TYPE ActionTicket', 'TYPE ActionTicketsPage', 'TYPE AddAgentToAppWithGrantReportPayload',
  'TYPE AgentOrgGrant', 'TYPE AgentOrgGrantsPage', 'TYPE AppGrant', 'TYPE AppGrantName', 'TYPE AppGrantState', 'TYPE AppGrantsPage', 'TYPE AutomationTeamSnapshotGrant', 'TYPE AutomationTeamSnapshotGrantPage',
  'TYPE CloneAgentWithGrantReportPayload', 'TYPE ConnectionGrant', 'TYPE ConnectionGrantsPage', 'TYPE CreateAgentOrgGrantWithGrantReportPayload', 'TYPE CreateAppWithGrantReportPayload',
  'TYPE CreateGrantInput', 'TYPE EffectiveActionPolicy', 'TYPE Grant', 'TYPE GrantAction', 'TYPE GrantActionParameter',
  'TYPE GrantActionsPage', 'TYPE GrantAnnouncement', 'TYPE GrantCreditsInput', 'TYPE GrantHolderDepartureReason', 'TYPE GrantHolderKind',
  'TYPE GrantSignature', 'TYPE GrantSignatureState', 'TYPE GrantSignatureStatus', 'TYPE GrantSigningRequest', 'TYPE GrantSigningRequestState',
  'TYPE GrantSigningSelection', 'TYPE GrantSigningSelectionState', 'TYPE GrantState', 'TYPE GrantUse', 'TYPE GrantUseReceipt', 'TYPE GrantUsesPage', 'TYPE GrantsPage', 'TYPE InstallGrantRequestsReport',
  'TYPE InstallGrantSkipReason', 'TYPE InstallGrantSkipped', 'TYPE InstallGrantWritten', 'TYPE MintActionTicketsInput', 'TYPE OrganizationAgentOrgGrantsPage', 'TYPE PrProtocolAction',
  'TYPE PrincipalGrant', 'TYPE PrincipalGrantsPage', 'TYPE PublishAgentImportWithGrantReportPayload', 'TYPE RecordAppActionResult', 'TYPE RedeemLaunchGrantInput', 'TYPE RedeemRelaunchGrantInput', 'TYPE ReinstallAppWithGrantReportPayload', 'TYPE SkillExportAction',
  'TYPE TickAction', 'TYPE TickActionState',
];
