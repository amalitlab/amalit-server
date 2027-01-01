/**
 * #6153: `core`'s register of memory access rules (`src/modules/core/needs.ts`, "Who may read or write a memory"), with
 * the filler a server has (`platform`'s record, `src/composition/hooks.ts`), with none, and with the record a server
 * composed without `platform` would provide (`src/composition/memoryOnlyAccessRules.ts`).
 *
 * Holds: `platform` fills the slot, in production and in the test setup with the same record; every rule is present
 * with its declared kind, operations and effect (and the one fence, `writeAuthorityLocks`, with no key); the slot is
 * required, so a composition that fills nothing does not start and every gate function that reaches a rule throws; a
 * process that never loaded the composition is refused; the gate asks each rule with the client it holds (a
 * transaction's, inside one), obeys its answer (each App rule of S4 and each rule of the callers with no user of S5 at
 * each of its places, a no from one member taking away only what that member admitted; the system record's rule of S6,
 * which replaces, at both its places, its no never falling through to a later check), and lets what it throws reach the
 * caller unchanged; and the memory-only record answers as it states.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { coreNeeds, type MemoryAccessRules } from '../../modules/core/needs.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import {
  canReadMemory, canWriteToMemory, explainWriteRefusal, filterReadableMemoryIds, getMemoryAccess,
  getAccessibleMemoryIds as mcpAccessibleMemoryIds,
} from '../../modules/core/mcp/access-control.js';
import {
  agentRowReadable, canReadApp, canReadMemoryRecord, filterReadableMemoryRecords, getAccessibleMemoryIds, nodeBranchScopes, requireAppRead, requireMemoryManageAccess, requireMemoryWriteAccess,
  withoutRequestCaches, type Context, type ContextBase,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { newWarningScope, taskMemoryCoversTargetReaders } from '../../modules/core/api/graphql/schema/resolvers.memoryConfigWarnings.js';
import { mcpBranchPrefixesFor, mcpNodeBranchScopes } from '../../modules/core/mcp/branchRead.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/test/grantFixtures3668.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { requireMemoryDeleteAccess } from '../../modules/core/api/graphql/schema/resolvers.memoryDeleteAccess.js';
import { concealWriteBeyondRead, INSTALL_CONCEALED } from '../../modules/core/api/graphql/schema/installConcealment.js';
import { deleteMemoryInTx } from '../../modules/core/api/graphql/schema/memoryDelete.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { canReadScope } from '../../modules/core/lib/scopes.js';
import { getOrgReadableMemoryIds } from '../../modules/core/lib/auth/orgReadableMemory.js';
import { platformAccessRules, platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { MEMORY_ONLY_ACCESS_RULES, memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `coreaccess6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
let restore: (() => void) | null = null;
let run: AuthContext;

const userAuth = (id: string, roles: string[] = ['READER']) => ({ userId: id, roles, clientId: `user:${id}` }) as AuthContext;
const ctxOf = (auth: AuthContext, extra: Partial<Context> = {}) => ({ db, ...auth, ...extra }) as unknown as Context;
const admin = () => userAuth(w.admin!);
const padmin = () => userAuth(w.padmin!, ['ADMIN']);
const selected = () => ({ ...userAuth(w.owner!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
/** The App's participant (an org contributor): reads the installed row, manages nothing. */
const participant = () => userAuth(w.owner!);
/** The organization's admin, under the App's selection: the App-keyed branch of the GraphQL write gate. */
const adminInApp = () => ({ ...userAuth(w.admin!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
const preflight = { installWritePreflight: true } as Partial<Context>;
/** A member of the organization's App and of the person-owned App (no organization role): holds the person-owned App's working memory. */
const member = () => userAuth(w.member!);
/** The organization's App's own key: reaches what the App reaches, and takes part in nothing (no person). */
const appKey = () => ({ appId: w.app!, apiKeyId: generateId(), clientId: `app:${w.app}` }) as AuthContext;
const fullRow = (name: string) => db.memory.findUniqueOrThrow({ where: { id: w[name]! } });
// The callers with no user (#6153 S5).
/** The organization's App's key bound to a session of its Agent (an App and a session, no user). */
const bound = () => ({ appId: w.app!, sessionId: w.session!, clientId: `app:${w.app}` }) as AuthContext;
/** #1880 (S4): a worker session's credential of `userId` (the holder). The rule narrows after the holder's gates, except at the record gate and the write and manage gates' entry, where it is asked first. */
const credOf = (userId: string) =>
  ({ ...userAuth(userId), roles: [], appId: w.app!, sessionId: w.session!, workerCredential: { id: 'credential', sessionId: w.session!, workerId: 'worker' } }) as AuthContext;
/** The organization's App as the App read gate takes it. */
const appOf = () => db.app.findUniqueOrThrow({ where: { id: w.app! }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
const agentOf = () => db.agent.findUniqueOrThrow({ where: { id: w.agent! }, select: { id: true, visibility: true, organizationId: true, ownerUserId: true } });
/** A run of the organization's App with no user: holds the App's read grants and its write grant. */
let userless: AuthContext;
/** The key of solo's App (a person's App): reads solo's personal memory by the personal App key rule. */
const soloKey = () => ({ appId: w.soloApp!, appKeyId: w.soloAppKey!, clientId: `app:${w.soloApp}` }) as AuthContext;
/** The node a userless run's write names: under its App's write grant's prefix `w`. */
const DEST = { loc: 'w:x', verb: 'create' } as const;
const listedAll = async (ctx: ContextBase) =>
  (await Q.memories!({}, { filter: { memoryClasses: ['knowledge', 'group', 'personal', 'private', 'app', 'system'] }, limit: 100 }, ctx)).items.map((m) => m.id);
const Q = resolvers.Query as unknown as Record<string, (...args: unknown[]) => Promise<{ items: Array<{ id: string }> }>>;
const listed = async (ctx: ContextBase) => (await Q.memories!({}, { filter: { memoryClasses: ['system'] }, limit: 100 }, ctx)).items.map((m) => m.id);
const installRow = () => db.memory.findUniqueOrThrow({ where: { id: w.install! } });
const written = () => ({ id: generateId(), memoryId: w.install!, loc: 'x', name: 'title', content: 'secret' });
const allowed = async (p: Promise<unknown>) => { try { await p; return true; } catch { return false; } };
// The system record (#6153 S6).
/** The App's participant through their own session: the record gate's first place for an install memory. */
const participantSession = () => ({ ...userAuth(w.owner!), sessionId: w.session! }) as AuthContext;
const recordOf = async (auth: AuthContext, name: string, extra: Partial<Context> = {}) => canReadMemoryRecord(ctxOf(auth, extra), await fullRow(name));
const recordListOf = async (auth: AuthContext, names: string[]) =>
  (await filterReadableMemoryRecords(ctxOf(auth), await Promise.all(names.map(fullRow)))).map((r) => r.id);
/** The warning's grant check: k:granted (a live read grant names it), against a task memory of the same organization. */
const coversGranted = (c: typeof db = db) => taskMemoryCoversTargetReaders(c, newWarningScope(), w['k:granted']!, w['k:branch']!);

async function mem(name: string, data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, name, urn: `${tag}-o:${name}`, ...data } as never });
  w[name] = id;
  return id;
}

/** Every gate function that reaches a rule, each called so that it does, by the rule and the place it is asked. */
const GATE_CALLS: Array<[string, () => Promise<unknown>]> = [
  ['definitionManagers.manages, MCP canWriteToMemory, an org-owned definition', () => canWriteToMemory(db, admin(), w['sys:org']!)],
  ['definitionManagers.manages, MCP canWriteToMemory, a person-owned definition', () => canWriteToMemory(db, padmin(), w['sys:solo']!)],
  ['definitionManagers.manages, GraphQL requireMemoryWriteAccess, an org-owned definition', () => requireMemoryWriteAccess(ctxOf(admin()), w['sys:org']!)],
  ['definitionManagers.manages, GraphQL requireMemoryWriteAccess, a person-owned definition', () => requireMemoryWriteAccess(ctxOf(padmin()), w['sys:solo']!)],
  ['definitionManagers.liveAgentDefinitionMemoryIds, MCP canReadMemory, a platform admin on an org-owned definition', () => canReadMemory(db, padmin(), w['sys:org']!)],
  ['definitionManagers.liveAgentDefinitionMemoryIds, MCP canWriteToMemory, a platform admin on an org-owned definition', () => canWriteToMemory(db, padmin(), w['sys:org']!)],
  ['definitionManagers.liveAgentDefinitionMemoryIds, GraphQL requireMemoryWriteAccess, a platform admin on an org-owned definition', () => requireMemoryWriteAccess(ctxOf(padmin()), w['sys:org']!)],
  ['definitionManagers.managed, getOrgReadableMemoryIds', () => getOrgReadableMemoryIds(db, w.admin!)],
  ['definitionManagers.managed, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(admin()), w['sys:org']!)],
  ['strictOwnerHold.legacyRowHeld, MCP canWriteToMemory', () => canWriteToMemory(db, run, w.legacy!)],
  ['strictOwnerHold.legacyRowHeld, MCP canReadMemory', () => canReadMemory(db, run, w.legacy!)],
  ['strictOwnerHold.ownerHolds, MCP canWriteToMemory', () => canWriteToMemory(db, run, w['in-app']!)],
  ['strictOwnerHold.ownerHolds, MCP canReadMemory', () => canReadMemory(db, run, w['in-app']!)],
  ['strictOwnerHold.batch, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, run, [w.legacy!])],
  ['memberHolding.licensed, MCP canWriteToMemory', () => canWriteToMemory(db, run, w.holding!)],
  ['memberHolding.licensed, MCP canReadMemory', () => canReadMemory(db, run, w.holding!)],
  ['installedRow.audience, MCP canReadMemory', () => canReadMemory(db, participant(), w.install!)],
  ['installedRow.readable, MCP getMemoryAccess', () => getMemoryAccess(db, participant())],
  ['installedRow.readable, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(participant()), w.install!)],
  ['installedRow.fencedAudience, GraphQL requireMemoryWriteAccess, the user branch', () => requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!)],
  ['installedRow.fencedAudience, GraphQL requireMemoryWriteAccess, the App-keyed branch', () => requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!)],
  ['installedRow.fencedAudience, requireMemoryDeleteAccess', async () => requireMemoryDeleteAccess(ctxOf(admin()), await installRow())],
  ['installedRow.listable, Query.memories', () => Q.memories!({}, { filter: { memoryClasses: ['system'] }, limit: 100 }, ctxOf(admin()))],
  ['installedRow.audience, concealWriteBeyondRead', () => concealWriteBeyondRead(ctxOf(participant()), written())],
  ['appIdReach.reach, MCP getMemoryAccess', () => getMemoryAccess(db, appKey())],
  ['appIdReach.reach, GraphQL getAccessibleMemoryIds (appDerivedMemoryIds)', () => getAccessibleMemoryIds(ctxOf(member()), w.team!)],
  ['appIdReach.participatingAppIds, MCP canWriteToMemory, an app row', () => canWriteToMemory(db, participant(), w.team!)],
  ['appIdReach.participatingAppIds, explainWriteRefusal', () => explainWriteRefusal(db, participant(), w.install!)],
  ['personOwnedAppIdMembers.isMember, MCP canWriteToMemory', () => canWriteToMemory(db, member(), w['team:solo']!)],
  ['personOwnedAppIdMembers.isMember, MCP canReadMemory', () => canReadMemory(db, member(), w['team:solo']!)],
  ['personOwnedAppIdMembers.members, MCP getMemoryAccess', () => getMemoryAccess(db, member())],
  ['workingMemoryReach.reach, MCP canWriteToMemory, a person-owned working memory', () => canWriteToMemory(db, member(), w['work:solo']!)],
  ['workingMemoryReach.reach, MCP canWriteToMemory, an organization\'s working memory', () => canWriteToMemory(db, participant(), w['work:org']!)],
  ['workingMemoryReach.reach, MCP canReadMemory', () => canReadMemory(db, member(), w['work:solo']!)],
  ['workingMemoryReach.reach, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, member(), [w['work:solo']!])],
  ['workingMemoryReach.reach, GraphQL getAccessibleMemoryIds, a platform administrator', () => getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)],
  ['appIdMemberRecord.memberApp, GraphQL canReadMemoryRecord', async () => canReadMemoryRecord(ctxOf(member()), await fullRow('k:app'))],
  ['appIdReach.keyListing, Query.memories, an App key', () => listedAll(ctxOf(appKey()))],
  ['boundSessionReach.reach, MCP getMemoryAccess', () => getMemoryAccess(db, bound())],
  ['boundSessionReach.writes, MCP canWriteToMemory', () => canWriteToMemory(db, bound(), w['mem:session']!)],
  ['boundSessionReach.ids, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(bound()), w['mem:session']!)],
  ['sessionCredentialReach.allows, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(credOf(w.member!)), w.team!)],
  ['sessionCredentialReach.allows, GraphQL canReadMemoryRecord (first)', async () => canReadMemoryRecord(ctxOf(credOf(w.member!)), await fullRow('k:app'))],
  ['sessionCredentialReach.allows, GraphQL filterReadableMemoryRecords (once for the list)', async () => filterReadableMemoryRecords(ctxOf(credOf(w.member!)), [await fullRow('k:app'), await fullRow('team')])],
  ['sessionCredentialReach.allows, Query.memories', () => Q.memories!({}, { limit: 100 }, ctxOf(credOf(w.member!)))],
  ['sessionCredentialReach.allows, MCP getMemoryAccess', () => getMemoryAccess(db, credOf(w.member!))],
  ['sessionCredentialReach.allows, MCP canReadMemory', () => canReadMemory(db, credOf(w.member!), w.team!)],
  ['sessionCredentialReach.allows, MCP canWriteToMemory', () => canWriteToMemory(db, credOf(w.owner!), w.team!)],
  ['sessionCredentialReach.allows, GraphQL requireMemoryWriteAccess (entry, before the install memory\'s own audience)', () => requireMemoryWriteAccess(ctxOf(credOf(w.owner!)), w.install!)],
  ['sessionCredentialReach.allows, GraphQL requireMemoryManageAccess (entry)', async () => requireMemoryManageAccess(ctxOf(credOf(w.owner!)), await fullRow('team'))],
  // hadron-internal#202: the App read gate, after the holder's arms (the App's member is admitted by them).
  ['sessionCredentialReach.appsReached, GraphQL requireAppRead', async () => requireAppRead(ctxOf(credOf(w.member!)), await appOf())],
  ['sessionCredentialReach.appsReached, GraphQL canReadApp', async () => canReadApp(ctxOf(credOf(w.member!)), await appOf())],
  // hadron-internal#203: the Agent read predicate, after its READER arm (the organization's CONTRIBUTOR is admitted by it).
  ['sessionCredentialReach.agentsReached, agentRowReadable', async () => agentRowReadable(ctxOf(credOf(w.owner!)), await agentOf())],
  // hadron-internal#213: the organization arm of the scope reads, bounded by the credential's App owner.
  ['sessionCredentialReach.organizationReached, canReadScope', async () => canReadScope(ctxOf(credOf(w.owner!)), { organizationId: (await appOf()).organizationId, appId: null, agentId: null } as never)],
  ['readGrantReach.reach, MCP canReadMemory', () => canReadMemory(db, userless, w['k:granted']!)],
  ['readGrantReach.reach, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, userless, [w['k:granted']!])],
  ['readGrantReach.reach, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(userless), w['k:granted']!)],
  ['readGrantReach.reach, Query.memories', () => listedAll(ctxOf(userless))],
  ['readGrantReach.reachDetail, GraphQL nodeBranchScopes', () => nodeBranchScopes(ctxOf(userless))],
  ['readGrantReach.reachDetail, MCP mcpNodeBranchScopes', () => mcpNodeBranchScopes(db, userless)],
  ['readGrantReach.reachDetail, MCP mcpBranchPrefixesFor (readProjection\'s branch read)', () => mcpBranchPrefixesFor(db, userless, w['k:branch']!)],
  ['runWriteGrant.admits, MCP canWriteToMemory with a destination', () => canWriteToMemory(db, userless, w.team!, { destination: DEST })],
  ['ownAppIdMemory.mayBe, MCP canReadMemory', () => canReadMemory(db, appKey(), w.team!)],
  ['ownAppIdMemory.mayBe, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, appKey(), [w.team!])],
  ['personalKeyReach.reach, MCP canReadMemory', () => canReadMemory(db, soloKey(), w['p:solo']!)],
  ['personalKeyReach.reach, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, soloKey(), [w['p:solo']!])],
  ['personalKeyReach.reach, MCP getAccessibleMemoryIds', () => mcpAccessibleMemoryIds(db, soloKey())],
  ['personalKeyReach.reach, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(soloKey()), w['p:solo']!)],
  ['personalKeyReach.reach, GraphQL canReadMemoryRecord', async () => canReadMemoryRecord(ctxOf(soloKey()), await fullRow('p:solo'))],
  ['systemRecordAudience.opens, GraphQL canReadMemoryRecord, a person with no session', () => recordOf(padmin(), 'sys:org')],
  ['systemRecordAudience.opens, GraphQL canReadMemoryRecord, a person\'s own session on an install memory', () => recordOf(participantSession(), 'install')],
  ['systemRecordAudience.batch, filterReadableMemoryRecords', () => recordListOf(padmin(), ['sys:org'])],
  ['readGrantReach.reachesAnyone, taskMemoryCoversTargetReaders (the task-visibility warning)', () => coversGranted()],
  ['writeAuthorityLocks.first, deleteMemoryInTx', () => db.$transaction((tx) => deleteMemoryInTx(tx, ctxOf(admin()), w.install!, async () => {}), { timeout: 60_000 })],
];

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const name of ['owner', 'admin', 'padmin', 'solo', 'member']) {
    const row = await db.user.create({ data: { handle: `${tag}-${name}`, email: `${tag}-${name}@example.test`, roles: name === 'padmin' ? ['ADMIN'] : ['READER'] } });
    w[name] = row.id;
  }
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.owner!, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.admin!, role: 'ADMIN' } });
  const sysOrg = await mem('sys:org', { class: 'system', organizationId: org.id });
  const sysSolo = await mem('sys:solo', { class: 'system', ownerUserId: w.solo });
  w.agent = (await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${tag}-o:a`, organizationId: org.id, systemMemoryId: sysOrg } })).id;
  w.agentSolo = (await db.agent.create({ data: { id: generateId(), name: 's', urn: `${tag}-o:s`, ownerUserId: w.solo, systemMemoryId: sysSolo } })).id;
  w.app = (await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}-o:app`, organizationId: org.id } })).id;
  await db.appAgent.create({ data: { appId: w.app, agentId: w.agent } });
  await db.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agent, activatedAt: new Date() } });
  await mem('legacy', { class: 'personal', userId: w.owner, organizationId: org.id, userMemoryOfAgentId: w.agent });
  await mem('holding', { class: 'personal', userId: w.owner, organizationId: org.id, appId: w.app, userMemoryOfAgentId: w.agent, appMemberHolding: true });
  await mem('in-app', { class: 'personal', userId: w.owner, organizationId: org.id, appId: w.app, userMemoryOfAgentId: w.agent });
  // The App's install memory of its Agent: read by its participants, written (fenced) and deleted by its managers.
  await mem('install', { class: 'system', appId: w.app, installOfAgentId: w.agent, isInstallMemory: true, organizationId: org.id });
  run = runAuthContext({ id: generateId(), appId: w.app, userId: w.owner!, organizationId: org.id });
  // The App rules (#6153 S4): the organization's App's team space, knowledge and working memory (held by its participant),
  // and a person-owned App (solo's) with a member, its team space and its working memory (held by the member).
  await db.appMember.create({ data: { appId: w.app, userId: w.member!, role: 'member' } });
  await mem('team', { class: 'app', organizationId: org.id, appId: w.app });
  // Knowledge made in the App: its record opens to the App's member by the member row (the fast path), its content does not.
  await mem('k:app', { class: 'knowledge', organizationId: org.id, appId: w.app });
  await mem('work:org', { class: 'app', organizationId: org.id, appId: w.app });
  w.soloApp = (await db.app.create({ data: { id: generateId(), name: `${tag}-solo-app`, urn: `${tag}-o:solo-app`, ownerUserId: w.solo } })).id;
  await db.appMember.create({ data: { appId: w.soloApp, userId: w.member!, role: 'member' } });
  await mem('team:solo', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  await mem('work:solo', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  // A working memory of the person-owned App held by the platform administrator: its GraphQL set (the platform-administrator
  // branch leaves another person's rows out of its listing) reaches it through the working-memory rule alone.
  await mem('work:padmin', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.app, agentId: w.agent, name: 'wo', slug: `${tag}-wo`, memoryId: w['work:org'], heldByUserId: w.owner, heldAt: new Date(),
  } });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.soloApp, agentId: w.agentSolo, name: 'ws', slug: `${tag}-ws`, memoryId: w['work:solo'], heldByUserId: w.member, heldAt: new Date(),
  } });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.soloApp, agentId: w.agentSolo, name: 'wp', slug: `${tag}-wp`, memoryId: w['work:padmin'], heldByUserId: w.padmin, heldAt: new Date(),
  } });
  // The callers with no user (#6153 S5). A session of the organization's App bound to its own session memory (the owner's,
  // who holds the Agent's subscription); a knowledge memory of the Agent's (an item the App key lists).
  await mem('mem:session', { class: 'app', organizationId: org.id, appId: w.app, userMemoryOfAgentId: w.agent });
  w.session = (await db.session.create({ data: { id: generateId(), appId: w.app!, agentId: w.agent!, userId: w.owner!, memoryId: w['mem:session']! } })).id;
  // PUBLIC: what an Agent's item gives a credential-only principal (#1376).
  await mem('k:item', { class: 'knowledge', visibility: 'PUBLIC', organizationId: org.id });
  await db.agentMemoryItem.create({ data: { agentId: w.agent, memoryId: w['k:item']!, role: 'read' } as never });
  // The App's signed grants (#5321, #5412, #5404): read the whole of k:granted, read k:branch under the branch `b`, and write
  // the team space under the prefix `w` (each signed by the organization's admin).
  await upsertPlatformActions(db);
  await mem('k:granted', { class: 'knowledge', organizationId: org.id });
  await mem('k:branch', { class: 'knowledge', organizationId: org.id });
  const grantWorld = { appId: w.app, userId: w.admin } as World;
  const grant = (action: string, values: Record<string, unknown>) => insertGrantUnguarded(grantWorld, {
    user_id: null, grantee_app_id: w.app, issuer_user_id: w.admin, action, action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: w.admin,
  } as never);
  await grant('memory.read', { memory: w['k:granted'] });
  await grant('memory.read', { memory: w['k:branch'], branch: 'b' });
  await grant('memory.write', { memory: w.team, prefix: 'w' });
  // A knowledge memory solo owns, whose whole read solo signed to the App: the record gate's grant ask (`readGrantReach.reach`,
  // the point form) is reached only for a user-owned row.
  await mem('k:solo-granted', { class: 'knowledge', ownerUserId: w.solo });
  await insertGrantUnguarded({ appId: w.app, userId: w.solo } as World, {
    user_id: null, grantee_app_id: w.app, issuer_user_id: w.solo, action: 'memory.read', action_values: { memory: w['k:solo-granted'] },
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: w.solo,
  } as never);
  userless = runAuthContext({ id: generateId(), appId: w.app!, userId: null, organizationId: org.id });
  // solo's App's key and solo's personal memory, free-standing.
  w.soloAppKey = generateId();
  await mem('p:solo', { class: 'personal', userId: w.solo, ownerUserId: w.solo });
});

