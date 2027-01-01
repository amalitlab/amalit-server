/**
 * #7970 (QWK A, cor:dmo:050:12): a worker session's credential manages only Apps of the organization (or person) that
 * owns its own App, even when its holder manages another one. Over the real HTTP server, on GraphQL and on MCP.
 *
 * Holder Leo is ADMIN of "home" and of "away". His worker Ann's credential is for the Team App of "home". For every
 * App-management field the credential may call (`workerCredentialSurface.ts`), one per field family:
 * - the credential on an App of "away", with an instruction, answers exactly as it answers for an App (or key, worker,
 *   grant) that does not exist, and changes nothing;
 * - Leo's own key on that App of "away" is admitted past the App (it does not answer as an unknown one), so the
 *   refusal is the bound's and the arguments are valid;
 * - the credential on its own Team App is admitted past the App, as before.
 * A worker session without the credential (Leo's key with the session header) answers as before (pinned on the
 * member doors, whose answer #7970 changes for the credential only).
 *
 * MCP: the team tools are switched off (#3082), so the App-management tools on the credential's surface are
 * `amalit_revoke_automation_team_snapshot_grant` and the two App secret reads, `amalit_list_secrets` and
 * `amalit_get_secret`; each is pinned below. The last test sorts every mutation and tool of the surface into a family
 * pinned here or a list of what is not App management, so a new field is not left out silently.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { hashAppKey, mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { activeMemoryReadGrant } from '../../modules/platform/test/appGrants5404.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { WORKER_CREDENTIAL_SURFACE } from '../workerCredentialSurface.js';
import { admitAppManagement } from '../../modules/platform/api/graphql/schema/resolvers.instruction.js';
import { managedApps } from '../../modules/platform/lib/secrets/access.js';
import { personalApp } from '../../modules/platform/test/personalAppFixture.js';
import { managesApp, managesAppBatch } from '../../modules/platform/lib/auth/appManagement.js';
import { chatServedPromptsById } from '../../modules/platform/api/graphql/schema/resolvers.servedPrompt.js';
import { canReadAppRun, mayReadAppRunWithoutOrgRole } from '../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { credentialReachesAuditedResource, type ResolvedResource } from '../../modules/platform/lib/auth/effectiveAccess.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };
const INSTRUCTION = { kind: 'LIVE_CHAT', ref: 'chat-7970' };

/** One App's targets: the App, a key, an App-held grant, a snapshot grant, a member, and a fresh worker per call. */
type Target = { appId: string; agentId: string; keyId: string; grantId: string; snapshotId: string; secretId: string; tickerId: string; worker: () => Promise<string>; workers: Array<{ id: string; name: string }> };

let server: Server, baseUrl: string;
let s: string, holder: string, zoe: string, key: string, cred: string, sessionId: string;
let team: Target, away: Target;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  provideAuthNeeds();
});

async function app(organizationId: string, name: string): Promise<Target> {
  const appId = (await db.app.create({ data: { organizationId, name, urn: `m7970-${s}.test:${name}` } })).id;
  const agent = await db.agent.create({ data: { organizationId, name: `${name} eng`, urn: `hrn:agent:m7970-${s}:${name}` } });
  await serveAgentBootPrompt(db, agent.id, 'Boot.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  await db.appMember.create({ data: { appId, userId: zoe, role: 'member' } });
  const raw = `hdr_app_${generateId()}${generateId()}`;
  const keyId = (await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'k' } })).id;
  await db.appKeyScope.create({ data: { id: generateId(), appKeyId: keyId, scope: 'grant:read', grantedByUserId: holder } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId, urn: `m7970-${s}.test:${name}-k`, name: `${name} k`, class: 'knowledge', visibility: 'ORGANIZATION' } });
  const grantId = await activeMemoryReadGrant(appId, memory.id, { issuerUserId: holder });
  const snapshotId = (await db.appAutomationTeamSnapshotGrant.create({ data: { appId, triggerKind: 'SCHEDULE', triggerId: generateId(), grantedBy: holder } })).id;
  const secretId = (await db.secret.create({ data: { ownerType: 'app', ownerId: appId, name: 'key', kind: 'generic', metadata: {}, valueEncrypted: null } })).id;
  const tickerId = (await db.ticker.create({ data: { tickCode: `tick.${name}-${s}`, appId, name: `${name} tick`, slug: `${name}-tick`, cadenceSeconds: 600, ownerUserId: holder } })).id;
  const workers: Target['workers'] = [];
  const worker = async () => {
    const n = workers.length + 1;
    const { id } = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: `W${name}${n}`, slug: `w${name}${n}`.toLowerCase(), role: 'engineer' },
    });
    workers.push({ id, name: `W${name}${n}` });
    return id;
  };
  return { appId, agentId: agent.id, keyId, grantId, snapshotId, secretId, tickerId, worker, workers };
}

/** Nothing of these exists. */
const unknown = (): Target => ({
  appId: generateId(), agentId: generateId(), keyId: generateId(), grantId: generateId(), snapshotId: generateId(),
  secretId: generateId(), tickerId: generateId(),
  worker: async () => generateId(), workers: [],
});

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `leo-${s}`, roles: ['READER'] } })).id;
  zoe = (await db.user.create({ data: { handle: `zoe-${s}`, roles: ['READER'] } })).id;
  const org = async (name: string) => {
    const id = (await db.organization.create({ data: { name, urn: `${name}-${s}.test` } })).id;
    await db.orgMember.create({ data: { organizationId: id, userId: holder, role: 'ADMIN' } });
    await db.orgMember.create({ data: { organizationId: id, userId: zoe, role: 'CONTRIBUTOR' } });
    return id;
  };
  team = await app(await org('home'), 'team');
  away = await app(await org('away'), 'away');
  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  const { recordCredentialSwitchOn } = await import('../../modules/platform/lib/workerSessionCredential.js');
  await recordCredentialSwitchOn(db);
  const ann = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: team.appId, agentId: team.agentId, name: 'Ann', slug: 'ann', role: 'engineer', heldByUserId: holder },
  });
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: ann.id, appRef: team.appId } }, { db, userId: holder, roles: ['READER'] } as Context);
  cred = S.credential(session) as string;
  sessionId = session.id as string;
});

const http = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return json;
};

/** A field's answer, reduced to what a caller can tell apart: the error's code and message, or "admitted". */
type Answer = string;
const answer = (r: any): Answer => r?.errors?.length ? `${r.errors[0].extensions?.code}: ${r.errors[0].message}` : r?.data ? 'OK' : `?? ${JSON.stringify(r)}`;

/** One call of a field on a target. `as` picks the caller: the credential, Leo's key, or Leo's key in Ann's session. */
type Field = { name: string; call: (t: Target) => Promise<{ query: string; variables: Record<string, unknown> }>; full?: true };
type Caller = 'credential' | 'person' | 'session';
async function run(field: Field, t: Target, as: Caller): Promise<Answer> {
  const { query, variables } = await field.call(t);
  const token = as === 'credential' ? cred : key;
  const headers: Record<string, string> = as === 'session' ? { 'x-amalit-session': sessionId } : {};
  const r = await http('/graphql', token, { query, variables: as === 'person' ? variables : { ...variables, i: INSTRUCTION } }, headers);
  // A read is told apart by what it returns, not only by whether it answered.
  return field.full && !r?.errors?.length && r?.data ? `OK ${JSON.stringify(r.data)}` : answer(r);
}
const f = (name: string, query: string, vars: (t: Target) => Promise<Record<string, unknown>> | Record<string, unknown>, full?: true): Field =>
  ({ name, call: async (t) => ({ query, variables: await vars(t) }), ...(full ? { full } : {}) });

