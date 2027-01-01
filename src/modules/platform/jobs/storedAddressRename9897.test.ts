/**
 * amalit-server#9897, slice A (rule cor:urn:030:01, cor:urn:030:02; Holger's decision 10 on #9654): an address a run, a pin or a trigger STORES keeps
 * working after the organization, memory, Agent or App it names is renamed, through the alias map, and AN ALIAS GIVES NO ACCESS: every check (the owner,
 * encryption, read) runs on the memory the address leads to, as for a live address.
 *
 * The rename is the production one: `renameOrganizationMemories` and `renameOrganizationPlatformUrns` in one transaction, then the organization row.
 * Each row runs what uses the address (the run-side lookups, the pin, a schedule's run, the App-owner check of a manual run) and is red without the
 * alias lookup (`memoryAtStoredAddress`); the mutant is named beside each group.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { appRunMutations, assertManualRunAllowed } from '../api/graphql/schema/resolvers.appRun.js';
import { mintAppRun, executeAppRun, type RunExecutionDeps } from './appRuns.js';
import { makeProdRunDeps } from './appRunDeps.js';
import { captureAutomationPin, storedAutomationPin } from '../lib/automation/pins.js';
import { loadFlowNode, canLoadFlowNode, resolveFlowMemory } from '../lib/runner/loadFlowNode.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';
import { renameOrganizationMemories } from '../../core/lib/ownerRootRename.js';
import { renameOrganizationPlatformUrns } from '../lib/org/propagateOrgUrnRename.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 30_000 });
beforeEach(async () => { await cleanDb(db); });

const OLD = 'old-root';
const NEW = 'new-root';

/** The organization, its App and Agent, its flow memory (entry, next, a partial) and a schedule pinned on the entry. */
async function fixture() {
  const user = await db.user.create({ data: { handle: 'rename-owner' } });
  const org = await db.organization.create({ data: { name: 'Old', urn: OLD } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'App', urn: `${OLD}:app`, organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const memory = await db.memory.create({ data: { name: 'Flow', urn: `${OLD}:flow`, class: 'knowledge', organizationId: org.id } });
  const entry = await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved' } });
  const next = await db.node.create({ data: { memoryId: memory.id, loc: 'next', name: 'Next', isRunnable: true, content: 'approved next' } });
  const partial = await db.node.create({ data: { memoryId: memory.id, loc: 'partial', name: 'Partial', content: 'a partial' } });
  await db.edge.create({ data: { memoryId: memory.id, sourceId: entry.id, targetId: next.id, name: 'next', loc: 'entry:next:next' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${OLD}:runner`, name: 'runner' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const ctx = { workerCredential: null, db, userId: user.id, roles: [] };
  const oldEntry = `hrn:node:${OLD}:flow:entry`;
  const principal = runAuthContext({ id: 'rename-test', appId: app.id, userId: user.id, organizationId: org.id });
  return { user, org, app, agent, memory, entry, next, partial, ctx, oldEntry, principal, tenant: { organizationId: org.id } };
}
type F = Awaited<ReturnType<typeof fixture>>;

/** An organization rename as production does it (memories, Agents and Apps, then the organization row), aliases recorded. */
async function renameOrg(f: F, to = NEW) {
  await db.$transaction(async (tx) => {
    await renameOrganizationMemories(tx, f.org.id, OLD, to, f.user.id);
    await renameOrganizationPlatformUrns(tx, f.org.id, OLD, to, { createdBy: f.user.id });
    await tx.organization.update({ where: { id: f.org.id }, data: { urn: to } });
  });
}

const refusal = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: Error) => e.message);

describe('#9897 the run-side lookups follow an address kept from before a rename', () => {
  // Mutant: `findFlowMemory` reads only the live address (the alias branch of `memoryAtStoredAddress` removed): every row here but the live-wins ones is red.
  it('loadFlowNode, canLoadFlowNode and resolveFlowMemory answer for the old address as for the live one, with the memory\'s CURRENT URN', async () => {
    const f = await fixture();
    await renameOrg(f);
    const viaOld = await loadFlowNode(db, f.oldEntry, f.tenant, f.principal);
    const viaNew = await loadFlowNode(db, `hrn:node:${NEW}:flow:entry`, f.tenant, f.principal);
    expect(viaOld.node.id).toBe(f.entry.id);
    expect(viaOld.memory.id).toBe(f.memory.id);
    expect(viaOld.memory.urn).toBe(`${NEW}:flow`);
    expect(viaNew.memory.id).toBe(viaOld.memory.id);
    expect(await canLoadFlowNode(db, f.oldEntry, f.tenant, f.principal)).toBe(true);
    expect((await resolveFlowMemory(db, `${OLD}:flow`, f.tenant, f.oldEntry)).id).toBe(f.memory.id);
  });

  it('a node that is not there under the old address is a missing NODE, not a missing memory', async () => {
    const f = await fixture();
    await renameOrg(f);
    expect(await refusal(loadFlowNode(db, `hrn:node:${OLD}:flow:nothing`, f.tenant, f.principal))).toMatch(/Flow node not found/);
  });

  it('a live address wins: another organization that now holds the old address is not followed to the renamed memory', async () => {
    const f = await fixture();
    await renameOrg(f);
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other-root' } });
    // Someone re-uses the old root and the old memory name (the alias of the renamed memory is still in the map).
    const taken = await db.memory.create({ data: { name: 'Flow', urn: `${OLD}:flow`, class: 'knowledge', organizationId: other.id } });
    await db.node.create({ data: { memoryId: taken.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'theirs' } });
    // The renamed organization's run does not reach the other's memory, and is not sent to its own renamed memory either: the live address wins.
    expect(await refusal(loadFlowNode(db, f.oldEntry, f.tenant, f.principal))).toMatch(/Flow memory not found/);
    // The other organization's run resolves its own memory at that address.
    expect((await resolveFlowMemory(db, `${OLD}:flow`, { organizationId: other.id }, f.oldEntry)).id).toBe(taken.id);
  });

  it('an old address that leads to ANOTHER organization\'s memory is not found, as a live address would not be', async () => {
    const f = await fixture();
    await renameOrg(f);
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other-root' } });
    const otherPrincipal = runAuthContext({ id: 'o', appId: f.app.id, userId: null, organizationId: other.id });
    expect(await refusal(loadFlowNode(db, f.oldEntry, { organizationId: other.id }, otherPrincipal))).toMatch(/Flow memory not found/);
    expect(await refusal(resolveFlowMemory(db, `${OLD}:flow`, { organizationId: other.id }, f.oldEntry))).toMatch(/Flow memory not found/);
    expect(await canLoadFlowNode(db, f.oldEntry, { organizationId: other.id }, otherPrincipal)).toBe(false);
    // The live address of the same memory answers the same, so the alias opens nothing the address did not.
    expect(await refusal(loadFlowNode(db, `hrn:node:${NEW}:flow:entry`, { organizationId: other.id }, otherPrincipal))).toMatch(/Flow memory not found/);
  });

  it('an old address that leads to an ENCRYPTED memory is refused as it is by the live address', async () => {
    const f = await fixture();
    await renameOrg(f);
    await db.memory.update({ where: { id: f.memory.id }, data: { isEncrypted: true } });
    const old = await refusal(loadFlowNode(db, f.oldEntry, f.tenant, f.principal));
    const live = await refusal(loadFlowNode(db, `hrn:node:${NEW}:flow:entry`, f.tenant, f.principal));
    expect(old).toMatch(/encrypted memories/);
    expect(old.replace(f.oldEntry, 'X')).toBe(live.replace(`hrn:node:${NEW}:flow:entry`, 'X'));
    expect(await refusal(resolveFlowMemory(db, `${OLD}:flow`, f.tenant, f.oldEntry))).toMatch(/encrypted memories/);
  });

  it('an old address that leads to a memory the run principal cannot read is refused as the live address is', async () => {
    const f = await fixture();
    await renameOrg(f);
    const foreign = await db.organization.create({ data: { name: 'Foreign', urn: 'foreign-root' } });
    const blind = runAuthContext({ id: 'b', appId: f.app.id, userId: null, organizationId: foreign.id });
    expect(await refusal(loadFlowNode(db, f.oldEntry, f.tenant, blind))).toMatch(/not readable under the run principal/);
    expect(await refusal(loadFlowNode(db, `hrn:node:${NEW}:flow:entry`, f.tenant, blind))).toMatch(/not readable under the run principal/);
    expect(await canLoadFlowNode(db, f.oldEntry, f.tenant, blind)).toBe(false);
  });

  it('an ambiguous old address (two live memories claim it) names nothing', async () => {
    const f = await fixture();
    await renameOrg(f);
    const twin = await db.memory.create({ data: { name: 'Twin', urn: `${NEW}:twin`, class: 'knowledge', organizationId: f.org.id } });
    await db.urnAlias.create({ data: { urn: `${OLD}:flow`, entityType: 'MEMORY', entityId: twin.id, reason: 'RENAME', replacedByUrn: `${NEW}:twin` } });
    expect(await refusal(loadFlowNode(db, f.oldEntry, f.tenant, f.principal))).toMatch(/Flow memory not found/);
    expect(await canLoadFlowNode(db, f.oldEntry, f.tenant, f.principal)).toBe(false);
  });

  it('a soft-deleted renamed memory is not found through its alias', async () => {
    const f = await fixture();
    await renameOrg(f);
    await db.memory.update({ where: { id: f.memory.id }, data: { deletedAt: new Date() } });
    expect(await refusal(loadFlowNode(db, f.oldEntry, f.tenant, f.principal))).toMatch(/Flow memory not found/);
  });
});

describe('#9897 an automation pin is the same before and after a rename', () => {
  // Mutant: `pins.ts` without its alias fallback: the include that exists is recorded as absent after the rename, and the hash moves.
  it('one include that exists and one that is absent: the v4 pin and its hash are identical, and the absent one keeps the text as stored', async () => {
    const f = await fixture();
    await db.node.update({ where: { id: f.entry.id }, data: { content: `{{> hrn:node:${OLD}:flow:partial}} {{> hrn:node:${OLD}:flow:absent}}` } });
    const capture = () => captureAutomationPin(db, f.app.id, f.user.id, f.oldEntry, f.tenant, f.principal);
    const before = await capture();
    expect(Object.keys(before.nodes)).toContain(f.partial.id);
    expect(before.absentPartials).toEqual([{ urn: `hrn:node:${OLD}:flow:absent`, memoryId: f.memory.id, loc: 'absent' }]);
    await renameOrg(f);
    const after = await capture();
    expect(after.absentPartials).toEqual(before.absentPartials); // the text as stored, never rewritten to the new name
    expect(Object.keys(after.nodes)).toContain(f.partial.id); // found through the alias: not absent, so not in the pin's absent list
    expect(after.hash).toBe(before.hash);
    // What is stored (the pin a trigger keeps) is the same byte for byte; the preview's own `urn` display fields name the pages' current addresses.
    expect(storedAutomationPin(after)).toEqual(storedAutomationPin(before));
  });

  it('an include that leads to another organization\'s memory, an encrypted one or an unreadable one is recorded as absent, as today', async () => {
    const f = await fixture();
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other-root' } });
    const theirs = await db.memory.create({ data: { name: 'Theirs', urn: 'other-root:theirs', class: 'knowledge', organizationId: other.id } });
    await db.node.create({ data: { memoryId: theirs.id, loc: 'secret', name: 'Secret', content: 'SECRET' } });
    const sealed = await db.memory.create({ data: { name: 'Sealed', urn: `${OLD}:sealed`, class: 'knowledge', organizationId: f.org.id, isEncrypted: true } });
    await db.node.create({ data: { memoryId: sealed.id, loc: 'sealed-doc', name: 'Sealed doc', content: 'SEALED' } });
    await db.node.update({ where: { id: f.entry.id }, data: { content: `{{> hrn:node:other-root:theirs:secret}} {{> hrn:node:${OLD}:sealed:sealed-doc}}` } });
    const capture = () => captureAutomationPin(db, f.app.id, f.user.id, f.oldEntry, f.tenant, f.principal);
    const before = await capture();
    expect(before.absentPartials.map((p) => p.urn).sort()).toEqual([`hrn:node:${OLD}:sealed:sealed-doc`, 'hrn:node:other-root:theirs:secret'].sort());
    // The other organization renames: its old address now leads to its memory through an alias, and the pin of THIS automation still records it absent.
    await db.$transaction(async (tx) => {
      await renameOrganizationMemories(tx, other.id, 'other-root', 'other-new', null);
      await tx.organization.update({ where: { id: other.id }, data: { urn: 'other-new' } });
    });
    await renameOrg(f);
    const after = await capture();
    expect(JSON.stringify(after)).not.toContain('SECRET');
    expect(JSON.stringify(after)).not.toContain('SEALED');
    expect(after.absentPartials.map((p) => p.urn).sort()).toEqual(before.absentPartials.map((p) => p.urn).sort());
    expect(after.hash).toBe(before.hash);
  });
});

describe('#9897 a schedule fires and a manual run is refused across owners, after the rename', () => {
  // Mutant: `findFlowMemory` without its alias branch: the run fails "Flow memory not found" for the stored entry address.
  async function schedule(f: F) {
    await db.node.update({ where: { id: f.entry.id }, data: { content: `approved {{> hrn:node:${OLD}:flow:partial}} {{> hrn:node:${OLD}:flow:absent}}` } });
    const created = await appRunMutations.createAgentSchedule({}, { input: { appRef: f.app.id, name: 'Pinned', cron: '* * * * *', entryNodeUrn: f.oldEntry, runAsSelf: true, agentRef: f.agent.id } }, f.ctx);
    const llm = vi.fn(async () => ({ text: 'ok', tokensIn: 1, tokensOut: 1, provider: 'test', model: 'test' }));
    const writeOutput = vi.fn(async () => null);
    const deps: RunExecutionDeps = { ...makeProdRunDeps(db), resolveConfig: vi.fn(async () => ({ config: {} }) as never), llm, writeOutput };
    const fire = () => mintAppRun(db, { appId: f.app.id, owner: { organizationId: f.org.id }, userId: f.user.id, agentId: f.agent.id, triggerKind: 'SCHEDULE', triggerId: created.id, entryNodeUrn: created.entryNodeUrn });
    return { created, llm, writeOutput, deps, fire };
  }

  it('the schedule\'s stored entry address is the old one and its run, with its pin, completes after the rename without a new adoption', async () => {
    const f = await fixture();
    const s = await schedule(f);
    expect(s.created.entryNodeUrn).toMatch(new RegExp(`^(hrn|ama):node:${OLD}:flow:entry$`));
    const beforeRun = await s.fire();
    expect(await executeAppRun(db, beforeRun.id, s.deps)).toBe('completed');
    await renameOrg(f);
    const run = await s.fire();
    expect(await executeAppRun(db, run.id, s.deps)).toBe('completed');
    const row = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.failure).toBeNull();
    expect(s.llm).toHaveBeenCalled();
  });

  it('assertManualRunAllowed: the old entry address of the App\'s own renamed memory is allowed; that of another organization\'s renamed memory is refused at the owner check', async () => {
    const f = await fixture();
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other-root' } });
    const theirs = await db.memory.create({ data: { name: 'Theirs', urn: 'other-root:theirs', class: 'knowledge', organizationId: other.id } });
    await db.node.create({ data: { memoryId: theirs.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'theirs' } });
    await renameOrg(f);
    await db.$transaction(async (tx) => {
      await renameOrganizationMemories(tx, other.id, 'other-root', 'other-new', null);
      await tx.organization.update({ where: { id: other.id }, data: { urn: 'other-new' } });
    });
    const input = (entryNodeUrn: string) => ({ appRef: f.app.id, entryNodeUrn, agentRef: f.agent.id });
    const own = await assertManualRunAllowed(f.ctx as never, input(f.oldEntry)).then(() => 'ALLOWED', (e) => e.extensions?.code ?? String(e));
    expect(own).toBe('ALLOWED');
    const foreign = await assertManualRunAllowed(f.ctx as never, input('hrn:node:other-root:theirs:entry')).then(() => 'ALLOWED', (e) => e.extensions?.code ?? String(e));
    expect(foreign).toBe('BAD_USER_INPUT'); // the entry node must belong to the same organization as the App: made on the memory the alias leads to
    // The live address of the same memory is refused the same way.
    const live = await assertManualRunAllowed(f.ctx as never, input('hrn:node:other-new:theirs:entry')).then(() => 'ALLOWED', (e) => e.extensions?.code ?? String(e));
    expect(live).toBe(foreign);
  });
});