afterEach(() => { restore?.(); restore = null; });

afterAll(async () => {
  // Grants are append-only (a trigger refuses the delete): the run's own database clone goes with them.
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER USER');
    await tx.$executeRawUnsafe('DELETE FROM grants WHERE app_id = $1', w.app!);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER USER');
  });
  await db.session.deleteMany({ where: { appId: w.app } });
  await db.agentMemoryItem.deleteMany({ where: { agentId: w.agent } });
  await db.worker.deleteMany({ where: { appId: { in: [w.app!, w.soloApp!] } } });
  await db.appMember.deleteMany({ where: { appId: { in: [w.app!, w.soloApp!] } } });
  await db.agentSubscription.deleteMany({ where: { userId: w.owner } });
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.appAgent.deleteMany({ where: { appId: w.app } });
  await db.app.deleteMany({ where: { id: { in: [w.app!, w.soloApp!] } } });
  await db.agent.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

/** The rules' keys as data: what every record that fills the slot states. */
const KEYS = {
  definitionManagers: { kind: 'system-row', operation: ['write', 'read', 'record'], effect: 'widens' },
  strictOwnerHold: { kind: 'strict-owner-row', operation: ['read', 'write'], effect: 'narrows' },
  memberHolding: { kind: 'member-holding-row', operation: ['read', 'write'], effect: 'replaces' },
  installedRow: { kind: 'installed-row', operation: ['read', 'write', 'delete', 'list'], effect: 'replaces' },
  appIdReach: { kind: 'any-row', operation: ['read', 'write', 'list', 'record'], effect: 'widens' },
  workingMemoryReach: { kind: 'app-row', operation: ['read', 'write', 'list', 'record'], effect: 'widens' },
  personOwnedAppIdMembers: { kind: 'app-row', operation: ['read', 'write'], effect: 'widens' },
  appIdMemberRecord: { kind: 'any-row', operation: ['record'], effect: 'widens' },
  boundSessionReach: { kind: 'any-row', operation: ['read', 'write', 'list', 'record'], effect: 'replaces' },
  sessionCredentialReach: { kind: 'any-row', operation: ['read', 'write', 'list', 'record'], effect: 'narrows' },
  readGrantReach: { kind: 'any-row', operation: ['read', 'list', 'record'], effect: 'widens' },
  runWriteGrant: { kind: 'any-row', operation: ['write'], effect: 'widens' },
  ownAppIdMemory: { kind: 'app-row', operation: ['read', 'list'], effect: 'widens' },
  personalKeyReach: { kind: 'strict-owner-row', operation: ['read', 'list', 'record'], effect: 'widens' },
  systemRecordAudience: { kind: 'system-row', operation: ['record'], effect: 'replaces' },
};
const MEMBERS = {
  definitionManagers: ['manages', 'managed', 'liveAgentDefinitionMemoryIds'],
  strictOwnerHold: ['legacyRowHeld', 'ownerHolds', 'batch'],
  memberHolding: ['licensed'],
  installedRow: ['audience', 'fencedAudience', 'readable', 'listable'],
  appIdReach: ['reach', 'participatingAppIds', 'keyListing'],
  workingMemoryReach: ['reach', 'managesRecord'],
  personOwnedAppIdMembers: ['isMember', 'members'],
  appIdMemberRecord: ['memberApp'],
  boundSessionReach: ['ids', 'reach', 'writes'],
  sessionCredentialReach: ['appliesTo', 'allows', 'appsReached', 'agentsReached', 'organizationReached'],
  readGrantReach: ['reach', 'reachDetail', 'reachesAnyone'],
  runWriteGrant: ['admits'],
  ownAppIdMemory: ['mayBe', 'reach'],
  personalKeyReach: ['reach'],
  systemRecordAudience: ['opens', 'batch'],
  writeAuthorityLocks: ['first', 'allFirst', 'definition', 'anchors'],
};
/** The keys of the record's rules; the one fence (`writeAuthorityLocks`) is no rule and states none. */
const keysOf = (rules: MemoryAccessRules) => Object.fromEntries(Object.entries(rules).filter(([, rule]) => 'kind' in rule).map(([name, rule]) => {
  const { kind, operation, effect } = rule as { kind: string; operation: readonly string[]; effect: string };
  return [name, { kind, operation, effect }];
}));
const membersOf = (rules: MemoryAccessRules) => Object.fromEntries(Object.entries(rules).map(([name, rule]) =>
  [name, Object.entries(rule).filter(([, v]) => typeof v === 'function').map(([k]) => k)]));