const WORKERS: Field[] = [
  f('castWorker', 'mutation($a:ID!,$i:ActInstructionInput){castWorker(appRef:$a,name:"New",role:"engineer",instruction:$i){id}}', (t) => ({ a: t.appId })),
  f('renameWorker', 'mutation($w:ID!,$i:ActInstructionInput){renameWorker(workerRef:$w,name:"Renamed",instruction:$i){id}}', async (t) => ({ w: await t.worker() })),
  f('updateWorker', 'mutation($w:ID!,$i:ActInstructionInput){updateWorker(workerRef:$w,trailer:"T",instruction:$i){id}}', async (t) => ({ w: await t.worker() })),
  f('changeWorkerAgent', 'mutation($w:ID!,$g:ID!,$i:ActInstructionInput){changeWorkerAgent(workerRef:$w,agentRef:$g,instruction:$i){id}}', async (t) => ({ w: await t.worker(), g: t.agentId })),
  f('setWorkerReportsTo', 'mutation($w:ID!,$r:ID){setWorkerReportsTo(workerRef:$w,reportsTo:$r){id}}', async (t) => ({ w: await t.worker(), r: await t.worker() })),
  f('retireWorker', 'mutation($w:ID!,$i:ActInstructionInput){retireWorker(workerRef:$w,instruction:$i){id}}', async (t) => ({ w: await t.worker() })),
  f('deleteWorker', 'mutation($w:ID!,$i:ActInstructionInput){deleteWorker(workerRef:$w,confirmNoExternalAttribution:true,instruction:$i)}', async (t) => ({ w: await t.worker() })),
];
const MEMBERS: Field[] = [
  f('ensureAppMember', 'mutation($a:ID!,$u:ID!,$i:ActInstructionInput){ensureAppMember(appRef:$a,userRef:$u,role:"member",instruction:$i){userId}}', (t) => ({ a: t.appId, u: zoe })),
  f('removeAppMember', 'mutation($a:ID!,$u:ID!,$i:ActInstructionInput){removeAppMember(appRef:$a,userRef:$u,instruction:$i)}', (t) => ({ a: t.appId, u: zoe })),
];
const KEYS_AND_GRANTS: Field[] = [
  f('revokeAppKeyScope', 'mutation($id:ID!,$i:ActInstructionInput){revokeAppKeyScope(id:$id,scope:"grant:read",instruction:$i){id}}', (t) => ({ id: t.keyId })),
  f('revokeAppKey', 'mutation($id:ID!,$i:ActInstructionInput){revokeAppKey(id:$id,instruction:$i)}', (t) => ({ id: t.keyId })),
  f('revokeGrant', 'mutation($id:ID!,$i:ActInstructionInput){revokeGrant(ref:$id,instruction:$i){id}}', (t) => ({ id: t.grantId })),
  f('revokeAppGrant', 'mutation($a:String!,$w:String!,$i:ActInstructionInput){revokeAppGrant(appRef:$a,workerRef:$w,name:TICKER_SUBSCRIBE_WORKERS,instruction:$i){name}}', async (t) => ({ a: t.appId, w: await t.worker() })),
  f('revokeAutomationTeamSnapshotGrant', 'mutation($id:ID!,$i:ActInstructionInput){revokeAutomationTeamSnapshotGrant(id:$id,instruction:$i){id}}', (t) => ({ id: t.snapshotId })),
];
const SETTINGS: Field[] = [
  f('setAppProperties', 'mutation($a:String!,$i:ActInstructionInput){setAppProperties(appRef:$a,properties:{x:1},instruction:$i){id}}', (t) => ({ a: t.appId })),
  f('setAppModelGroup', 'mutation($a:ID!,$i:ActInstructionInput){setAppModelGroup(appRef:$a,name:"g",patterns:["x"],instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('deleteAppModelGroup', 'mutation($a:ID!,$i:ActInstructionInput){deleteAppModelGroup(appRef:$a,name:"g",instruction:$i)}', (t) => ({ a: t.appId })),
  f('setAppTickerSettings', 'mutation($a:String!,$i:ActInstructionInput){setAppTickerSettings(appRef:$a,input:{liveCap:3},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setAppDeliverySettings', 'mutation($a:String!,$i:ActInstructionInput){setAppDeliverySettings(appRef:$a,input:{batchWindowSeconds:30},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setAppSweepMode', 'mutation($a:String!,$i:ActInstructionInput){setAppSweepMode(appRef:$a,mode:OBSERVE,instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setAppRoleList', 'mutation($a:ID!,$i:ActInstructionInput){setAppRoleList(appRef:$a,purpose:DEFECT_LINK,roles:["engineer"],instruction:$i){__typename}}', (t) => ({ a: t.appId })),
];
const HOST_AND_TEAM: Field[] = [
  f('assignHostWorker', 'mutation($a:String!,$w:String!,$i:ActInstructionInput){assignHostWorker(input:{appRef:$a,hostId:"h1",worker:$w,workdir:"w",family:"claude"},instruction:$i){__typename}}', async (t) => ({ a: t.appId, w: await t.worker() })),
  f('unassignHostWorker', 'mutation($a:String!,$w:String!,$i:ActInstructionInput){unassignHostWorker(input:{appRef:$a,hostId:"h1",worker:$w},instruction:$i)}', async (t) => ({ a: t.appId, w: await t.worker() })),
  f('updateAgentTeamHost', 'mutation($a:String!,$i:ActInstructionInput){updateAgentTeamHost(input:{appRef:$a,hostId:"h1",label:"L"},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setHostResetContext', 'mutation($a:String!,$i:ActInstructionInput){setHostResetContext(input:{appRef:$a,hostId:"h1",enabled:true},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setHostSetupSource', 'mutation($a:String!,$i:ActInstructionInput){setHostSetupSource(appRef:$a,source:SERVER,instruction:$i)}', (t) => ({ a: t.appId })),
  f('issueHostOperation', 'mutation($a:String!,$w:String!,$x:JSON,$i:ActInstructionInput){issueHostOperation(input:{appRef:$a,hostId:"h1",worker:$w,type:"worker.end",args:$x},instruction:$i){__typename}}', async (t) => {
    const w = await t.worker();
    return { a: t.appId, w, x: { sessionId: generateId() } };
  }),
  f('setTeamPause', 'mutation($a:String!,$i:ActInstructionInput){setTeamPause(appRef:$a,paused:true,instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setTeamStopSignal', 'mutation($a:String!,$w:String,$i:ActInstructionInput){setTeamStopSignal(input:{appRef:$a,level:PAUSE,scope:TEAM,worker:$w},instruction:$i){__typename}}', async (t) => ({ a: t.appId, w: await t.worker() })),
  f('liftTeamStopSignal', 'mutation($a:String!,$id:ID!,$i:ActInstructionInput){liftTeamStopSignal(appRef:$a,id:$id,instruction:$i){__typename}}', (t) => ({ a: t.appId, id: generateId() })),
  f('setWorkerAvailability', 'mutation($w:String!,$i:ActInstructionInput){setWorkerAvailability(input:{worker:$w,state:AVAILABLE},instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
  f('setModelFamilyAvailability', 'mutation($a:ID!,$i:ActInstructionInput){setModelFamilyAvailability(input:{appRef:$a,family:"claude",state:AVAILABLE},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setWorkerLeaveAlone', 'mutation($w:String!,$i:ActInstructionInput){setWorkerLeaveAlone(input:{worker:$w,leaveAlone:true},instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
  f('setWorkerLifecycle', 'mutation($w:String!,$i:ActInstructionInput){setWorkerLifecycle(input:{worker:$w,lifecycle:SHORT_LIVED},instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
  f('setWorkerOpenTaskLimit', 'mutation($w:String!,$i:ActInstructionInput){setWorkerOpenTaskLimit(input:{worker:$w,openTaskLimit:1},instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
  f('setWorkerWakeSettings', 'mutation($w:String!,$i:ActInstructionInput){setWorkerWakeSettings(workerRef:$w,input:{mentions:OFF},instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
];
const TEAM_SETTINGS: Field[] = [
  f('createTicker', 'mutation($a:String!){createTicker(appRef:$a,input:{name:"New",cadenceSeconds:600}){id}}', (t) => ({ a: t.appId })),
  f('updateTicker', 'mutation($r:String!,$i:ActInstructionInput){updateTicker(ref:$r,input:{name:"Renamed"},instruction:$i){id}}', (t) => ({ r: t.tickerId })),
  f('subscribeWorker', 'mutation($r:String!,$w:String!,$i:ActInstructionInput){subscribeWorker(tickerRef:$r,workerRef:$w,instruction:$i){__typename}}', async (t) => ({ r: t.tickerId, w: await t.worker() })),
  f('unsubscribeWorker', 'mutation($r:String!,$w:String!,$i:ActInstructionInput){unsubscribeWorker(tickerRef:$r,workerRef:$w,instruction:$i){__typename}}', async (t) => ({ r: t.tickerId, w: await t.worker() })),
  f('applyAgentTickerTemplates', 'mutation($w:String!,$i:ActInstructionInput){applyAgentTickerTemplates(workerRef:$w,instruction:$i){__typename}}', async (t) => ({ w: await t.worker() })),
  f('setAgentTaskStallSchedule', 'mutation($a:ID!,$i:ActInstructionInput){setAgentTaskStallSchedule(appRef:$a,input:{noProgressMinutes:90},instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  f('setSaturationAlarmWakeRoles', 'mutation($a:ID!,$i:ActInstructionInput){setSaturationAlarmWakeRoles(appRef:$a,roles:["engineer"],instruction:$i){__typename}}', (t) => ({ a: t.appId })),
  // Last: it removes the ticker the others name.
  f('deleteTicker', 'mutation($r:String!,$i:ActInstructionInput){deleteTicker(ref:$r,instruction:$i)}', (t) => ({ r: t.tickerId })),
];
/** #7970 security F1, F2: the manager-right reads; told apart by what they return. */
const READS: Field[] = [
  f('appKeys', 'query($a:ID!,$i:ActInstructionInput){appKeys(appRef:$a,instruction:$i){id}}', (t) => ({ a: t.appId }), true),
  f('appKeysPage', 'query($a:ID!,$i:ActInstructionInput){appKeysPage(appRef:$a,instruction:$i){items{id}}}', (t) => ({ a: t.appId }), true),
  f('secret', 'query($r:ID!){secret(ref:$r){id name}}', (t) => ({ r: t.secretId }), true),
  f('secrets', 'query($a:ID!){secrets(ownerType:"app",ownerRef:$a){items{id name} total}}', (t) => ({ a: t.appId }), true),
];
/** Last: on the Team App it takes Leo out of the App his credential is for. */
const LEAVE: Field[] = [f('leaveApp', 'mutation($a:ID!,$i:ActInstructionInput){leaveApp(appRef:$a,instruction:$i){__typename}}', (t) => ({ a: t.appId }))];

/** What "away" holds that a credential call could have changed. */
async function awayState() {
  return {
    key: (await db.appKey.findUniqueOrThrow({ where: { id: away.keyId } })).revokedAt,
    scopes: await db.appKeyScope.count({ where: { appKeyId: away.keyId, revokedAt: null } }),
    grant: (await db.grant.findUniqueOrThrow({ where: { id: away.grantId } })).revokedAt,
    snapshot: (await db.appAutomationTeamSnapshotGrant.findUniqueOrThrow({ where: { id: away.snapshotId } })).revokedAt,
    members: (await db.appMember.findMany({ where: { appId: away.appId }, orderBy: { userId: 'asc' } })).map((m) => `${m.userId}:${m.role}`),
    // Each worker the calls named, as the fixture made it (a call makes its worker before it is sent), and no other.
    workers: (await db.worker.findMany({ where: { appId: away.appId }, orderBy: { id: 'asc' } }))
      .map((w) => `${w.id}:${w.name}:${w.retiredAt}:${w.agentId}:${w.reportsToWorkerId}`),
    app: await db.app.findUniqueOrThrow({ where: { id: away.appId } }),
    pauses: await db.teamStopSignal.count({ where: { appId: away.appId } }),
    tickers: await db.ticker.findMany({ where: { appId: away.appId }, orderBy: { id: 'asc' } }),
  };
}

/** The three claims of the header, for one family. */
async function family(fields: Field[]) {
  // The credential first, on "away" and on nothing, before anything else could change "away".
  const before = await awayState();
  const refused: Record<string, Answer> = {};
  const asUnknown: Record<string, Answer> = {};
  for (const field of fields) {
    refused[field.name] = await run(field, away, 'credential');
    asUnknown[field.name] = await run(field, unknown(), 'credential');
  }
  expect(refused).toEqual(asUnknown);
  const after = await awayState();
  expect(after.workers).toEqual(away.workers.map((w) => `${w.id}:${w.name}:null:${away.agentId}:null`).sort());
  expect({ ...after, workers: [] }).toEqual({ ...before, workers: [] });
  for (const field of fields) {
    // Leo as himself reaches past "away"'s App: the arguments are valid and the App is one he manages.
    const person = await run(field, away, 'person');
    expect(person, `${field.name}: Leo's own key on "away"`).not.toBe(await run(field, unknown(), 'person'));
    expect(person, field.name).not.toMatch(/^GRAPHQL_VALIDATION_FAILED|^BAD_USER_INPUT: Variable/);
    // The credential on its own App reaches past it, as before #7970.
    expect(await run(field, team, 'credential'), `${field.name}: the credential on its own App`).not.toBe(asUnknown[field.name]);
  }
}

describe('#7970: a worker session credential manages only Apps of its own App\'s owner', () => {
  it('workers (cast, rename, update, change Agent, reports-to, retire, delete)', () => family(WORKERS), 60_000);
  it('members (ensure, remove)', () => family(MEMBERS), 60_000);
  it('keys and grants (key, key scope, grant, App grant, team snapshot grant)', () => family(KEYS_AND_GRANTS), 60_000);
  it('properties and settings (properties, model groups, ticker, delivery, sweep, role lists)', () => family(SETTINGS), 60_000);
  it('host and team fields', () => family(HOST_AND_TEAM), 60_000);
  it('team settings (tickers, subscriptions, templates, stall schedule, wake roles)', () => family(TEAM_SETTINGS), 60_000);
  it('manager reads (App keys, App secrets)', () => family(READS), 60_000);
  it('leaving an App', () => family(LEAVE), 60_000);

  it('the member doors answer another owner\'s App as an unknown App, not as a refusal that confirms it', async () => {
    const [ensure, remove] = MEMBERS;
    const notFound = 'NOT_FOUND: No match for appRef.';
    expect(await run(ensure, away, 'credential')).toBe(notFound);
    expect(await run(remove, away, 'credential')).toBe(notFound);
    // A worker session without the credential is refused as before (the session pins it to its own App).
    expect(await run(ensure, away, 'session')).toBe('FORBIDDEN: Forbidden: only org admins or App owners can manage members');
    expect(await run(remove, away, 'session')).toBe('FORBIDDEN: Forbidden: only org admins, App owners, or the user themselves can remove members');
    // ...and admitted on its own App, as the credential is.
    expect(await run(remove, team, 'session')).toBe('OK');
    expect(await db.appMember.count({ where: { appId: team.appId, userId: zoe } })).toBe(0);
    expect(await run(ensure, team, 'credential')).not.toBe(notFound);
  }, 60_000);

  it('the key doors answer another owner\'s key as a missing one; on its own App the credential revokes', async () => {
    const [scope, revoke] = KEYS_AND_GRANTS;
    expect(await run(revoke, away, 'credential')).toBe(await run(revoke, unknown(), 'credential'));
    expect(await run(scope, away, 'credential')).toBe(await run(scope, unknown(), 'credential'));
    expect((await db.appKey.findUniqueOrThrow({ where: { id: away.keyId } })).revokedAt).toBeNull();
    expect(await run(scope, team, 'credential')).toBe('OK');
    expect(await run(revoke, team, 'credential')).toBe('OK');
    expect((await db.appKey.findUniqueOrThrow({ where: { id: team.keyId } })).revokedAt).not.toBeNull();
  }, 60_000);

  it('MCP: amalit_revoke_automation_team_snapshot_grant on another owner\'s App answers as for a missing grant', async () => {
    delete process.env.MCP_SERVING_MODE;
    const open = async () => {
      const r = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${cred}` },
      });
      await r.text();
      return r.headers.get('mcp-session-id')!;
    };
    const tool = async (id: string) => {
      const r = await http('/mcp', cred, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'amalit_revoke_automation_team_snapshot_grant', arguments: { id, instruction: INSTRUCTION } } }, { 'mcp-session-id': await open() });
      const result = r?.result;
      return { text: result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error), isError: result?.isError === true || !result };
    };
    const refused = await tool(away.snapshotId);
    const missing = await tool(generateId());
    expect(refused.isError).toBe(true);
    expect(refused).toEqual(missing);
    expect((await db.appAutomationTeamSnapshotGrant.findUniqueOrThrow({ where: { id: away.snapshotId } })).revokedAt).toBeNull();
    expect((await tool(team.snapshotId)).isError).toBe(false);
    expect((await db.appAutomationTeamSnapshotGrant.findUniqueOrThrow({ where: { id: team.snapshotId } })).revokedAt).not.toBeNull();
  }, 60_000);

  it('MCP: the snapshot grant reads on another owner\'s App answer as for a missing grant or App (blind delta N1)', async () => {
    delete process.env.MCP_SERVING_MODE;
    // amalit_get_automation_team_snapshot_grant is person-only (requirePersonAsThemselves); the list is a manager read
    // behind the instructed admission. Neither is a participant read.
    const tool = async (name: string, args: Record<string, unknown>) => {
      const init = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${cred}` },
      });
      await init.text();
      const r = await http('/mcp', cred, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
      return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
    };
    const GET = 'amalit_get_automation_team_snapshot_grant', LIST = 'amalit_list_automation_team_snapshot_grants';
    expect(await tool(GET, { id: away.snapshotId })).toEqual(await tool(GET, { id: generateId() }));
    expect(await tool(LIST, { app: away.appId, instruction: INSTRUCTION })).toEqual(await tool(LIST, { app: generateId(), instruction: INSTRUCTION }));
    // On its own App the credential lists the grant, as before.
    expect(await tool(LIST, { app: team.appId, instruction: INSTRUCTION })).toContain(team.snapshotId);
  }, 60_000);

  it('MCP: amalit_list_secrets and amalit_get_secret on another owner\'s App answer as for a missing App or secret', async () => {
    delete process.env.MCP_SERVING_MODE;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const init = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${cred}` },
      });
      await init.text();
      const r = await http('/mcp', cred, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
      return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
    };
    expect(await tool('amalit_list_secrets', { app: away.appId })).toEqual(await tool('amalit_list_secrets', { app: generateId() }));
    expect(await tool('amalit_get_secret', { ref: away.secretId })).toEqual(await tool('amalit_get_secret', { ref: generateId() }));
    // On its own App the credential reads the secret's metadata, as before.
    expect(await tool('amalit_list_secrets', { app: team.appId })).toContain(team.secretId);
    expect(await tool('amalit_get_secret', { ref: team.secretId })).toContain(team.secretId);
  }, 60_000);

  it('run reads of a person\'s App (security F4): the credential answers as for an unknown run or App; the holder\'s key reads the run', async () => {
    delete process.env.MCP_SERVING_MODE;
    // Two Apps a person owns, the fixture's other Apps being an organization's: Leo's own, and Pia's with Leo an
    // owner-role member. Leo manages both as himself; neither is an App of his credential's App's owner ("home").
    const pia = await personalApp(db, `pia7970-${s}`);
    await db.appMember.create({ data: { appId: pia.app.id, userId: holder, role: 'owner' } });
    const leos = await db.app.create({ data: { name: 'leo app', urn: `leo7970-${s}:app`, ownerUserId: holder } });
    const runOf = (appId: string, ownerUserId: string) => db.appRun.create({
      data: { id: generateId(), ownerUserId, appId, agentId: pia.agent.id, triggerKind: 'MANUAL', entryNodeUrn: pia.entryUrn, status: 'COMPLETED', data: { held: `run-of-${appId}` } },
    });
    const graphql = async (token: string, query: string, variables: Record<string, unknown>) => {
      const r = await http('/graphql', token, { query, variables });
      return r?.errors?.length ? answer(r) : `OK ${JSON.stringify(r?.data)}`;
    };
    const mcp = async (token: string, ref: string) => {
      const init = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      });
      await init.text();
      const r = await http('/mcp', token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'amalit_get_run', arguments: { ref } } }, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
      return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
    };
    const RUN = 'query($r:ID!){appRun(ref:$r){id data}}';
    const LATEST = 'query($a:String!){latestAppRun(appRef:$a){id data}}';
    for (const [appId, owner] of [[leos.id, holder], [pia.app.id, pia.user.id]] as const) {
      const run = await runOf(appId, owner);
      const none = generateId();
      expect(await graphql(cred, RUN, { r: run.id }), `appRun on ${appId}`).toBe(await graphql(cred, RUN, { r: none }));
      expect(await graphql(cred, LATEST, { a: appId }), `latestAppRun on ${appId}`).toBe(await graphql(cred, LATEST, { a: none }));
      expect(await mcp(cred, run.id), `amalit_get_run on ${appId}`).toBe(await mcp(cred, none));
      // Leo's own key reads the run and its content: the refusal is the bound's, not a missing right.
      expect(await graphql(key, RUN, { r: run.id })).toContain(`run-of-${appId}`);
      expect(await graphql(key, LATEST, { a: appId })).toContain(`run-of-${appId}`);
      expect(await mcp(key, run.id)).toContain(run.id);
    }
  }, 60_000);

  it('managedApps asks the bound (security F5): the credential manages its own App\'s owner\'s Apps only, its holder all of them', async () => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId }, select: { id: true, workerId: true } });
    const ctx = { db, userId: holder, roles: ['READER'], workerCredential: { id: credential.id, sessionId, workerId: credential.workerId } } as unknown as Context;
    const ids = (apps: Array<{ id: string }>) => apps.map((a) => a.id).sort();
    expect(ids(await managedApps(ctx, [team.appId, away.appId]))).toEqual([team.appId]);
    expect(ids(await managedApps({ ...ctx, workerCredential: null } as Context, [team.appId, away.appId]))).toEqual([team.appId, away.appId].sort());
  }, 60_000);

  it('admitAppManagement asks the bound itself: a credential with no worker session behind it is refused on another owner\'s App', async () => {
    // With no session the admission takes the person path, where the holder's manager right alone would admit; only the
    // bound refuses (the session-App check of `requireInstructedAct` is not on this path).
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId }, select: { id: true, workerId: true } });
    const ctx = { db, userId: holder, roles: ['READER'], workerCredential: { id: credential.id, sessionId, workerId: credential.workerId } } as unknown as Context;
    const app = (id: string) => db.app.findUniqueOrThrow({ where: { id } });
    const refuse = () => new Error('refused');
    await expect(admitAppManagement(ctx, await app(away.appId), refuse)).rejects.toThrow('refused');
    expect((await admitAppManagement(ctx, await app(team.appId), refuse)).kind).toBe('person');
    expect((await admitAppManagement({ ...ctx, workerCredential: null } as Context, await app(away.appId), refuse)).kind).toBe('person');
  }, 60_000);

  it('every mutation and tool of the credential\'s surface is in a family pinned here, or is not App management', () => {
    const pinned = [...WORKERS, ...MEMBERS, ...KEYS_AND_GRANTS, ...SETTINGS, ...HOST_AND_TEAM, ...TEAM_SETTINGS, ...LEAVE].map((x) => x.name);
    const pinnedTools = [
      'amalit_revoke_automation_team_snapshot_grant', 'amalit_list_secrets', 'amalit_get_secret',
      'amalit_get_automation_team_snapshot_grant', 'amalit_list_automation_team_snapshot_grants',
    ];
    const words = (text: string) => text.trim().split(/\s+/);
    // Judged per task, node, comment, question, register entry, asset, session or chat message, not by managing the App.
    const notManagement = words(`
      __typename
      setReviewSchedule freezePullRequestHead assignReviewSeat recordReviewVerdict withdrawReviewVerdict recordReadyCall linkDefectToPullRequest
      createAgentTask createAgentTasks setAgentTaskPriority addAgentTaskBlocker removeAgentTaskBlocker updateAgentTask assignAgentTask
      reassignAgentTask startAgentTask recordAgentTaskProgress setAgentTaskWeight setAgentTaskWaiting clearAgentTaskWaiting disposeAgentTaskFinding finishAgentTask
      cancelAgentTask releaseAgentTaskExternalId handBackAgentTask rejectAgentTask parkAgentTask cloneAgentTask makeAgentTaskReady
      acknowledgeAlarm reportExternalTasks recordAppAction acknowledgeWakes acknowledgeDeliveryBatches recordGrantUse setAssetPublicLink
      createNode createSpecNode reserveSpecCitation allocateSpecNode retireSpec renumberSpec updateSpecNode createReviewNode updateReviewNode
      createTaskNode updateTaskNode updateNode updateNodes updateNodeData updateNodeProperties createObject updateObject deleteObject
      searchReplaceInNodes searchReplaceInSpecNodes deleteNode restoreNode restoreNodeRevision moveNode planNodeMove cloneNode mergeNodes
      replaceSubtree createEdge updateEdge deleteEdge removeEdge importNode recordNodeContentValidationReport
      requestNodeSignature withdrawSigningRequest
      createComment replyToComment editComment deleteComment resolveCommentThread reopenCommentThread
      askQuestion amendQuestion withdrawQuestion createRegisterEntry updateRegisterEntry
      beginAssetUploadV2 completeAssetUpload createAssetReferenceNode
      runTask updateSession endSession recordSessionOutcome registerSessionCheckpoint takeSessionCheckpoint registerContextResetRecovery recordUsage
      createTeamChatMessage createChannelMessage markOwnTeamChatRead recordTeamWork
    `);
    const notManagementTools = Object.keys(WORKER_CREDENTIAL_SURFACE.tool).filter((t) => !pinnedTools.includes(t));
    const sorted = (names: string[]) => [...names].sort();
    expect(sorted(Object.keys(WORKER_CREDENTIAL_SURFACE.mutation))).toEqual(sorted([...pinned, ...notManagement]));
    // Every tool left is a read or write of nodes, objects, comments, questions, runs, tasks or the caller's own session.
    // A screen by name only: an App-management tool whose name matches none of these words passes it unnoticed, so a new
    // tool on the surface is sorted by reading its gate, not by this line.
    expect(notManagementTools.filter((t) => /secret|grant|_app|worker|host|member/.test(t))).toEqual(['amalit_list_apps']);
  });

  it('every query of the credential\'s surface is a manager read or is judged without the manager right (hadron-internal#190)', () => {
    const words = (text: string) => text.trim().split(/\s+/);
    // The reads whose own gate is the manager right on some path, each pinned by behaviour in this file.
    const pinnedReads = [...READS.map((x) => x.name), 'appRun', 'latestAppRun', 'automationTeamSnapshotGrants', 'automationTeamSnapshotGrant'];
    // The other reads that ask the manager right on some path. They ask it through managesApp or managesAppBatch, which
    // hold the bound: the predicate pins below cover them, and the call-site scan below holds that each passes the caller's
    // credential on, not one pin per read.
    const byPredicate = words(`
      appGrants appWorkerGrants grantSigningRequest grantSigningSelection registerRolePick previewAgentTaskMatch castWorkerPreview
      deleteWorkerPreview dueWakes installMemory resolveUrn
    `);
    // Judged by participation, the memory and task gates, an organization role or the caller's own session; where a
    // memory gate reaches the manager right, it is through an install memory's audience, which asks managesApp.
    const notManagement = words(`
      __typename __schema __type authContext authenticationStatus serverInfo me effectiveAccess effectiveAccesses node findNodes object findObjects
      globalSearch edge edges nodeBatch nodeAuthoringCheck nodeExport nodeUsage nodeRevisions nodeRevisionsPage nodeRevision
      nodeEdgeRemovals verifyNode verifyMemoryNodes nextNode renderRunNode validateMemory checkNodeSchema specBacklinksPage specDocument
      specUnresolvedReferencesPage teamSpecSchema memory memories memoryNodes memoryEdges memoryLocSegments matchPaths memoryConfig
      memoryUsageSummary usageActivity recoveryNode recoveryNodes recoveryEdges commentThreads comment question questions questionLog
      questionLogs verifyQuestion signingRequest app apps myApp appNodes appNodesPage appMemoryScope appKeyScopeCatalogue agent agents
      agentTaskList agentTaskLint agentInstructions agentProcessList agentServedBootPrompt agentRevisions skillPlan selectedSkillFilePlan
      scope scopes scopeExplain channel channels channelMessages channelMessageSearch channelReadState teamChatMessages teamChatSearch
      registerEntry registerEntries attendeeRegister registerRoleCandidates actionRegisterIndex agentTask agentTasks agentTasksPage
      agentTaskTree agentTeamEvents agentTeamEventsPage agentTaskExternalIdChanges agentTaskStallSchedule saturationAlarmWakeRoles
      externalTasksReport appRoleLists pullRequestReadiness reviewQualityReport teamHealth teamAvailability teamRoster teamWorkerLoad
      teamMetrics teamUtilization teamComposition teamStopSignals accountUsageProjection teamWorkItems worker workers heldWorkers
      teamRoles workerHistoryCounts agentTickerTemplates agentTickerSubscriptions agentModelGroups effectiveModelGroups tickers
      tickersPage ticker appTickerSettings appDeliverySettings workerWakeSettings deliveryBatches agentTeamHosts agentTeamHost
      contextReset session sessions sessionsPage sessionBootPrompt agentAssets memoryAssets assets assetDownloadUrl appRuns
      previewAutomation grant grants grantActions action
    `);
    const sorted = (names: string[]) => [...names].sort();
    expect(sorted(Object.keys(WORKER_CREDENTIAL_SURFACE.query))).toEqual(sorted([...pinnedReads, ...byPredicate, ...notManagement]));
  });
});

/**
 * hadron-internal#190 (cor:dmo:050:12, QWK A): the manager predicate itself, `managesApp` and `managesAppBatch`, holds
 * the bound, so a door that asks it is bounded without a check of its own. #7970's per-door bounds stay as well.
 */
describe('hadron-internal#190: the manager predicate asks the credential\'s owner bound', () => {
  const credentialCtx = async (session = sessionId) => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session }, select: { id: true, workerId: true } });
    return { db, userId: holder, roles: [] as string[], workerCredential: { id: credential.id, sessionId: session, workerId: credential.workerId } } as unknown as Context;
  };
  const holderCtx = () => ({ db, userId: holder, roles: ['READER'] }) as unknown as Context;
  const row = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true } });
  /** A sibling of the Team App in "home", and two person Apps: Leo's own, and Pia's with Leo an owner-role member. */
  const moreApps = async () => {
    const home = (await row(team.appId)).organizationId!;
    const sibling = await db.app.create({ data: { organizationId: home, name: 'sibling', urn: `m7970-${s}.test:sibling` } });
    const leos = await db.app.create({ data: { name: 'leo app', urn: `leo190-${s}:app`, ownerUserId: holder } });
    const pia = await personalApp(db, `pia190-${s}`);
    await db.appMember.create({ data: { appId: pia.app.id, userId: holder, role: 'owner' } });
    return { sibling: await row(sibling.id), leos: await row(leos.id), pia: { ...pia, row: await row(pia.app.id) } };
  };
  /** A credential of Leo's worker on his own person App (the row the bound reads; nothing else of the session is asked). */
  const personCredentialCtx = async (appId: string) => {
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: team.agentId, name: 'Pat', slug: 'pat', role: 'engineer', heldByUserId: holder },
    });
    const session = await db.session.create({ data: { id: generateId(), appId, agentId: team.agentId, workerId: worker.id, type: 'DEVELOPER' } as never });
    const id = (await db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId: worker.id, appId, holderUserId: holder, keyHash: createHash('sha256').update(generateId()).digest('hex'), keyPreview: 'x190',
        issuedVia: 'bind', lineageKind: 'token',
      } as never,
    })).id;
    return { db, userId: holder, roles: [] as string[], workerCredential: { id, sessionId: session.id, workerId: worker.id } } as unknown as Context;
  };

  it('managesApp and managesAppBatch: the credential manages its own App\'s owner\'s Apps only, its holder every App he manages', async () => {
    const { sibling, leos, pia } = await moreApps();
    const apps = [await row(team.appId), sibling, await row(away.appId), leos, pia.row];
    const one = async (ctx: Context) => Object.fromEntries(await Promise.all(apps.map(async (a) => [a.id, await managesApp(ctx, a, 'manage')])));
    const batch = async (ctx: Context) => Object.fromEntries(await managesAppBatch(ctx, apps, 'manage'));
    const credential = await credentialCtx();
    const expected = { [team.appId]: true, [sibling.id]: true, [away.appId]: false, [leos.id]: false, [pia.row.id]: false };
    expect(await one(credential)).toEqual(expected);
    expect(await batch(credential)).toEqual(expected);
    const all = Object.fromEntries(apps.map((a) => [a.id, true]));
    expect(await one(holderCtx())).toEqual(all);
    expect(await batch(holderCtx())).toEqual(all);
    // A credential for Leo's own person App manages that App only: not Pia's, which Leo co-owns, nor an organization's.
    const own = await personCredentialCtx(leos.id);
    const ownExpected = { [team.appId]: false, [sibling.id]: false, [away.appId]: false, [leos.id]: true, [pia.row.id]: false };
    expect(await one(own)).toEqual(ownExpected);
    expect(await batch(own)).toEqual(ownExpected);
  }, 60_000);

  it('a manager read with no bound of its own: a chat\'s served prompts answer the credential on another owner\'s App as none; the holder reads them', async () => {
    const { sibling } = await moreApps();
    const chatOf = async (appId: string) => {
      const app = await row(appId);
      const memory = await db.memory.create({
        data: { id: generateId(), organizationId: app.organizationId, urn: `m190-${generateId()}.test:chat`, name: 'chat', class: 'knowledge', visibility: 'ORGANIZATION' },
      });
      const chatId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'chats:one', name: 'chat', ownerRepo: 'r' } as never })).id;
      await db.servedPrompt.create({
        data: {
          id: generateId(), kind: 'CHAT', chatId, appId, agentId: team.agentId, pointerLevel: 'AGENT', compiledNodeId: generateId(),
          servedRevSeq: 3, provenanceRevSeq: 2, compiledContentHash: 'h',
        } as never,
      });
      return chatId;
    };
    const total = async (ctx: Context, chatId: string) => (await chatServedPromptsById(chatId, {}, ctx)).total;
    const credential = await credentialCtx();
    const awayChat = await chatOf(away.appId);
    expect(await total(credential, awayChat)).toBe(0);
    expect(await total(holderCtx(), awayChat)).toBe(1);
    // On its own App, and on a sibling App of its own App's organization, the credential reads them.
    expect(await total(credential, await chatOf(team.appId))).toBe(1);
    expect(await total(credential, await chatOf(sibling.id))).toBe(1);
  }, 60_000);

  it('a credential whose row is gone manages no App, its own included (fails closed)', async () => {
    const { sibling, leos } = await moreApps();
    const apps = [await row(team.appId), sibling, await row(away.appId), leos];
    const gone = { db, userId: holder, roles: [] as string[], workerCredential: { id: generateId(), sessionId, workerId: generateId() } } as unknown as Context;
    for (const app of apps) expect(await managesApp(gone, app, 'manage'), app.id).toBe(false);
    expect([...(await managesAppBatch(gone, apps, 'manage')).values()]).toEqual(apps.map(() => false));
  }, 60_000);

  /** The literals a manager-predicate call builds in place, in `text`, with the comment block directly above each call. */
  const MANAGER_CALL = /\b(?:managesApp|managesAppBatch|managesOnlyByPlatformRole|appsManagedOnlyByPlatformRole)\(\s*\{/g;
  function callLiterals(text: string): Array<{ literal: string; above: string }> {
    const lines = text.split('\n');
    return [...text.matchAll(MANAGER_CALL)].map((m) => {
      let depth = 0, end = m.index! + m[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '{') depth++;
        else if (text[end] === '}' && --depth === 0) break;
      }
      const line = text.slice(0, m.index!).split('\n').length; // 1-based line of the call
      // The comment block directly above the call's line: the lines up to the first one that is not a comment.
      let top = line - 1;
      while (top > 0 && /^\s*(\/\/|\/\*|\*)/.test(lines[top - 1])) top--;
      return { literal: text.slice(m.index! + m[0].length - 1, end + 1), above: lines.slice(top, line - 1).join('\n') };
    });
  }
  /** Literals that name neither the caller's credential, a spread of the caller's context, nor a stated `null`. */
  const dropsTheCredential = (text: string) => callLiterals(text).filter(({ literal }) => !literal.includes('...') && !/\bworkerCredential\b/.test(literal)).map((c) => c.literal);
  /**
   * Literals that state `workerCredential: null` with no reason: no comment inside the literal and no comment block directly above the call.
   *
   * The scan proves that a reason is PRESENT, not what it says: any comment inside the literal or directly above the
   * call satisfies it, one that does not name the credential (`// eslint-disable-next-line`) and a `//` inside a string
   * in the literal included. A reviewer reads the reason. A call nested on a line of its own in an argument list
   * (`expect(\n  await managesApp({ workerCredential: null ...`) has no comment block directly above it, so a reason
   * written above the enclosing statement is refused, not accepted: the scan fails closed there, and that is kept
   * (reading the enclosing statement would accept an unrelated comment); put the reason inside the literal.
   */
  const unexplainedNull = (text: string) =>
    callLiterals(text)
      .filter(({ literal, above }) => /\bworkerCredential:\s*null\b/.test(literal) && !/\/\/|\/\*/.test(literal) && above === '')
      .map((c) => c.literal);
  /**
   * The `judgesAnother` entries whose file no longer has an unexplained null: an allowance nothing needs (it would excuse a new one
   * unseen). A file that was deleted or renamed (ENOENT) has none, so it is listed too (#8811); any other read fault is rethrown.
   */
  const staleAllowances = (judgesAnother: Record<string, string>, read: (file: string) => string) =>
    Object.keys(judgesAnother).filter((file) => {
      let text: string;
      try {
        text = read(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        throw error;
      }
      return unexplainedNull(text).length === 0;
    });

  it('the scan\'s own rules: a null with no reason is refused, a stated reason or a spread is accepted, a dropped field is found', () => {
    const bare = 'await managesApp({ workerCredential: null, db, userId, roles }, app);';
    expect(unexplainedNull(bare)).toHaveLength(1);
    expect(unexplainedNull(`// The issuer is judged here, not the caller.\n${bare}`)).toEqual([]);
    expect(unexplainedNull('await managesApp({ workerCredential: null, // the issuer, not the caller\n db }, app);')).toEqual([]);
    expect(unexplainedNull('await managesApp({ workerCredential: ctx.workerCredential, db }, app);')).toEqual([]);
    expect(unexplainedNull(`// unrelated\nconst x = 1;\n${bare}`)).toHaveLength(1); // a comment that is not directly above does not count
    expect(dropsTheCredential('await managesApp({ db, userId }, app);')).toHaveLength(1);
    expect(dropsTheCredential('await managesApp({ ...ctx, userId }, app);')).toEqual([]);
    // Fail closed on a nested call: a reason above the enclosing statement is not directly above the call, so it is refused.
    expect(unexplainedNull(`// The issuer is judged here.\nexpect(\n  await managesApp({ workerCredential: null, db }, app),\n).toBe(true);`)).toHaveLength(1);
    expect(unexplainedNull('expect(\n  await managesApp({ workerCredential: null, // the issuer\n db }, app),\n).toBe(true);')).toEqual([]);
    // An allowance for a file that no longer has an unexplained null is found; one that still needs it is not.
    const files: Record<string, string> = { 'a.ts': 'await managesApp({ workerCredential: ctx.workerCredential, db }, app);', 'b.ts': bare };
    expect(staleAllowances({ 'a.ts': 'the caller is not judged here', 'b.ts': 'the issuer is judged here' }, (f) => files[f])).toEqual(['a.ts']);
    // #8811: a file deleted or renamed (ENOENT) is listed as stale, not thrown on; any other read fault is not swallowed.
    const read = (f: string): string => {
      if (f === 'gone.ts') throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      if (f === 'denied.ts') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return files[f];
    };
    expect(staleAllowances({ 'a.ts': 'the caller is not judged here', 'gone.ts': 'the file was deleted', 'b.ts': 'the issuer is judged here' }, read)).toEqual(['a.ts', 'gone.ts']);
    expect(() => staleAllowances({ 'denied.ts': 'unreadable' }, read)).toThrow(/EACCES/);
  });

  it('every call of the manager predicate with a context built in place keeps the caller\'s credential, or judges another person and says so', () => {
    // A context built in the call's own argument list either spreads the caller's (which carries `workerCredential`) or
    // names `workerCredential` (#8140: the field is required, so a context that judges someone other than the caller says
    // `workerCredential: null`, as the grant issuer's standing does in instructedAct.ts: the caller's own right is
    // allowsHolder on ctx). A `null` carries its reason in a comment inside the literal or in the comment block directly above the
    // call (#8224), or an entry in `judgesAnother` (file -> reason, for a site where a comment cannot sit). None is left
    // that does neither.
    const judgesAnother: Record<string, string> = {};
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory()) return e.name === 'generated' ? [] : files(path);
      return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path] : [];
    });
    const found: Record<string, string[]> = {};
    const unexplained: Record<string, string[]> = {};
    for (const file of files('src')) {
      const text = readFileSync(file, 'utf8');
      const dropped = dropsTheCredential(text);
      if (dropped.length) found[file] = dropped;
      const bare = unexplainedNull(text);
      if (bare.length && !judgesAnother[file]) unexplained[file] = bare;
    }
    expect(Object.keys(found).sort()).toEqual([]);
    expect(unexplained).toEqual({});
    for (const [file, reason] of Object.entries(judgesAnother)) expect(reason.trim().length, file).toBeGreaterThan(10);
    expect(staleAllowances(judgesAnother, (file) => readFileSync(file, 'utf8')), 'a judgesAnother entry whose file has no unexplained null any more: remove it').toEqual([]);
  });

  it('cancelAppRun as the credential on another owner\'s person App answers as for an unknown run; the holder cancels it', async () => {
    const { leos, pia } = await moreApps();
    const attempt = async (ctx: Context, ref: string) => {
      try {
        await M.cancelAppRun({}, { ref }, ctx);
        return 'OK';
      } catch (e) {
        return `${(e as { extensions?: { code?: string } }).extensions?.code}: ${(e as Error).message}`;
      }
    };
    const credential = await credentialCtx();
    for (const [appId, owner] of [[leos.id, holder], [pia.row.id, pia.user.id]] as const) {
      const run = await db.appRun.create({
        data: { id: generateId(), ownerUserId: owner, appId, agentId: pia.agent.id, triggerKind: 'MANUAL', entryNodeUrn: pia.entryUrn, status: 'RUNNING' },
      });
      expect(await attempt(credential, run.id), `credential on ${appId}`).toBe(await attempt(credential, generateId()));
      expect((await db.appRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('RUNNING');
      expect(await attempt(holderCtx(), run.id), `holder on ${appId}`).toBe('OK');
    }
  }, 60_000);
});

/**
 * hadron-internal#191 (cor:dmo:050:12): the reads that rest on the holder's read right are bounded by the
 * credential's reach too. Leo is ADMIN of "away"; his worker Ann's credential is for "home". Every read below answers for
 * an App, run or organization of "away" exactly as it answers for one that does not exist (or as a caller with no right
 * to it), while Leo's own key reads it, and the credential still reads its own App's.
 */
describe('hadron-internal#191: the run, properties and audit reads ask the credential\'s owner bound', () => {
  const graphql = async (token: string, query: string, variables: Record<string, unknown>) => {
    const r = await http('/graphql', token, { query, variables });
    return r?.errors?.length ? answer(r) : `OK ${JSON.stringify(r?.data)}`;
  };
  const mcpGetRun = async (token: string, ref: string) => {
    const init = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    });
    await init.text();
    const r = await http('/mcp', token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'amalit_get_run', arguments: { ref } } }, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
    return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
  };
  const orgOf = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId }, select: { organizationId: true } })).organizationId!;
  /** A run of an organization's App: on Leo's behalf (`userId`), so the own-run arm would admit him too, or of nobody. */
  const orgRun = async (t: Target, userId: string | null) => db.appRun.create({
    data: {
      id: generateId(), organizationId: await orgOf(t.appId), appId: t.appId, agentId: t.agentId, userId, triggerKind: 'MANUAL',
      entryNodeUrn: 'hrn:node:x:y:z', status: 'COMPLETED', data: { held: `run-of-${t.appId}-${userId ?? 'none'}` },
    },
  });
  const RUN = 'query($r:ID!){appRun(ref:$r){id data}}';
  const LATEST = 'query($a:String!){latestAppRun(appRef:$a){id data}}';
  const RUNS_OF_APP = 'query($a:ID!){appRuns(appRef:$a){total items{id data}}}';
  const RUNS_OF_ORG = 'query($o:ID!){appRuns(orgRef:$o){total items{id data}}}';
  const PROPERTIES = 'query($a:ID!){app(ref:$a){id properties propertiesRevision}}';
  const AUDIT = 'query($u:ID!,$r:ID!){effectiveAccess(user:$u,resource:$r){resourceKind canRead}}';

  it('appRun, latestAppRun and MCP amalit_get_run on an organization\'s run: as for an unknown run or App; Leo\'s key reads it', async () => {
    delete process.env.MCP_SERVING_MODE;
    for (const userId of [null, holder]) {
      const run = await orgRun(away, userId);
      const none = generateId();
      // `userId: holder` is a run on his behalf, so the own-run arm (`mayReadAppRunWithoutOrgRole`) would admit it.
      expect(await graphql(cred, RUN, { r: run.id }), `appRun, userId ${userId}`).toBe(await graphql(cred, RUN, { r: none }));
      expect(await mcpGetRun(cred, run.id), `amalit_get_run, userId ${userId}`).toBe(await mcpGetRun(cred, none));
      expect(await graphql(key, RUN, { r: run.id })).toContain(`run-of-${away.appId}`);
      expect(await mcpGetRun(key, run.id)).toContain(`run-of-${away.appId}`);
    }
    expect(await graphql(cred, LATEST, { a: away.appId })).toBe(await graphql(cred, LATEST, { a: generateId() }));
    expect(await graphql(key, LATEST, { a: away.appId })).toContain(`run-of-${away.appId}`);
    // Its own App's runs, as before.
    const own = await orgRun(team, holder);
    expect(await graphql(cred, RUN, { r: own.id })).toContain(`run-of-${team.appId}`);
    expect(await graphql(cred, LATEST, { a: team.appId })).toContain(`run-of-${team.appId}`);
    expect(await mcpGetRun(cred, own.id)).toContain(`run-of-${team.appId}`);
  }, 60_000);

  it('appRuns of an organization\'s App or of the organization: as for an unknown App; Leo\'s key lists them', async () => {
    await orgRun(away, null);
    await orgRun(team, null);
    expect(await graphql(cred, RUNS_OF_APP, { a: away.appId })).toBe(await graphql(cred, RUNS_OF_APP, { a: generateId() }));
    expect(await graphql(cred, RUNS_OF_ORG, { o: await orgOf(away.appId) })).toBe(await graphql(cred, RUNS_OF_APP, { a: generateId() }));
    expect(await graphql(key, RUNS_OF_APP, { a: away.appId })).toContain(`run-of-${away.appId}`);
    expect(await graphql(key, RUNS_OF_ORG, { o: await orgOf(away.appId) })).toContain(`run-of-${away.appId}`);
    expect(await graphql(cred, RUNS_OF_APP, { a: team.appId })).toContain(`run-of-${team.appId}`);
    expect(await graphql(cred, RUNS_OF_ORG, { o: await orgOf(team.appId) })).toContain(`run-of-${team.appId}`);
  }, 60_000);

  it('App.properties of an organization\'s App: the credential is refused as an outsider is, never served them; Leo\'s key reads them', async () => {
    for (const t of [away, team]) await db.app.update({ where: { id: t.appId }, data: { properties: { mark: `props-${t.appId}` }, propertiesRevision: 3 } });
    // The App read itself is bounded for the credential (hadron-internal#202): the answer an outsider gets on that App (a missing App, null, hadron-internal#110).
    expect(await graphql(cred, PROPERTIES, { a: away.appId })).toBe('OK {"app":null}');
    expect(await graphql(key, PROPERTIES, { a: away.appId })).toContain(`props-${away.appId}`);
    expect(await graphql(cred, PROPERTIES, { a: team.appId })).toContain(`props-${team.appId}`);
  }, 60_000);

  it('effectiveAccess on an App or organization of "away": as for an unknown resource (self) or a caller who may not audit (another user); Leo\'s key audits', async () => {
    const awayApp = (await db.app.findUniqueOrThrow({ where: { id: away.appId }, select: { urn: true } })).urn;
    const awayOrg = (await db.organization.findUniqueOrThrow({ where: { id: await orgOf(away.appId) }, select: { urn: true } })).urn;
    const teamApp = (await db.app.findUniqueOrThrow({ where: { id: team.appId }, select: { urn: true } })).urn;
    const absent = `hrn:app:m7970-${s}.test:absent`;
    // Self-audit: as for an absent resource.
    expect(await graphql(cred, AUDIT, { u: holder, r: `hrn:app:${awayApp}` })).toBe(await graphql(cred, AUDIT, { u: holder, r: absent }));
    // Auditing another user: as for a caller who may not audit (no ADMIN of the owning organization).
    const forbidden = await graphql(cred, AUDIT, { u: zoe, r: `hrn:app:${awayApp}` });
    expect(forbidden).toBe('FORBIDDEN: Forbidden');
    expect(await graphql(cred, AUDIT, { u: zoe, r: `hrn:org:${awayOrg}` })).toBe('FORBIDDEN: Forbidden');
    expect(await graphql(key, AUDIT, { u: zoe, r: `hrn:app:${awayApp}` })).toMatch(/^OK /);
    expect(await graphql(key, AUDIT, { u: zoe, r: `hrn:org:${awayOrg}` })).toMatch(/^OK /);
    expect(await graphql(key, AUDIT, { u: holder, r: `hrn:app:${awayApp}` })).toMatch(/^OK /);
    // Its own App's owner, as before.
    expect(await graphql(cred, AUDIT, { u: zoe, r: `hrn:app:${teamApp}` })).toMatch(/^OK /);
    expect(await graphql(cred, AUDIT, { u: holder, r: `hrn:app:${teamApp}` })).toMatch(/^OK /);
  }, 60_000);

  /** The credential of `session`, as the resolvers see it. */
  const credentialOf = async (session: string) => {
    const c = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session }, select: { id: true, workerId: true } });
    return { db, userId: holder, roles: [] as string[], workerCredential: { id: c.id, sessionId: session, workerId: c.workerId } } as unknown as Context;
  };
  const holderOnly = () => ({ db, userId: holder, roles: ['READER'] }) as unknown as Context;

  it('mayReadAppRunWithoutOrgRole asks the bound itself: Leo\'s own run on an App of another owner is not the credential\'s', async () => {
    const pia = await personalApp(db, `pia191-${s}`);
    await db.appMember.create({ data: { appId: pia.app.id, userId: holder, role: 'owner' } });
    const personRun = await db.appRun.create({
      data: { id: generateId(), ownerUserId: pia.user.id, appId: pia.app.id, agentId: pia.agent.id, userId: holder, triggerKind: 'MANUAL', entryNodeUrn: pia.entryUrn, status: 'COMPLETED' },
    });
    const credential = await credentialOf(sessionId);
    for (const run of [await orgRun(away, holder), personRun]) {
      expect(await mayReadAppRunWithoutOrgRole(credential, run), `credential, run of ${run.appId}`).toBe(false);
      expect(await canReadAppRun(credential, run), `credential, run of ${run.appId}`).toBe(false);
      expect(await mayReadAppRunWithoutOrgRole(holderOnly(), run), `holder, run of ${run.appId}`).toBe(true);
    }
    const own = await orgRun(team, holder);
    expect(await mayReadAppRunWithoutOrgRole(credential, own)).toBe(true);
  }, 60_000);

  it('a credential for a person\'s App still reads that person\'s runs (F6), and no run of another owner', async () => {
    const leos = await db.app.create({ data: { name: 'leo app', urn: `leo191-${s}:app`, ownerUserId: holder } });
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: leos.id, agentId: team.agentId, name: 'Pat', slug: 'pat', role: 'engineer', heldByUserId: holder },
    });
    const session = await db.session.create({ data: { id: generateId(), appId: leos.id, agentId: team.agentId, workerId: worker.id, type: 'DEVELOPER' } as never });
    const id = (await db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId: worker.id, appId: leos.id, holderUserId: holder, keyHash: createHash('sha256').update(generateId()).digest('hex'), keyPreview: 'x191',
        issuedVia: 'bind', lineageKind: 'token',
      } as never,
    })).id;
    const personCredential = { db, userId: holder, roles: [] as string[], workerCredential: { id, sessionId: session.id, workerId: worker.id } } as unknown as Context;
    const leosRun = await db.appRun.create({
      data: { id: generateId(), ownerUserId: holder, appId: leos.id, agentId: team.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:x:y:z', status: 'COMPLETED', data: { held: 'leos' } },
    });
    expect(await canReadAppRun(personCredential, leosRun)).toBe(true);
    expect(await (resolvers.Query as any).appRun({}, { ref: leosRun.id }, personCredential)).toMatchObject({ id: leosRun.id, data: { held: 'leos' } });
    // An organization's run, of either organization Leo is ADMIN of: not this credential's App's owner.
    for (const t of [team, away]) expect(await canReadAppRun(personCredential, await orgRun(t, null)), `run of ${t.appId}`).toBe(false);
  }, 60_000);

  it('appRuns on a person\'s App answers the credential as it answers Leo\'s key (it lists no person\'s App), and no run', async () => {
    const leos = await db.app.create({ data: { name: 'leo app', urn: `leo191r-${s}:app`, ownerUserId: holder } });
    await db.appRun.create({
      data: { id: generateId(), ownerUserId: holder, appId: leos.id, agentId: team.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:x:y:z', status: 'COMPLETED', data: { held: 'leos-run' } },
    });
    const asCredential = await graphql(cred, RUNS_OF_APP, { a: leos.id });
    expect(asCredential).toBe(await graphql(key, RUNS_OF_APP, { a: leos.id }));
    expect(asCredential).not.toContain('leos-run');
  }, 60_000);

  /** The credential's own row id, as `effectiveAccess` passes it. */
  const credentialId = async () => (await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId }, select: { id: true } })).id;
  const knowledgeOf = (t: string) => db.memory.findFirstOrThrow({ where: { urn: `m7970-${s}.test:${t}-k` }, select: { id: true } });
  const ownerOf = async (t: Target) => db.app.findUniqueOrThrow({ where: { id: t.appId }, select: { id: true, urn: true, organizationId: true, ownerUserId: true } });
  const agentOf = (t: Target) => db.agent.findUniqueOrThrow({ where: { id: t.agentId }, select: { id: true, urn: true, organizationId: true, ownerUserId: true } });
  const config = (data: { organizationId?: string; appId?: string; agentId?: string; hadronServerId?: string }) =>
    db.aiServiceConfig.create({ data: { name: 'c', provider: 'openai', model: 'm', ...data }, select: { id: true, hadronServerId: true, organizationId: true, appId: true, agentId: true } });

  it('credentialReachesAuditedResource: every kind answers for its owner, "home" admitted and "away" refused', async () => {
    const id = await credentialId();
    const reaches = (r: unknown) => credentialReachesAuditedResource(db, id, r as ResolvedResource);
    const home = (await ownerOf(team)).organizationId!, awayOrg = (await ownerOf(away)).organizationId!;
    for (const [t, expected] of [[team, true], [away, false]] as const) {
      const memory = await knowledgeOf(t === team ? 'team' : 'away');
      const label = t === team ? 'home' : 'away';
      expect(await reaches({ kind: 'app', app: await ownerOf(t) }), `app of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'agent', agent: await agentOf(t) }), `agent of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'memory', memory }), `memory of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'node', node: { id: generateId(), loc: 'n' }, memory }), `node of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'organization', org: { id: t === team ? home : awayOrg, urn: 'x' } }), `organization ${label}`).toBe(expected);
      expect(await reaches({ kind: 'aiServiceConfig', config: await config({ organizationId: t === team ? home : awayOrg }) }), `organization config of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'aiServiceConfig', config: await config({ appId: t.appId }) }), `App config of ${label}`).toBe(expected);
      expect(await reaches({ kind: 'aiServiceConfig', config: await config({ agentId: t.agentId }) }), `Agent config of ${label}`).toBe(expected);
    }
    // A platform-level configuration belongs to no App's owner; a user is the person, left to the gates that follow.
    expect(await reaches({ kind: 'aiServiceConfig', config: { id: generateId(), hadronServerId: generateId(), organizationId: null, appId: null, agentId: null } })).toBe(false);
    expect(await reaches({ kind: 'user', user: { id: zoe, handle: `zoe-${s}` } })).toBe(true);
  }, 60_000);

  it('effectiveAccess on an Agent, a memory and an AI service configuration of "away": refused for the credential (self and another user), answered for Leo\'s key', async () => {
    const awayOrg = (await ownerOf(away)).organizationId!, home = (await ownerOf(team)).organizationId!;
    // One Agent per organization with a URN `effectiveAccess` resolves (`<organization urn>:<slug>`; the fixture's are not).
    const agentUrn = async (t: Target) => {
      const org = await db.organization.findUniqueOrThrow({ where: { id: (await ownerOf(t)).organizationId! }, select: { id: true, urn: true } });
      const urn = `${org.urn}:aud191`;
      await db.agent.upsert({ where: { urn }, update: {}, create: { id: generateId(), organizationId: org.id, urn, name: 'aud191' } });
      return `hrn:agent:${urn}`;
    };
    const memoryUrn = (t: string) => `hrn:mem:m7970-${s}.test:${t}-k`;
    const awayConfig = (await config({ organizationId: awayOrg })).id, homeConfig = (await config({ organizationId: home })).id;
    const absentAgent = `hrn:agent:m7970-${s}:absent`, absentMemory = `hrn:mem:m7970-${s}.test:absent`;
    for (const u of [holder, zoe]) {
      // An Agent and a memory are concealed: refused as an absent one, whoever is audited.
      expect(await graphql(cred, AUDIT, { u, r: await agentUrn(away) }), `agent, user ${u}`).toBe(await graphql(cred, AUDIT, { u, r: absentAgent }));
      expect(await graphql(cred, AUDIT, { u, r: memoryUrn('away') }), `memory, user ${u}`).toBe(await graphql(cred, AUDIT, { u, r: absentMemory }));
      expect(await graphql(key, AUDIT, { u, r: await agentUrn(away) })).toMatch(/^OK /);
      expect(await graphql(key, AUDIT, { u, r: memoryUrn('away') })).toMatch(/^OK /);
      expect(await graphql(cred, AUDIT, { u, r: await agentUrn(team) })).toMatch(/^OK /);
      expect(await graphql(cred, AUDIT, { u, r: memoryUrn('team') })).toMatch(/^OK /);
      expect(await graphql(key, AUDIT, { u, r: awayConfig })).toMatch(/^OK /);
      expect(await graphql(cred, AUDIT, { u, r: homeConfig })).toMatch(/^OK /);
    }
    // A configuration: as an absent resource on a self-audit, FORBIDDEN on an audit of another user.
    expect(await graphql(cred, AUDIT, { u: holder, r: awayConfig })).toBe(await graphql(cred, AUDIT, { u: holder, r: generateId() }));
    expect(await graphql(cred, AUDIT, { u: zoe, r: awayConfig })).toBe('FORBIDDEN: Forbidden');
  }, 60_000);
});
