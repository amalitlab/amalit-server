/**
 * #9897, slice C: the per-server check of stored addresses (scripts/db/check-stored-addresses-9897.ts). Each test plants what the check must find or must leave
 * alone, runs the script's own `main` against the worker's database, and reads its lines. Each names, in a `Mutant:` line, what makes it red.
 *  C1  every stored address of every field, written BEFORE an organization rename, opens after it (through the alias map): nothing is listed;
 *  C2  a PLANTED address that does not open is listed, in each of the nine fields, with its table, id, field and address, and the exit code is 1;
 *  C3  what is not live is not read: a finished run, a cancelled poll binding, a deleted schedule, an Agent with no boot prompt;
 *  C4  pins: the v3 and v4 pins are counted, a v4 pin still matches after the rename, a v3 pin no longer does (its shape is frozen), and the v3 pin is
 *      listed by trigger so its owner can be told;
 *  C5  it writes nothing, and it refuses an argument or a missing DATABASE_URL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { main as check } from './check-stored-addresses-9897.js';
import { captureAutomationPin, storedAutomationPin } from '../../src/modules/platform/lib/automation/pins.js';
import { runAuthContext } from '../../src/modules/auth/lib/auth/runPrincipal.js';
import { renameOrganizationMemories } from '../../src/modules/core/lib/ownerRootRename.js';
import { renameOrganizationPlatformUrns } from '../../src/modules/platform/lib/org/propagateOrgUrnRename.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../src/modules/platform/lib/workerSignature.js';

vi.mock('../../src/shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 60_000 });

const TAG = 'db.stored_addresses_check';
const OLD = 'chk-old';
const NEW = 'chk-new';
const run = async (...argv: string[]) => {
  const lines: string[] = [];
  const code = await check(argv, { env: process.env, log: (l) => lines.push(l) });
  return { code, lines, unopened: lines.filter((l) => l.startsWith(`${TAG}.unopened `)), summary: lines.at(-1)! };
};

beforeEach(async () => { await cleanDb(db); });

/** An organization with an App, an Agent and a flow memory, and one row of every table the check reads, each storing the address `hrn:node:OLD:flow:<loc>`. */
async function fixture() {
  const user = await db.user.create({ data: { handle: 'chk-owner' } });
  const org = await db.organization.create({ data: { name: 'Old', urn: OLD } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'App', urn: `${OLD}:app`, organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const memory = await db.memory.create({ data: { name: 'Flow', urn: `${OLD}:flow`, class: 'knowledge', organizationId: org.id } });
  const entry = await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved' } });
  const boot = await db.node.create({ data: { memoryId: memory.id, loc: 'boot', name: 'Boot', content: 'boot prompt' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${OLD}:runner`, name: 'runner' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  return { user, org, app, memory, entry, boot, agent, at: (loc: string) => `hrn:node:${OLD}:flow:${loc}` };
}
type F = Awaited<ReturnType<typeof fixture>>;

/** One row of each table, each with the address `addr` (the boot prompt ones with `bootAddr`). Returns the ids by table. */
async function storeEverywhere(f: F, addr: string, bootAddr = addr) {
  const run1 = await db.appRun.create({ data: { id: generateId(), appId: f.app.id, agentId: f.agent.id, userId: f.user.id, organizationId: f.org.id, triggerKind: 'MANUAL', status: 'RUNNING', entryNodeUrn: addr, curNodeUrn: addr } });
  const schedule = await db.agentSchedule.create({ data: { id: generateId(), organizationId: f.org.id, appId: f.app.id, name: 'chk-s', cron: '0 0 1 1 *', entryNodeUrn: addr } });
  const webhook = await db.agentWebhook.create({ data: { id: generateId(), organizationId: f.org.id, appId: f.app.id, name: 'chk-w', secret: 'x'.repeat(16), entryNodeUrn: addr } });
  const poll = await db.webFetchPollBinding.create({ data: { jobId: generateId(), sourceRunId: run1.id, organizationId: f.org.id, appId: f.app.id, entryNodeUrn: addr, url: 'https://example.invalid/x' } });
  const detachment = await db.triggerDetachment.create({ data: { id: generateId(), kind: 'schedule', triggerId: schedule.id, organizationId: f.org.id, appId: f.app.id, memoryId: f.memory.id, entryNodeUrn: addr, priorState: {}, transferredAt: new Date(), detachedAt: new Date(), detachedBy: f.user.id } });
  await db.agent.update({ where: { id: f.agent.id }, data: { bootPromptUrn: bootAddr, bootPromptNodeId: f.boot.id } });
  await db.appAgent.update({ where: { appId_agentId: { appId: f.app.id, agentId: f.agent.id } }, data: { bootPromptUrn: bootAddr, bootPromptNodeId: f.boot.id } });
  await db.appAgentCustomization.create({ data: { appId: f.app.id, agentId: f.agent.id, bootPromptUrn: bootAddr, bootPromptNodeId: f.boot.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: f.app.id, agentId: f.agent.id, name: 'W', slug: 'w', bootPromptUrn: bootAddr, bootPromptNodeId: f.boot.id } });
  return { run: run1.id, schedule: schedule.id, webhook: webhook.id, poll: poll.jobId, detachment: detachment.id, agent: f.agent.id, appAgent: `${f.app.id}/${f.agent.id}`, customization: `${f.app.id}/${f.agent.id}`, worker: worker.id };
}

/** An organization rename as production does it (memories, Agents and Apps, then the organization row), aliases recorded. */
async function renameOrg(f: F, to = NEW) {
  await db.$transaction(async (tx) => {
    await renameOrganizationMemories(tx, f.org.id, OLD, to, f.user.id);
    await renameOrganizationPlatformUrns(tx, f.org.id, OLD, to, { createdBy: f.user.id });
    await tx.organization.update({ where: { id: f.org.id }, data: { urn: to } });
  });
}

describe('#9897 C1: an address stored before the rename opens after it', () => {
  // Mutant: the check looks an address up by its live spelling only (the alias lookup of `includeUrnTarget` replaced by a `findFirst` on the current URN): every
  // stored row is listed, so this test is red with nine lines where it expects none.
  it('lists nothing in any of the nine fields once the organization is renamed, and the exit code is 0', async () => {
    const f = await fixture();
    await storeEverywhere(f, f.at('entry'), f.at('boot'));
    const before = await run();
    expect(before.unopened).toEqual([]);
    await renameOrg(f);
    const after = await run();
    expect(after.unopened).toEqual([]);
    expect(after.code).toBe(0);
    expect(after.summary).toBe(`${TAG} read_only unopened=0 pins_no_longer_match=0 pins_unreadable=0 v3_pins=0`);
  });
});

describe('#9897 C2: a planted address that does not open is found', () => {
  const FIELDS = [
    ['app_runs', 'entry_node_urn', 'run'], ['app_runs', 'cur_node_urn', 'run'], ['agent_schedules', 'entry_node_urn', 'schedule'],
    ['agent_webhooks', 'entry_node_urn', 'webhook'], ['web_fetch_poll_bindings', 'entry_node_urn', 'poll'], ['trigger_detachments', 'entry_node_urn', 'detachment'],
    ['agents', 'boot_prompt_urn', 'agent'], ['app_agents', 'boot_prompt_urn', 'appAgent'], ['app_agent_customizations', 'boot_prompt_urn', 'customization'],
    ['workers', 'boot_prompt_urn', 'worker'],
  ] as const;

  // Mutant: the check skips a field (its generator removed): that field's row is red. Mutant: it lists every address (the lookup always null): C1 is red.
  it.each(FIELDS)('%s.%s: the planted address is listed with its table, id, field and address', async (table, field, key) => {
    const f = await fixture();
    const planted = `hrn:node:${OLD}:flow:gone-${key}`;
    const ids = await storeEverywhere(f, f.at('entry'));
    // Plant one unopened address in the one field under test.
    const bad = `hrn:node:${OLD}:nowhere:${key}`;
    if (table === 'app_runs') await db.appRun.update({ where: { id: ids.run }, data: field === 'entry_node_urn' ? { entryNodeUrn: bad } : { curNodeUrn: bad } });
    if (table === 'agent_schedules') await db.agentSchedule.update({ where: { id: ids.schedule }, data: { entryNodeUrn: bad } });
    if (table === 'agent_webhooks') await db.agentWebhook.update({ where: { id: ids.webhook }, data: { entryNodeUrn: bad } });
    if (table === 'web_fetch_poll_bindings') await db.webFetchPollBinding.update({ where: { jobId: ids.poll }, data: { entryNodeUrn: bad } });
    if (table === 'trigger_detachments') await db.triggerDetachment.update({ where: { id: ids.detachment }, data: { entryNodeUrn: bad } });
    if (table === 'agents') await db.agent.update({ where: { id: ids.agent }, data: { bootPromptUrn: bad } });
    if (table === 'app_agents') await db.appAgent.update({ where: { appId_agentId: { appId: f.app.id, agentId: f.agent.id } }, data: { bootPromptUrn: bad } });
    if (table === 'app_agent_customizations') await db.appAgentCustomization.update({ where: { appId_agentId: { appId: f.app.id, agentId: f.agent.id } }, data: { bootPromptUrn: bad } });
    if (table === 'workers') await db.worker.update({ where: { id: ids.worker }, data: { bootPromptUrn: bad } });
    void planted;
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.unopened).toHaveLength(1);
    expect(r.unopened[0]).toContain(`table=${table} `);
    expect(r.unopened[0]).toContain(`id=${ids[key]} `);
    expect(r.unopened[0]).toContain(`field=${field} `);
    expect(r.unopened[0]).toContain(`address=${JSON.stringify(bad)}`);
  });

  it('an address that is not an address at all is listed, not a crash; and a memory that was deleted no longer opens its nodes', async () => {
    const f = await fixture();
    const ids = await storeEverywhere(f, f.at('entry'));
    await db.agentSchedule.update({ where: { id: ids.schedule }, data: { entryNodeUrn: 'not an address' } });
    await db.memory.update({ where: { id: f.memory.id }, data: { deletedAt: new Date() } });
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.unopened.some((l) => l.includes('address="not an address"'))).toBe(true);
    // Every other row names the deleted memory's node, so it no longer opens either.
    expect(r.unopened.length).toBeGreaterThan(5);
  });

  it('says whether the row\'s own node id still finds the node (a live id keeps the row working)', async () => {
    const f = await fixture();
    const ids = await storeEverywhere(f, f.at('entry'));
    await db.agent.update({ where: { id: ids.agent }, data: { bootPromptUrn: `hrn:node:${OLD}:nowhere:x`, bootPromptNodeId: f.boot.id } });
    await db.agentSchedule.update({ where: { id: ids.schedule }, data: { entryNodeUrn: `hrn:node:${OLD}:nowhere:x`, entryNodeId: f.entry.id } });
    await db.agentWebhook.update({ where: { id: ids.webhook }, data: { entryNodeUrn: `hrn:node:${OLD}:nowhere:x`, entryNodeId: generateId() } });
    const r = await run();
    expect(r.unopened.find((l) => l.includes('table=agents '))).toContain('by_id=live');
    expect(r.unopened.find((l) => l.includes('table=agent_schedules '))).toContain('by_id=live');
    expect(r.unopened.find((l) => l.includes('table=agent_webhooks '))).toContain('by_id=gone');
  });
});

describe('#9897 C3: what is not live is not read', () => {
  it('a finished run, a cancelled poll binding, a deleted schedule and an Agent with no boot prompt are not listed', async () => {
    const f = await fixture();
    const ids = await storeEverywhere(f, f.at('entry'));
    const bad = `hrn:node:${OLD}:nowhere:x`;
    await db.appRun.update({ where: { id: ids.run }, data: { status: 'COMPLETED', entryNodeUrn: bad, curNodeUrn: bad } });
    await db.webFetchPollBinding.update({ where: { jobId: ids.poll }, data: { entryNodeUrn: bad, cancelledAt: new Date() } });
    await db.agentSchedule.update({ where: { id: ids.schedule }, data: { entryNodeUrn: bad, deletedAt: new Date() } });
    await db.agentWebhook.update({ where: { id: ids.webhook }, data: { entryNodeUrn: bad, deletedAt: new Date() } });
    await db.agent.update({ where: { id: ids.agent }, data: { bootPromptUrn: null, bootPromptNodeId: null } });
    expect((await run()).unopened).toEqual([]);
  });
});

describe('#9897 C4: the pins', () => {
  async function pinned(f: F) {
    await db.node.update({ where: { id: f.entry.id }, data: { content: `approved {{> ${f.at('boot')}}} {{> ${f.at('absent')}}}` } });
    const principal = runAuthContext({ id: 'chk', appId: f.app.id, userId: f.user.id, organizationId: f.org.id });
    const tenant = { organizationId: f.org.id };
    const v3 = storedAutomationPin(await captureAutomationPin(db, f.app.id, f.user.id, f.at('entry'), tenant, principal, {}, { format: 'hadron-automation-pin-v3' }));
    const v4 = storedAutomationPin(await captureAutomationPin(db, f.app.id, f.user.id, f.at('entry'), tenant, principal, {}));
    const mk = (name: string, automationPin: unknown) => db.agentSchedule.create({ data: { id: generateId(), organizationId: f.org.id, appId: f.app.id, userId: f.user.id, name, cron: '0 0 1 1 *', entryNodeUrn: f.at('entry'), entryNodeId: f.entry.id, automationPin: automationPin as never } });
    return { s3: await mk('pin-v3', v3), s4: await mk('pin-v4', v4), none: await mk('no-pin', null) };
  }

  // Mutant: the pin count reads only v4 (the v3 branch removed): the v3 count is 0. Mutant: the recapture is skipped (no_longer_match stays 0 after the rename).
  it('counts the v3 and v4 pins; both match before the rename; after it the v4 pin still matches and the v3 pin does not', async () => {
    const f = await fixture();
    const { s3, s4 } = await pinned(f);
    const before = await run();
    expect(before.lines).toContain(`${TAG}.pins triggers=3 v3=1 v4=1 unadopted=1 unreadable=0 no_longer_match=0`);
    expect(before.code).toBe(0);
    await renameOrg(f);
    const after = await run();
    expect(after.lines).toContain(`${TAG}.pins triggers=3 v3=1 v4=1 unadopted=1 unreadable=0 no_longer_match=1`);
    const lost = after.lines.filter((l) => l.startsWith(`${TAG}.pin_no_longer_matches `));
    expect(lost).toHaveLength(1);
    expect(lost[0]).toContain(`id=${s3.id} `);
    expect(lost[0]).toContain('format=v3');
    expect(lost[0]).not.toContain(s4.id);
    expect(after.code).toBe(1);
    // The v3 pin is listed by trigger, with its App and organization, so its owner can be told before the rename.
    expect(after.lines).toContain(`${TAG}.v3_pin kind=SCHEDULE id=${s3.id} app=${f.app.id} org=${f.org.id}`);
  });

  it('a pin whose hash does not match its content is unreadable and listed; one that is not a pin at all is unadopted', async () => {
    const f = await fixture();
    const { s4, none } = await pinned(f);
    await db.agentSchedule.update({ where: { id: s4.id }, data: { automationPin: { ...((await db.agentSchedule.findUniqueOrThrow({ where: { id: s4.id } })).automationPin as object), hash: 'tampered' } } });
    await db.agentSchedule.update({ where: { id: none.id }, data: { automationPin: { format: 'hadron-automation-pin-v4', hash: 'x' } } });
    const r = await run();
    expect(r.lines.some((l) => l.startsWith(`${TAG}.pin_unreadable kind=SCHEDULE id=${s4.id} `))).toBe(true);
    expect(r.lines).toContain(`${TAG}.pins triggers=3 v3=1 v4=0 unadopted=1 unreadable=1 no_longer_match=0`);
    expect(r.code).toBe(1);
  });
});

describe('#9897 C5: it writes nothing and is strict about its arguments', () => {
  it('leaves every row it read as it was, and refuses an argument and a missing DATABASE_URL', async () => {
    const f = await fixture();
    await storeEverywhere(f, f.at('entry'));
    await renameOrg(f);
    const snapshot = async () => JSON.stringify([
      await db.appRun.findMany({ orderBy: { id: 'asc' } }), await db.agentSchedule.findMany({ orderBy: { id: 'asc' } }),
      await db.agentWebhook.findMany({ orderBy: { id: 'asc' } }), await db.agent.findMany({ orderBy: { id: 'asc' } }),
      await db.urnAlias.count(), await db.node.count(), await db.memory.count(),
    ]);
    const before = await snapshot();
    await run();
    expect(await snapshot()).toBe(before);
    const lines: string[] = [];
    expect(await check(['--apply'], { env: process.env, log: (l) => lines.push(l) })).toBe(2);
    expect(await check([], { env: {}, log: (l) => lines.push(l) })).toBe(2);
    expect(lines).toEqual([expect.stringContaining(`${TAG}.usage`), `${TAG}.database_url_missing`]);
  });
});