describe('who fills the access rules', () => {
  it('`platform`, one module: a second is refused, so load order never decides who answers', () => {
    expect(coreNeeds.providers().memoryAccessRules).toEqual(['platform']);
    expect(() => coreNeeds.provide('memoryAccessRules', 'another', memoryOnlyAccessRules)).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers().memoryAccessRules).toEqual(['platform']);
  });

  it('the test setup fills what the composition fills: the same record, which states every rule with its key', () => {
    const fromSetup = coreNeeds.use('memoryAccessRules');
    expect(fromSetup).toBe(platformAccessRules);
    expect(fromSetup()).toBe(platformMemoryAccessRules);
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    expect(coreNeeds.use('memoryAccessRules')).toBe(platformAccessRules);
    expect(keysOf(platformMemoryAccessRules)).toEqual(KEYS);
    expect(membersOf(platformMemoryAccessRules)).toEqual(MEMBERS);
    expect(Object.keys(platformMemoryAccessRules.writeAuthorityLocks)).toEqual(MEMBERS.writeAuthorityLocks);
  });

  it('the memory-only record states the same rules with the same keys', () => {
    expect(memoryOnlyAccessRules()).toBe(MEMORY_ONLY_ACCESS_RULES);
    expect(keysOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(KEYS);
    expect(membersOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(MEMBERS);
    expect(Object.keys(MEMORY_ONLY_ACCESS_RULES.writeAuthorityLocks)).toEqual(MEMBERS.writeAuthorityLocks);
  });
});

describe('with nothing filling the slot', () => {
  it('does not start: the start check names the slot', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('core.memoryAccessRules');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it.each(GATE_CALLS)('refuses at %s', async (_where, call) => {
    restore = coreNeeds.clearForTests();
    await expect(call()).rejects.toThrow(expect.objectContaining({ name: 'NeedsUnfilledError', slots: ['core.memoryAccessRules'] }));
  });
});

describe('a process that did not load the composition', () => {
  it('is refused: the slot under its own name, a gate function by the first read it makes', async () => {
    restore = uncomposeNeedsForTests();
    expect(() => coreNeeds.use('memoryAccessRules')).toThrow(expect.objectContaining({ name: 'NeedsNotComposedError', slot: 'core.memoryAccessRules' }));
    for (const [, call] of GATE_CALLS) await expect(call()).rejects.toBeInstanceOf(NeedsNotComposedError);
  });
});

describe('the gate asks each rule with its own client, obeys the answer and passes a fault through', () => {
  /** `platform`'s record, recording the client each ask carried. */
  function spying(clients: unknown[]): MemoryAccessRules {
    const p = platformMemoryAccessRules;
    return {
      definitionManagers: {
        ...p.definitionManagers,
        manages: (ask) => { clients.push(ask.db); return p.definitionManagers.manages(ask); },
        managed: (ask) => { clients.push(ask.db); return p.definitionManagers.managed(ask); },
        liveAgentDefinitionMemoryIds: (ask) => { clients.push(ask.db); return p.definitionManagers.liveAgentDefinitionMemoryIds(ask); },
      },
      strictOwnerHold: {
        ...p.strictOwnerHold,
        legacyRowHeld: (ask) => { clients.push(ask.db); return p.strictOwnerHold.legacyRowHeld(ask); },
        ownerHolds: (ask) => { clients.push(ask.db); return p.strictOwnerHold.ownerHolds(ask); },
        batch: (ask) => { clients.push(ask.db); return p.strictOwnerHold.batch(ask); },
      },
      memberHolding: {
        ...p.memberHolding,
        licensed: (ask) => { clients.push(ask.db); return p.memberHolding.licensed(ask); },
      },
      installedRow: {
        ...p.installedRow,
        audience: (ask) => { clients.push(ask.db); return p.installedRow.audience(ask); },
        fencedAudience: (ask) => { clients.push(ask.ctx.db); return p.installedRow.fencedAudience(ask); },
        readable: (ask) => { clients.push(ask.db); return p.installedRow.readable(ask); },
        listable: (ask) => { clients.push(ask.db); return p.installedRow.listable(ask); },
      },
      appIdReach: {
        ...p.appIdReach,
        reach: (ask) => { clients.push(ask.db); return p.appIdReach.reach(ask); },
        participatingAppIds: (ask) => { clients.push(ask.db); return p.appIdReach.participatingAppIds(ask); },
        keyListing: (ask) => { clients.push(ask.db); return p.appIdReach.keyListing(ask); },
      },
      workingMemoryReach: {
        ...p.workingMemoryReach,
        reach: (ask) => { clients.push(ask.db); return p.workingMemoryReach.reach(ask); },
      },
      personOwnedAppIdMembers: {
        ...p.personOwnedAppIdMembers,
        isMember: (ask) => { clients.push(ask.db); return p.personOwnedAppIdMembers.isMember(ask); },
        members: (ask) => { clients.push(ask.db); return p.personOwnedAppIdMembers.members(ask); },
      },
      appIdMemberRecord: {
        ...p.appIdMemberRecord,
        memberApp: (ask) => { clients.push(ask.db); return p.appIdMemberRecord.memberApp(ask); },
      },
      sessionCredentialReach: {
        ...p.sessionCredentialReach,
        allows: (ask) => { clients.push(ask.db); return p.sessionCredentialReach.allows(ask); },
        appsReached: (ask) => { clients.push(ask.db); return p.sessionCredentialReach.appsReached(ask); },
        agentsReached: (ask) => { clients.push(ask.db); return p.sessionCredentialReach.agentsReached(ask); },
        organizationReached: (ask) => { clients.push(ask.db); return p.sessionCredentialReach.organizationReached(ask); },
      },
      boundSessionReach: {
        ...p.boundSessionReach,
        ids: (ask) => { clients.push(ask.db); return p.boundSessionReach.ids(ask); },
        reach: (ask) => { clients.push(ask.db); return p.boundSessionReach.reach(ask); },
        writes: (ask) => { clients.push(ask.db); return p.boundSessionReach.writes(ask); },
      },
      readGrantReach: {
        ...p.readGrantReach,
        reach: (ask) => { clients.push(ask.db); return p.readGrantReach.reach(ask); },
        reachDetail: (ask) => { clients.push(ask.db); return p.readGrantReach.reachDetail(ask); },
        reachesAnyone: (ask) => { clients.push(ask.db); return p.readGrantReach.reachesAnyone(ask); },
      },
      runWriteGrant: {
        ...p.runWriteGrant,
        admits: (ask) => { clients.push(ask.db); return p.runWriteGrant.admits(ask); },
      },
      // `mayBe` takes no client (it answers at once on a loaded row).
      ownAppIdMemory: {
        ...p.ownAppIdMemory,
        reach: (ask) => { clients.push(ask.db); return p.ownAppIdMemory.reach(ask); },
      },
      personalKeyReach: {
        ...p.personalKeyReach,
        reach: (ask) => { clients.push(ask.db); return p.personalKeyReach.reach(ask); },
      },
      // `batch` takes no client (it builds the list's memo at once and reads nothing).
      systemRecordAudience: {
        ...p.systemRecordAudience,
        opens: (ask) => { clients.push(ask.db); return p.systemRecordAudience.opens(ask); },
      },
      writeAuthorityLocks: {
        first: (ask) => { clients.push(ask.tx); return p.writeAuthorityLocks.first(ask); },
        allFirst: (ask) => { clients.push(ask.tx); return p.writeAuthorityLocks.allFirst(ask); },
        definition: (ask) => { clients.push(ask.tx); return p.writeAuthorityLocks.definition(ask); },
        anchors: (ask) => { clients.push(ask.db); return p.writeAuthorityLocks.anchors(ask); },
      },
    };
  }
  const swap = (rules: MemoryAccessRules) => {
    const was = coreNeeds.use('memoryAccessRules');
    coreNeeds.provide('memoryAccessRules', 'platform', () => rules);
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
  };

  it('inside a transaction every rule is asked with the transaction client, never another', async () => {
    const clients: unknown[] = [];
    swap(spying(clients));
    const rollback = new Error('rollback');
    let txClient: unknown;
    await expect(db.$transaction(async (tx) => {
      txClient = tx;
      const c = tx as unknown as typeof db;
      // Each call below must reach at least one rule (a call that asks none would prove nothing about its client). A thunk,
      // so an ask made synchronously when the call starts is counted after the snapshot.
      let n = 0;
      const asks = async <T>(call: () => Promise<T>): Promise<T> => {
        const before = clients.length;
        n++;
        const value = await call();
        expect(clients.length, `call ${n} asked no rule`).toBeGreaterThan(before);
        return value;
      };
      expect(await asks(() => canWriteToMemory(c, admin(), w['sys:org']!))).toBe(true);
      // #6715: a platform admin reaches the rule on a person-owned definition, which refuses them (no platform arm).
      expect(await asks(() => canWriteToMemory(c, padmin(), w['sys:solo']!))).toBe(false);
      await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin()), tx), w['sys:org']!));
      expect(await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(padmin()), tx), w['sys:solo']!)
        .then(() => 'W', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e)))).toBe('FORBIDDEN');
      expect(await asks(() => getOrgReadableMemoryIds(c, w.admin!, { onlyMemoryId: w['sys:org']! }))).toEqual([w['sys:org']]);
      expect(await asks(() => canWriteToMemory(c, run, w.legacy!))).toBe(true);
      expect(await asks(() => canReadMemory(c, run, w['in-app']!))).toBe(true);
      expect([...await asks(() => filterReadableMemoryIds(c, run, [w.legacy!, w['in-app']!]))].sort()).toEqual([w.legacy!, w['in-app']!].sort());
      expect(await asks(() => canReadMemory(c, participant(), w.install!))).toBe(true);
      expect((await asks(() => getMemoryAccess(c, participant()))).get(w.install!)).toBe('READ_ONLY');
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(participant()), tx), w.install!))).toEqual([w.install]);
      await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin()), tx), w.install!));
      const installed = await c.memory.findUniqueOrThrow({ where: { id: w.install! } });
      await asks(() => requireMemoryDeleteAccess(withoutRequestCaches(ctxOf(admin()), tx), installed));
      expect(await asks(() => listed(withoutRequestCaches(ctxOf(admin()), tx)))).toContain(w.install);
      expect(await asks(() => concealWriteBeyondRead(withoutRequestCaches(ctxOf(participant()), tx), written()))).not.toHaveProperty(INSTALL_CONCEALED);
      // The App rules (S4), each at a place it is asked; the person-owned App's team space with the write's hold.
      expect((await asks(() => getMemoryAccess(c, appKey()))).get(w.team!)).toBeDefined();
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(member()), tx), w.team!))).toEqual([w.team]);
      expect(await asks(() => canWriteToMemory(c, participant(), w.team!))).toBe(true);
      expect(await asks(() => explainWriteRefusal(c, participant(), w.install!))).toContain('You participate');
      expect(await asks(() => canWriteToMemory(c, member(), w['team:solo']!))).toBe(true);
      expect(await asks(() => canReadMemory(c, member(), w['team:solo']!))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, member(), w['work:solo']!))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, participant(), w['work:org']!))).toBe(true);
      expect(await asks(() => canReadMemory(c, member(), w['work:solo']!))).toBe(true);
      expect([...await asks(() => filterReadableMemoryIds(c, member(), [w['work:solo']!]))]).toEqual([w['work:solo']]);
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(padmin()), tx), w['work:padmin']!))).toEqual([w['work:padmin']]);
      const kApp = await c.memory.findUniqueOrThrow({ where: { id: w['k:app']! } });
      expect(await asks(() => canReadMemoryRecord(withoutRequestCaches(ctxOf(member()), tx), kApp))).toBe(true);
      // The rules of the callers with no user (S5), each at a place it is asked; the run's write grant takes its locks here.
      const txCtx = (auth: AuthContext) => withoutRequestCaches(ctxOf(auth), tx);
      expect((await asks(() => getMemoryAccess(c, bound()))).get(w['mem:session']!)).toBe('READ_WRITE');
      expect(await asks(() => canWriteToMemory(c, bound(), w['mem:session']!))).toBe(true);
      expect(await asks(() => getAccessibleMemoryIds(txCtx(bound()), w['mem:session']!))).toEqual([w['mem:session']]);
      expect(await asks(() => canReadMemory(c, userless, w['k:granted']!))).toBe(true);
      expect(await asks(() => getAccessibleMemoryIds(txCtx(userless), w['k:granted']!))).toEqual([w['k:granted']]);
      expect((await asks(() => nodeBranchScopes(txCtx(userless)))).get(w['k:branch']!)).toEqual(['b']);
      expect(await asks(() => mcpBranchPrefixesFor(c, userless, w['k:branch']!))).toEqual(['b']);
      expect((await asks(() => mcpNodeBranchScopes(c, userless))).get(w['k:branch']!)).toEqual(['b']);
      const soloGranted = await c.memory.findUniqueOrThrow({ where: { id: w['k:solo-granted']! } });
      expect(await asks(() => canReadMemoryRecord(txCtx(userless), soloGranted))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, userless, w.team!, { destination: DEST }))).toBe(true);
      expect(await asks(() => canReadMemory(c, appKey(), w.team!))).toBe(true);
      expect(await asks(() => listedAll(txCtx(appKey())))).toEqual(expect.arrayContaining([w.team, w['k:item']]));
      expect(await asks(() => canReadMemory(c, soloKey(), w['p:solo']!))).toBe(true);
      expect(await asks(() => mcpAccessibleMemoryIds(c, soloKey()))).toContain(w['p:solo']);
      const pSoloRow = await c.memory.findUniqueOrThrow({ where: { id: w['p:solo']! } });
      expect(await asks(() => canReadMemoryRecord(txCtx(soloKey()), pSoloRow))).toBe(true);
      // The system record (S6), at both its places and through a list; and the warning's grant check.
      const sysOrgRow = await c.memory.findUniqueOrThrow({ where: { id: w['sys:org']! } });
      expect(await asks(() => canReadMemoryRecord(txCtx(padmin()), sysOrgRow))).toBe(true);
      expect(await asks(() => canReadMemoryRecord(txCtx(participantSession()), installed))).toBe(true);
      expect((await asks(() => filterReadableMemoryRecords(txCtx(padmin()), [sysOrgRow, installed]))).map((r) => r.id)).toEqual([w['sys:org'], w.install]);
      expect(await asks(() => coversGranted(c))).toBe(false);
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(clients.every((c) => c === txClient)).toBe(true);
  });

  it('the fence is asked with the transaction it locks in, as that transaction\'s first statements', async () => {
    const clients: unknown[] = [];
    swap(spying(clients));
    let txClient: unknown;
    const rollback = new Error('rollback');
    await expect(db.$transaction(async (tx) => {
      txClient = tx;
      await deleteMemoryInTx(tx, ctxOf(admin()), w.install!, async () => { throw rollback; });
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(clients).toEqual([txClient]);
  });

  it('a batch read asks the strict owner\'s hold once for the batch and never row by row; a point read asks the point forms', async () => {
    const asked: string[] = [];
    const p = platformMemoryAccessRules.strictOwnerHold;
    swap({
      ...platformMemoryAccessRules,
      strictOwnerHold: {
        ...p,
        legacyRowHeld: (ask) => { asked.push('legacyRowHeld'); return p.legacyRowHeld(ask); },
        ownerHolds: (ask) => { asked.push('ownerHolds'); return p.ownerHolds(ask); },
        batch: (ask) => { asked.push('batch'); return p.batch(ask); },
      },
    });
    expect([...await filterReadableMemoryIds(db, run, [w.legacy!, w['in-app']!])].sort()).toEqual([w.legacy!, w['in-app']!].sort());
    expect(asked).toEqual(['batch']);
    asked.length = 0;
    expect(await canReadMemory(db, run, w.legacy!)).toBe(true);
    expect(asked).toEqual(['legacyRowHeld', 'ownerHolds']);
  });

  it('a no from a widening rule and a no from a narrowing rule are obeyed at the place asked', async () => {
    swap(MEMORY_ONLY_ACCESS_RULES);
    expect(await canWriteToMemory(db, admin(), w['sys:org']!)).toBe(false);
    expect(await canWriteToMemory(db, padmin(), w['sys:solo']!)).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin()), w['sys:org']!))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(padmin()), w['sys:solo']!))).toBe(false);
    expect(await getOrgReadableMemoryIds(db, w.admin!, { onlyMemoryId: w['sys:org']! })).toEqual([]);
    for (const id of [w.legacy!, w['in-app']!]) {
      expect([await canWriteToMemory(db, run, id), await canReadMemory(db, run, id)]).toEqual([false, false]);
    }
    expect((await filterReadableMemoryIds(db, run, [w.legacy!, w['in-app']!])).size).toBe(0);
    // The narrowing rule refuses the legacy row's install for the owner themself too; the owner's own App row is not asked.
    expect(await canReadMemory(db, selected(), w.legacy!)).toBe(false);
    expect(await canReadMemory(db, selected(), w['in-app']!)).toBe(true);
  });

  it('a no from the rule that replaces is the gate\'s answer at each place it is asked; a yes is too', async () => {
    const yes = async () => [
      await canReadMemory(db, participant(), w.install!),
      (await getMemoryAccess(db, participant())).get(w.install!) ?? null,
      (await getAccessibleMemoryIds(ctxOf(participant()), w.install!)).includes(w.install!),
      await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!)),
      await allowed(requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!)),
      await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow())),
      (await listed(ctxOf(admin()))).includes(w.install!),
      INSTALL_CONCEALED in await concealWriteBeyondRead(ctxOf(participant()), written()),
    ];
    expect(await yes()).toEqual([true, 'READ_ONLY', true, true, true, true, true, false]);
    swap(MEMORY_ONLY_ACCESS_RULES);
    expect(await yes()).toEqual([false, null, false, false, false, false, false, true]);
  });

  it('each member is obeyed at its own place: only that member says no', async () => {
    const p = platformMemoryAccessRules;
    const none = { read: false, write: false, delete: false };
    const only = (installedRow: Partial<MemoryAccessRules['installedRow']>) => swap({ ...p, installedRow: { ...p.installedRow, ...installedRow } });
    only({ audience: async () => none });
    expect(await canReadMemory(db, participant(), w.install!)).toBe(false);
    expect(INSTALL_CONCEALED in await concealWriteBeyondRead(ctxOf(participant()), written())).toBe(true);
    expect((await getMemoryAccess(db, participant())).get(w.install!)).toBe('READ_ONLY');
    restore!();
    only({ readable: async () => [] });
    expect((await getMemoryAccess(db, participant())).get(w.install!)).toBeUndefined();
    expect(await getAccessibleMemoryIds(ctxOf(participant()), w.install!)).toEqual([]);
    expect(await canReadMemory(db, participant(), w.install!)).toBe(true);
    restore!();
    only({ fencedAudience: async () => ({ read: true, write: false, delete: true }) });
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!))).toBe(false);
    expect(await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow()))).toBe(true);
    restore!();
    only({ fencedAudience: async () => ({ read: true, write: true, delete: false }) });
    expect(await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow()))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!))).toBe(true);
    restore!();
    only({ listable: async () => [] });
    expect(await listed(ctxOf(admin()))).not.toContain(w.install);
    expect(await getAccessibleMemoryIds(ctxOf(admin()), w.install!)).toEqual([w.install]);
  });

  it('each App rule (S4) widens at its own place: a no from that member alone takes away only what it admitted', async () => {
    const p = platformMemoryAccessRules;
    const only = (rules: Partial<MemoryAccessRules>) => swap({ ...p, ...rules });
    const team = () => fullRow('team');
    const kApp = () => fullRow('k:app');
    // As platform answers.
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(true);
    expect(await getAccessibleMemoryIds(ctxOf(member()), w.team!)).toEqual([w.team]);
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(true);
    expect(await explainWriteRefusal(db, participant(), w.install!)).toContain('You participate');
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([true, true]);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).toBe('READ_WRITE');
    expect([await canWriteToMemory(db, member(), w['work:solo']!), await canReadMemory(db, member(), w['work:solo']!)]).toEqual([true, true]);
    expect([...await filterReadableMemoryIds(db, member(), [w['work:solo']!])]).toEqual([w['work:solo']]);
    expect(await canWriteToMemory(db, participant(), w['work:org']!)).toBe(true);
    expect(await getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)).toEqual([w['work:padmin']]);
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([true, true]);
    expect(await canReadMemory(db, member(), w['k:app']!)).toBe(false);

    // appIdReach.reach answers nothing: the App-derived reach is gone from the map, the GraphQL set and the team space's
    // record (an app row's record is the set's); the knowledge's record is still opened by the member row, and the
    // participant still writes the team space.
    only({ appIdReach: { ...p.appIdReach, reach: async () => new Map() } });
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(false);
    expect(await getAccessibleMemoryIds(ctxOf(member()), w.team!)).toEqual([]);
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([false, true]);
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(true);
    restore!();
    // appIdMemberRecord answers no member row: the knowledge's record goes; the team space's stays (the set's).
    only({ appIdMemberRecord: { ...p.appIdMemberRecord, memberApp: async () => null } });
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([true, false]);
    restore!();
    // appIdReach.participatingAppIds answers none: the participant's write of the team space and the hint go; the reach stays.
    only({ appIdReach: { ...p.appIdReach, participatingAppIds: async () => [] } });
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(false);
    expect(await explainWriteRefusal(db, participant(), w.install!)).not.toContain('You participate');
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(true);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).not.toBe('READ_WRITE');
    restore!();
    // personOwnedAppIdMembers.isMember answers no: the point read and write of the person-owned team space go; the map stays.
    only({ personOwnedAppIdMembers: { ...p.personOwnedAppIdMembers, isMember: async () => false } });
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([false, false]);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).toBe('READ_WRITE');
    restore!();
    // personOwnedAppIdMembers.members answers none: the map's write of it goes; the point forms stay.
    only({ personOwnedAppIdMembers: { ...p.personOwnedAppIdMembers, members: async () => new Set() } });
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).not.toBe('READ_WRITE');
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([true, true]);
    restore!();
    // workingMemoryReach answers none: every working-memory admission goes, and nothing else.
    only({ workingMemoryReach: { ...p.workingMemoryReach, reach: async () => [] } });
    expect([await canWriteToMemory(db, member(), w['work:solo']!), await canReadMemory(db, member(), w['work:solo']!)]).toEqual([false, false]);
    expect((await filterReadableMemoryIds(db, member(), [w['work:solo']!])).size).toBe(0);
    expect(await canWriteToMemory(db, participant(), w['work:org']!)).toBe(false);
    expect(await getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)).toEqual([]);
    expect((await getMemoryAccess(db, member())).has(w['work:solo']!)).toBe(false);
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canWriteToMemory(db, participant(), w.team!)]).toEqual([true, true]);
  });

  it('each rule of the callers with no user (S5) answers at its own place: a no from that member alone takes away only what it admitted', async () => {
    const p = platformMemoryAccessRules;
    const only = (rules: Partial<MemoryAccessRules>) => swap({ ...p, ...rules });
    const pSolo = () => fullRow('p:solo');
    const state = async () => ({
      // boundSessionReach
      boundMap: (await getMemoryAccess(db, bound())).get(w['mem:session']!) ?? null,
      boundRead: await canReadMemory(db, bound(), w['mem:session']!),
      boundWrite: await canWriteToMemory(db, bound(), w['mem:session']!),
      boundGql: (await getAccessibleMemoryIds(ctxOf(bound()), w['mem:session']!)).includes(w['mem:session']!),
      // readGrantReach
      grantRead: await canReadMemory(db, userless, w['k:granted']!),
      grantBatch: (await filterReadableMemoryIds(db, userless, [w['k:granted']!])).has(w['k:granted']!),
      grantGql: (await getAccessibleMemoryIds(ctxOf(userless), w['k:granted']!)).includes(w['k:granted']!),
      grantList: (await listedAll(ctxOf(userless))).includes(w['k:granted']!),
      branchGql: (await nodeBranchScopes(ctxOf(userless))).get(w['k:branch']!) ?? null,
      branchMcp: (await mcpNodeBranchScopes(db, userless)).get(w['k:branch']!) ?? null,
      branchPoint: (await mcpBranchPrefixesFor(db, userless, w['k:branch']!)) ?? null,
      // runWriteGrant (and core's guard: no destination, no grant)
      runWrite: await canWriteToMemory(db, userless, w.team!, { destination: DEST }),
      runWriteNoDest: await canWriteToMemory(db, userless, w.team!),
      // ownAppIdMemory and appIdReach.keyListing, through an App key's reads and listing
      ownRead: await canReadMemory(db, appKey(), w.team!),
      keyList: (await listedAll(ctxOf(appKey()))).filter((id) => id === w.team || id === w['k:item']).length,
      // personalKeyReach
      personalRead: await canReadMemory(db, soloKey(), w['p:solo']!),
      personalBatch: (await filterReadableMemoryIds(db, soloKey(), [w['p:solo']!])).has(w['p:solo']!),
      personalMcpList: (await mcpAccessibleMemoryIds(db, soloKey()))?.includes(w['p:solo']!) ?? null,
      personalGql: (await getAccessibleMemoryIds(ctxOf(soloKey()), w['p:solo']!)).includes(w['p:solo']!),
      personalRecord: await canReadMemoryRecord(ctxOf(soloKey()), await pSolo()),
      personalList: (await listedAll(ctxOf(soloKey()))).includes(w['p:solo']!),
    });
    const full: Record<string, unknown> = {
      boundMap: 'READ_WRITE', boundRead: true, boundWrite: true, boundGql: true,
      grantRead: true, grantBatch: true, grantGql: true, grantList: true, branchGql: ['b'], branchMcp: ['b'], branchPoint: ['b'],
      runWrite: true, runWriteNoDest: false, ownRead: true, keyList: 2,
      personalRead: true, personalBatch: true, personalMcpList: true, personalGql: true, personalRecord: true, personalList: true,
    };
    // As platform answers.
    expect(await state()).toEqual(full);
    const check = async (rules: Partial<MemoryAccessRules>, gone: Record<string, unknown>) => {
      only(rules);
      expect(await state()).toEqual({ ...full, ...gone });
      restore!();
    };
    const b = p.boundSessionReach;
    // boundSessionReach replaces: each member's no is the gate's answer where it is asked, and nothing else answers there.
    await check({ boundSessionReach: { ...b, reach: async () => new Map() } }, { boundMap: null, boundRead: false });
    await check({ boundSessionReach: { ...b, writes: async () => false } }, { boundWrite: false });
    await check({ boundSessionReach: { ...b, ids: async () => [] } }, { boundGql: false });
    const g = p.readGrantReach;
    // The App fold also folds in the App's read grants (appIdFold.ts asks the judge directly): the reads stay; the listing,
    // which asks this rule alone for them, loses the memory. With the fold's reach gone as well, every read goes.
    await check({ readGrantReach: { ...g, reach: async () => new Set() } }, { grantList: false });
    await check({ readGrantReach: { ...g, reach: async () => new Set() }, appIdReach: { ...p.appIdReach, reach: async () => new Map() } },
      { grantRead: false, grantBatch: false, grantGql: false, grantList: false, keyList: 0 });
    await check({ readGrantReach: { ...g, reachDetail: async () => ({ whole: new Set(), branches: new Map() }) } },
      { branchGql: null, branchMcp: null, branchPoint: null });
    await check({ runWriteGrant: { ...p.runWriteGrant, admits: async () => false } }, { runWrite: false });
    // The App key's own App memory: the App fold also reaches the team space (the read stays); the listing finds it only here.
    await check({ ownAppIdMemory: { ...p.ownAppIdMemory, reach: async () => new Set() } }, { keyList: 1 });
    await check({ ownAppIdMemory: { ...p.ownAppIdMemory, mayBe: () => false } }, {});
    // With the fold's reach gone too, the read is this rule's alone (and the listing's record gate refuses both rows: an App
    // key's record of these rows is the fold's).
    await check({
      ownAppIdMemory: { ...p.ownAppIdMemory, reach: async () => new Set() },
      appIdReach: { ...p.appIdReach, reach: async () => new Map() },
    }, { ownRead: false, keyList: 0 });
    await check({
      ownAppIdMemory: { ...p.ownAppIdMemory, mayBe: () => false },
      appIdReach: { ...p.appIdReach, reach: async () => new Map() },
    }, { ownRead: false, keyList: 0 });
    // No App to list from: the App-key listing is an empty page, for every App key and run (its later parts included).
    await check({ appIdReach: { ...p.appIdReach, keyListing: async () => null } }, { keyList: 0, grantList: false, personalList: false });
    await check({ personalKeyReach: { ...p.personalKeyReach, reach: async () => [] } }, {
      personalRead: false, personalBatch: false, personalMcpList: false, personalGql: false, personalRecord: false, personalList: false,
    });
  }, 60_000); // about 4 s alone (each member of this slice swapped out once over the whole state): past the 5 s default in a loaded suite

  it('the system record\'s rule (S6) replaces at both its places: its no is the gate\'s, with no later check reached, and so is its yes', async () => {
    const p = platformMemoryAccessRules;
    const r = p.systemRecordAudience;
    const state = async () => ({
      // A person with no session: the platform administrator (whose shortcut follows the rule in the gate), the
      // organization's admin (whose organization fast path follows it), and solo, who takes part in nothing of the organization.
      padminPoint: await recordOf(padmin(), 'sys:org'),
      adminPoint: await recordOf(admin(), 'sys:org'),
      soloPoint: await recordOf(userAuth(w.solo!), 'sys:org'),
      padminList: await recordListOf(padmin(), ['sys:org', 'sys:solo']),
      // A person's own session on the install memory.
      sessionInstall: await recordOf(participantSession(), 'install'),
    });
    const full = { padminPoint: true, adminPoint: true, soloPoint: false, padminList: [w['sys:org'], w['sys:solo']], sessionInstall: true };
    expect(await state()).toEqual(full);
    swap({ ...p, systemRecordAudience: { ...r, opens: async () => false } });
    expect(await state()).toEqual({ padminPoint: false, adminPoint: false, soloPoint: false, padminList: [], sessionInstall: false });
    restore!();
    swap({ ...p, systemRecordAudience: { ...r, opens: async () => true } });
    expect(await state()).toEqual({ padminPoint: true, adminPoint: true, soloPoint: true, padminList: [w['sys:org'], w['sys:solo']], sessionInstall: true });
    restore!();
    // The memo: a list builds one, once, from its own context, and hands that one back with each row; a point read none.
    const memos: unknown[] = [];
    const built: unknown[] = [];
    swap({ ...p, systemRecordAudience: { ...r,
      batch: (ask) => { const m = r.batch(ask); built.push(ask.caller); memos.push(m); return m; },
      opens: (ask) => { memos.push(ask.memo); return r.opens(ask); },
    } });
    const ctx = ctxOf(padmin());
    expect((await filterReadableMemoryRecords(ctx, [await fullRow('sys:org'), await fullRow('sys:solo')])).length).toBe(2);
    // Compared by identity and printed as booleans: a memo holds its caller's context, whose client does not print.
    expect(built.map((c) => c === ctx)).toEqual([true]);
    expect(memos.map((m) => m !== undefined && m === memos[0])).toEqual([true, true, true]);
    memos.length = 0;
    expect(await canReadMemoryRecord(ctx, await fullRow('sys:org'))).toBe(true);
    expect(memos.map((m) => m === undefined)).toEqual([true]);
  }, 30_000);

  it('the warning\'s grant check (S6) is the rule\'s answer: a yes warns, a no leaves the proof to the readers', async () => {
    const p = platformMemoryAccessRules;
    expect(await coversGranted()).toBe(false);
    swap({ ...p, readGrantReach: { ...p.readGrantReach, reachesAnyone: async () => false } });
    expect(await coversGranted()).toBe(true);
    restore!();
    swap({ ...p, readGrantReach: { ...p.readGrantReach, reachesAnyone: async () => true } });
    expect(await taskMemoryCoversTargetReaders(db, newWarningScope(), w['k:branch']!, w['k:granted']!)).toBe(false);
  });

  it('what a rule throws reaches the gate\'s caller unchanged', async () => {
    const fault = new Error('rule fault');
    const fail = () => Promise.reject(fault);
    swap({
      definitionManagers: { ...platformMemoryAccessRules.definitionManagers, manages: fail, managed: fail, liveAgentDefinitionMemoryIds: fail },
      strictOwnerHold: { ...platformMemoryAccessRules.strictOwnerHold, legacyRowHeld: fail, ownerHolds: fail, batch: fail },
      memberHolding: { ...platformMemoryAccessRules.memberHolding, licensed: fail },
      installedRow: { ...platformMemoryAccessRules.installedRow, audience: fail, fencedAudience: fail, readable: fail, listable: fail },
      appIdReach: { ...platformMemoryAccessRules.appIdReach, reach: fail, participatingAppIds: fail, keyListing: fail },
      workingMemoryReach: { ...platformMemoryAccessRules.workingMemoryReach, reach: fail },
      personOwnedAppIdMembers: { ...platformMemoryAccessRules.personOwnedAppIdMembers, isMember: fail, members: fail },
      appIdMemberRecord: { ...platformMemoryAccessRules.appIdMemberRecord, memberApp: fail },
      boundSessionReach: { ...platformMemoryAccessRules.boundSessionReach, ids: fail, reach: fail, writes: fail },
      sessionCredentialReach: { ...platformMemoryAccessRules.sessionCredentialReach, allows: fail, appsReached: fail, agentsReached: fail, organizationReached: fail },
      readGrantReach: { ...platformMemoryAccessRules.readGrantReach, reach: fail, reachDetail: fail, reachesAnyone: fail },
      runWriteGrant: { ...platformMemoryAccessRules.runWriteGrant, admits: fail },
      ownAppIdMemory: { ...platformMemoryAccessRules.ownAppIdMemory, mayBe: () => { throw fault; }, reach: fail },
      personalKeyReach: { ...platformMemoryAccessRules.personalKeyReach, reach: fail },
      systemRecordAudience: { ...platformMemoryAccessRules.systemRecordAudience, opens: fail, batch: () => { throw fault; } },
      writeAuthorityLocks: { first: fail, allFirst: fail, definition: fail, anchors: fail },
    });
    for (const [, call] of GATE_CALLS) await expect(call()).rejects.toBe(fault);
  });
});

describe('the memory-only record', () => {
  it('answers as it states: no definition is managed, and no strict owner\'s row is held', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    expect(await r.definitionManagers.manages({ db, caller: padmin(), memoryId: w['sys:solo']! })).toBe(false);
    expect(await r.definitionManagers.managed({ db, userId: w.admin! })).toEqual([]);
    // #6715: with no Agents to ask, every `system` row it is asked about is taken for an Agent's instructions.
    expect(await r.definitionManagers.liveAgentDefinitionMemoryIds({ db, memoryIds: [w['sys:org']!, w['sys:solo']!] })).toEqual([w['sys:org']!, w['sys:solo']!]);
    expect(await r.strictOwnerHold.legacyRowHeld({ db, callAppId: w.app!, userMemoryOfAgentId: w.agent! })).toBe(false);
    expect(await r.strictOwnerHold.ownerHolds({ db, userId: w.owner!, userMemoryOfAgentId: w.agent! })).toBe(false);
    const batch = await r.strictOwnerHold.batch({ db, appId: w.app!, userId: w.owner!, rows: [] });
    expect([batch.legacyRowHeld(w.agent!), batch.ownerHolds(w.agent!)]).toEqual([false, false]);
  });

  it('answers that no App gives anything: no reach, no participation, no working memory, no member', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    for (const caller of [padmin(), admin(), participant(), member(), run]) {
      expect(await r.appIdReach.reach({ db, caller })).toEqual(new Map());
      expect(await r.appIdReach.participatingAppIds({ db, caller })).toEqual([]);
      expect(await r.workingMemoryReach.reach({ db, caller })).toEqual([]);
      const rows = await db.memory.findMany({ where: { id: { in: [w.team!, w['team:solo']!, w['work:solo']!] } },
        select: { id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true } });
      expect(await r.personOwnedAppIdMembers.members({ db, caller, rows })).toEqual(new Set());
      for (const row of rows) for (const hold of [undefined, true]) expect(await r.personOwnedAppIdMembers.isMember({ db, caller, row, hold })).toBe(false);
    }
    expect(await r.appIdMemberRecord.memberApp({ db, userId: w.member!, appId: w.app! })).toBeNull();
    // None reads: a client that throws on every use is never touched.
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    await r.appIdReach.reach({ db: untouchable, caller: member() });
    await r.appIdMemberRecord.memberApp({ db: untouchable, userId: w.member!, appId: w.app! });
  });

  it('answers that nobody reads, writes or deletes an installed row, a platform administrator included, and takes no lock', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    const row = await installRow();
    const none = { read: false, write: false, delete: false };
    for (const caller of [padmin(), admin(), participant()]) {
      expect(await r.installedRow.audience({ db, caller, row })).toEqual(none);
      expect(await r.installedRow.fencedAudience({ ctx: ctxOf(caller, preflight), row })).toEqual(none);
      expect(await r.installedRow.readable({ db, caller })).toEqual([]);
      expect(await r.installedRow.listable({ db, caller })).toEqual([]);
    }
    expect(await r.writeAuthorityLocks.anchors({ db, caller: admin(), memoryId: w.install! })).toEqual([]);
    // Neither form takes a lock or reads: a transaction whose client throws on every use is never touched.
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    await r.writeAuthorityLocks.first({ tx: untouchable, ctx: ctxOf(admin()), memoryId: w.install! });
    await r.writeAuthorityLocks.allFirst({ tx: untouchable, ctx: ctxOf(admin()), memoryIds: [w.install!] });
  });
});

describe('the memory-only record: the system record and the warning\'s grant check (S6)', () => {
  it('answers that nobody opens a system row\'s record, a platform administrator included, that no grant reaches a memory, and reads nothing', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    for (const c of [db, untouchable]) {
      for (const caller of [padmin(), admin(), participant(), participantSession()]) {
        for (const name of ['sys:org', 'sys:solo', 'install']) {
          expect(await r.systemRecordAudience.opens({ db: c, caller, memoryId: w[name]! })).toBe(false);
          expect(await r.systemRecordAudience.opens({ db: c, caller, memoryId: w[name]!, memo: r.systemRecordAudience.batch({ caller }) })).toBe(false);
        }
      }
      expect(await r.readGrantReach.reachesAnyone({ db: c, memoryId: w['k:granted']!, organizationId: w.org! })).toBe(false);
    }
  });

  it('obeyed by the gate: no record of a system row opens, point or list, the platform administrator\'s included; the warning finds no grant', async () => {
    const was = coreNeeds.use('memoryAccessRules');
    coreNeeds.provide('memoryAccessRules', 'platform', memoryOnlyAccessRules);
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
    for (const caller of [padmin(), admin()]) {
      expect([await recordOf(caller, 'sys:org'), await recordOf(caller, 'sys:solo'), await recordOf(caller, 'install')]).toEqual([false, false, false]);
      expect(await recordListOf(caller, ['sys:org', 'sys:solo', 'install'])).toEqual([]);
    }
    expect(await recordOf(participantSession(), 'install')).toBe(false);
    expect(await coversGranted()).toBe(true);
  });
});

describe('the memory-only record: the callers with no user (S5)', () => {
  it('answers that a bound session reaches nothing and writes nothing, and that no App holds a grant, its own memory or a personal key\'s reach', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    for (const c of [db, untouchable]) {
      expect(await r.boundSessionReach.ids({ db: c, appId: w.app!, sessionId: w.session!, caller: bound() })).toEqual([]);
      expect(await r.boundSessionReach.reach({ db: c, appId: w.app!, sessionId: w.session!, caller: bound() })).toEqual(new Map());
      expect(await r.boundSessionReach.writes({ db: c, appId: w.app!, sessionId: w.session!, caller: bound(), memoryId: w['mem:session']! })).toBe(false);
      expect(await r.readGrantReach.reach({ db: c, caller: userless })).toEqual(new Set());
      expect(await r.readGrantReach.reachDetail({ db: c, caller: userless, onlyIds: [w['k:branch']!] })).toEqual({ whole: new Set(), branches: new Map() });
      expect(await r.runWriteGrant.admits({ db: c, caller: userless, memoryId: w.team!, destination: DEST })).toBe(false);
      expect(await r.ownAppIdMemory.reach({ db: c, caller: appKey() })).toEqual(new Set());
      expect(await r.personalKeyReach.reach({ db: c, caller: soloKey() })).toEqual([]);
      expect(await r.appIdReach.keyListing({ db: c, appId: w.app!, include: {} })).toBeNull();
    }
    expect(r.ownAppIdMemory.mayBe(appKey(), { class: 'app', appId: w.app!, userMemoryOfAgentId: null })).toBe(false);
  });

  it('obeyed by the gate: the bound session reads and writes nothing (the rule replaces), and nothing else of S5 is admitted', async () => {
    const was = coreNeeds.use('memoryAccessRules');
    coreNeeds.provide('memoryAccessRules', 'platform', memoryOnlyAccessRules);
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
    expect((await getMemoryAccess(db, bound())).size).toBe(0);
    expect(await canReadMemory(db, bound(), w['mem:session']!)).toBe(false);
    expect(await canWriteToMemory(db, bound(), w['mem:session']!)).toBe(false);
    expect(await getAccessibleMemoryIds(ctxOf(bound()), w['mem:session']!)).toEqual([]);
    expect(await canReadMemory(db, userless, w['k:granted']!)).toBe(false);
    expect(await mcpBranchPrefixesFor(db, userless, w['k:branch']!)).toBeUndefined();
    expect(await canWriteToMemory(db, userless, w.team!, { destination: DEST })).toBe(false);
    expect(await canReadMemory(db, appKey(), w.team!)).toBe(false);
    expect(await listedAll(ctxOf(appKey()))).toEqual([]);
    expect(await canReadMemory(db, soloKey(), w['p:solo']!)).toBe(false);
  });
});
