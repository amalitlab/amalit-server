/**
 * amalit-server#9898: `organizationRenamePreview`, a read-only preview of an organization rename (gate items (1)-(7)).
 * The preview and the rename choose their rows with one plan builder; these tests run the preview, then the rename, and
 * compare. Item 6 (what still holds the old address) is counted from the list of stored fields the #9897 slice C check script reads
 * (`STORED_ADDRESS_FIELDS`): a count per field and the v3 pins that name the old root. That the counts equal what the script reads is pinned in
 * scripts/db/check-stored-addresses-9897.test.ts (a test under src cannot import a script).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey } from '../../../../../composition/rateClassTable.js';
import { STORED_ADDRESS_FIELDS, addressUnderRoot } from '../../../lib/org/storedAddressFields.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { captureAutomationPin, storedAutomationPin } from '../../../lib/automation/pins.js';
import { runAuthContext } from '../../../../auth/lib/auth/runPrincipal.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { previewOrganizationRename, RENAME_PREVIEW_NOTICE, RENAME_PREVIEW_STATEMENT_TIMEOUT_MS, type OrganizationRenamePreview } from '../../../lib/org/organizationRenamePreview.js';

const ORG = 'rp9898.example';
const NEW = 'rp9898-new.example';
let orgId: string;
let admin: { id: string };
let contributor: { id: string };
let outsider: { id: string };
let handleUser: { id: string };

const as = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<OrganizationRenamePreview>>;
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ urn: string }>>;
const preview = (urn: string, userId = admin.id) => Q.organizationRenamePreview(null, { ref: orgId, urn }, as(userId));
const rename = (urn: string, userId = admin.id) => M.updateOrganization(null, { ref: orgId, urn }, as(userId));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).name; }
};

/** Every row a preview could write, by table: it must leave each exactly as it was. */
async function everything() {
  const [principals, aliases, memories, agents, apps, orgs] = await Promise.all([
    db.principal.findMany({ orderBy: { id: 'asc' }, select: { id: true, name: true, status: true } }),
    db.urnAlias.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true, replacedByUrn: true } }),
    db.memory.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.agent.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.app.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.organization.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true, principalId: true } }),
  ]);
  return { principals, aliases, memories, agents, apps, orgs };
}

beforeEach(async () => {
  await cleanDb(db);
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 989800 + n, githubUsername: `rp-${name}`, handle: `rp-${name}` } });
  admin = await mk(1, 'admin'); contributor = await mk(2, 'contributor'); outsider = await mk(3, 'outsider');
  // A user who holds their handle in the principal pool: a private memory rooted under it stays where it is.
  handleUser = await mk(4, 'handle');
  const principal = await db.principal.create({ data: { name: 'rp-handle', kind: 'user', status: 'active' } });
  await db.user.update({ where: { id: handleUser.id }, data: { principalId: principal.id } });

  const org = await M.createOrganization(null, { name: 'Rename preview', urn: ORG }, as(admin.id)) as unknown as { id: string };
  orgId = org.id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: contributor.id, role: 'CONTRIBUTOR' },
    { organizationId: orgId, userId: handleUser.id, role: 'CONTRIBUTOR' },
  ] });
  const memory = (urn: string, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { id: generateId(), name: urn, urn, class: 'knowledge', organizationId: orgId, ...extra } as never });
  const m1 = await memory(`${ORG}::m1`);
  await memory(`${ORG}::m2`);
  // A drifted prefix (an old rename that predated the cascade): the rename heals it, so it moves too.
  await memory('rp9898-older.example::drifted');
  await memory('rp-handle::notes', { class: 'private', userId: handleUser.id });
  // An older alias of m1: the rename writes a new one for its current address and leaves this one.
  await db.urnAlias.create({ data: { urn: 'rp9898-ancient.example:m1', entityType: 'MEMORY', entityId: m1.id, reason: 'RENAME', replacedByUrn: `${ORG}:m1` } });
  const agent = await db.agent.create({ data: { name: 'A1', urn: `${ORG}::a1`, organizationId: orgId } });
  await db.agent.create({ data: { name: 'A2', urn: `${ORG}::a2`, organizationId: orgId } });
  const app = await db.app.create({ data: { name: 'App', urn: `${ORG}::app`, organizationId: orgId } });
  // Stored addresses under the old root, in two schemes: the rename leaves them, and they resolve through the alias.
  for (const entryNodeUrn of [`ama:node:${ORG}:m1:flow`, `${ORG}::m2::flow:start`]) {
    await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn, status: 'RUNNING' } as never });
  }
  // Another organization's run: its address is not under the old root.
  await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: 'ama:node:elsewhere.example:m1:flow', status: 'RUNNING' } as never });
});

describe('#9898 (2) the preview counts what the rename then changes', () => {
  it('memories, Agents, Apps, aliases written; the private memory under a handle stays; stored addresses keep the old root', async () => {
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([]);
    expect(seen.notice).toBe(RENAME_PREVIEW_NOTICE);
    expect(seen.privateMemoriesLeftUnderHandle).toBe(1);

    const before = await everything();
    await rename(NEW);
    const after = await everything();
    const moved = <T extends { id: string; urn: string }>(a: T[], b: T[]) => b.filter((r) => a.find((x) => x.id === r.id)?.urn !== r.urn).length;
    const written = after.aliases.filter((a) => a.replacedByUrn === NEW || a.replacedByUrn?.startsWith(`${NEW}:`)).length;
    expect({ memories: seen.memories, agents: seen.agents, apps: seen.apps, aliasesWritten: seen.aliasesWritten }).toEqual({
      memories: moved(before.memories, after.memories), agents: moved(before.agents, after.agents), apps: moved(before.apps, after.apps),
      aliasesWritten: written,
    });
    // The fixture's own numbers, so the comparison is not of two zeros.
    expect([seen.memories, seen.agents, seen.apps, seen.aliasesWritten]).toEqual([3, 2, 1, 7]);
    expect(after.memories.find((m) => m.urn === 'rp-handle::notes')).toBeDefined();
    // The older alias is left as it was.
    expect(after.aliases.filter((a) => a.urn === 'rp9898-ancient.example:m1')).toEqual(before.aliases.filter((a) => a.urn === 'rp9898-ancient.example:m1'));
    // What still holds the old address afterwards: as the preview said.
    const stillOld = await db.appRun.count({ where: { OR: [{ entryNodeUrn: { startsWith: `ama:node:${ORG}:` } }, { entryNodeUrn: { startsWith: `${ORG}:` } }] } });
    expect(stillOld).toBe(2);
  });

  it('the same name: no rename of any address, no blocker', async () => {
    const seen = await preview(ORG);
    expect(seen).toMatchObject({ blockers: [], memories: 0, agents: 0, apps: 0, aliasesWritten: 0 });
  });
});

describe('#9898 (6) what still holds the old address: counted from the check script\'s field list, pinned to what it reads', () => {
  const OLD_PLANT = (loc: string) => `hrn:node:${ORG}:m1:${loc}`;
  const counts = (seen: OrganizationRenamePreview) => Object.fromEntries((seen.storedAddresses ?? []).map((c) => [`${c.table}.${c.field}`, c.count]));

  /** One live row of every stored field holding an address under the old root, and the rows that must not be counted. */
  async function plant() {
    const app = (await db.app.findFirstOrThrow({ where: { organizationId: orgId } }));
    const agent = (await db.agent.findFirstOrThrow({ where: { organizationId: orgId } }));
    const run = (await db.appRun.findFirstOrThrow({ where: { organizationId: orgId, status: 'RUNNING' } }));
    const node = await db.node.create({ data: { memoryId: (await db.memory.findFirstOrThrow({ where: { organizationId: orgId } })).id, loc: 'boot', name: 'Boot', content: 'x' } });
    await db.appRun.update({ where: { id: run.id }, data: { curNodeUrn: OLD_PLANT('cur') } });
    const common = { organizationId: orgId, appId: app.id } as const;
    const schedule = await db.agentSchedule.create({ data: { id: generateId(), ...common, name: 'rp-s', cron: '0 0 1 1 *', entryNodeUrn: OLD_PLANT('s') } });
    const webhook = await db.agentWebhook.create({ data: { id: generateId(), ...common, name: 'rp-w', secret: 'x'.repeat(16), entryNodeUrn: OLD_PLANT('w') } });
    const poll = await db.webFetchPollBinding.create({ data: { jobId: generateId(), sourceRunId: run.id, ...common, entryNodeUrn: OLD_PLANT('p'), url: 'https://example.invalid/x' } });
    await db.triggerDetachment.create({ data: { id: generateId(), kind: 'schedule', triggerId: schedule.id, ...common, memoryId: node.memoryId, entryNodeUrn: OLD_PLANT('d'), priorState: {}, transferredAt: new Date(), detachedAt: new Date(), detachedBy: admin.id } });
    await db.agent.update({ where: { id: agent.id }, data: { bootPromptUrn: OLD_PLANT('boot'), bootPromptNodeId: node.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id, bootPromptUrn: OLD_PLANT('boot'), bootPromptNodeId: node.id } });
    await db.appAgentCustomization.create({ data: { appId: app.id, agentId: agent.id, bootPromptUrn: OLD_PLANT('boot'), bootPromptNodeId: node.id } });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'W', slug: 'w', bootPromptUrn: OLD_PLANT('boot'), bootPromptNodeId: node.id } });
    // Not counted: a finished run, a cancelled poll binding, a deleted schedule, and a live schedule of another organization that names the old root.
    await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: OLD_PLANT('done'), status: 'COMPLETED' } as never });
    await db.webFetchPollBinding.create({ data: { jobId: generateId(), sourceRunId: run.id, ...common, entryNodeUrn: OLD_PLANT('cancelled'), url: 'https://example.invalid/y', cancelledAt: new Date() } });
    await db.agentSchedule.create({ data: { id: generateId(), ...common, name: 'rp-del', cron: '0 0 1 1 *', entryNodeUrn: OLD_PLANT('deleted'), deletedAt: new Date() } });
    const other = await db.organization.create({ data: { name: 'Other', urn: 'rp9898-other.example' } });
    const otherApp = await db.app.create({ data: { name: 'OApp', urn: 'rp9898-other.example::app', organizationId: other.id } });
    await db.agentSchedule.create({ data: { id: generateId(), organizationId: other.id, appId: otherApp.id, name: 'rp-foreign', cron: '0 0 1 1 *', entryNodeUrn: OLD_PLANT('foreign') } });
    // The other organization holds a live row of EVERY field naming the old root: none may be counted (tenant scope, field by field).
    const otherAgent = await db.agent.create({ data: { name: 'OA', urn: 'rp9898-other.example::oa', organizationId: other.id, bootPromptUrn: OLD_PLANT('foreign'), bootPromptNodeId: node.id } });
    const oc = { organizationId: other.id, appId: otherApp.id } as const;
    const otherRun = await db.appRun.create({ data: { id: generateId(), ...oc, agentId: otherAgent.id, triggerKind: 'MANUAL', entryNodeUrn: OLD_PLANT('foreign'), curNodeUrn: OLD_PLANT('foreign'), status: 'RUNNING' } as never });
    await db.agentWebhook.create({ data: { id: generateId(), ...oc, name: 'rp-foreign-w', secret: 'z'.repeat(16), entryNodeUrn: OLD_PLANT('foreign') } });
    await db.webFetchPollBinding.create({ data: { jobId: generateId(), sourceRunId: otherRun.id, ...oc, entryNodeUrn: OLD_PLANT('foreign'), url: 'https://example.invalid/f' } });
    await db.triggerDetachment.create({ data: { id: generateId(), kind: 'schedule', triggerId: generateId(), ...oc, memoryId: node.memoryId, entryNodeUrn: OLD_PLANT('foreign'), priorState: {}, transferredAt: new Date(), detachedAt: new Date(), detachedBy: admin.id } });
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: otherAgent.id, bootPromptUrn: OLD_PLANT('foreign'), bootPromptNodeId: node.id } });
    await db.appAgentCustomization.create({ data: { appId: otherApp.id, agentId: otherAgent.id, bootPromptUrn: OLD_PLANT('foreign'), bootPromptNodeId: node.id } });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: otherApp.id, agentId: otherAgent.id, name: 'OW', slug: 'ow', bootPromptUrn: OLD_PLANT('foreign'), bootPromptNodeId: node.id } });
    // Not live, in this organization: a finished run that also holds a current address, a deleted webhook, a deleted Agent with a boot prompt.
    await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: OLD_PLANT('done2'), curNodeUrn: OLD_PLANT('done2'), status: 'FAILED' } as never });
    await db.agentWebhook.create({ data: { id: generateId(), ...common, name: 'rp-del-w', secret: 'd'.repeat(16), entryNodeUrn: OLD_PLANT('deleted'), deletedAt: new Date() } });
    const gone = await db.agent.findFirstOrThrow({ where: { organizationId: orgId, id: { not: agent.id } } });
    await db.agent.update({ where: { id: gone.id }, data: { bootPromptUrn: OLD_PLANT('gone'), bootPromptNodeId: node.id, deletedAt: new Date() } });
    return { app, agent, schedule, webhook, poll, node, other, otherApp };
  }

  // Mutant: the preview goes back to "not counted" (null): every row of this group is red. Mutant: a field left out of the preview's list: its row is red.
  it('counts every stored field, once per live row of the organization, and names each field of the script\'s list', async () => {
    await plant();
    const seen = await preview(NEW);
    expect(seen.oldAddressNotCountedReason).toBeNull();
    expect(seen.storedAddresses!.map((c) => `${c.table}.${c.field}`)).toEqual(STORED_ADDRESS_FIELDS.map((f) => `${f.table}.${f.field}`));
    expect(counts(seen)).toEqual({
      'app_runs.entry_node_urn': 2, 'app_runs.cur_node_urn': 1, 'agent_schedules.entry_node_urn': 1, 'agent_webhooks.entry_node_urn': 1,
      'webfetch_poll_bindings.entry_node_urn': 1, 'trigger_detachments.entry_node_urn': 1, 'agents.boot_prompt_urn': 1,
      'app_agents.boot_prompt_urn': 1, 'app_agent_customizations.boot_prompt_urn': 1, 'workers.boot_prompt_urn': 1,
    });
  });

  // Mutant: the v4 branch counted too (the format test removed): the v4 pin makes it 2. Mutant: nodes not read (only the entry): the second v3 row is red.
  it('pinsChanged counts the v3 pins that name the old root (its entry or any node of its graph) and not a v4 pin, a pin elsewhere or a deleted trigger', async () => {
    const { app, agent } = await plant();
    const plant2 = async () => { const other = await db.organization.findFirstOrThrow({ where: { urn: 'rp9898-other.example' } }); return { other, otherApp: await db.app.findFirstOrThrow({ where: { organizationId: other.id } }) }; };
    const principal = runAuthContext({ id: 'rp', appId: app.id, userId: admin.id, organizationId: orgId });
    const memory = await db.memory.findFirstOrThrow({ where: { organizationId: orgId, urn: `${ORG}::m1` } });
    const entry = await db.node.create({ data: { memoryId: memory.id, loc: 'flow', name: 'Flow', isRunnable: true, content: 'approved' } });
    const address = `hrn:node:${ORG}::m1:flow`;
    void agent;
    const capture = async (format: 'hadron-automation-pin-v3' | 'hadron-automation-pin-v4') =>
      storedAutomationPin(await captureAutomationPin(db, app.id, admin.id, entry.id, { organizationId: orgId }, principal, {}, { format }));
    const v3 = await capture('hadron-automation-pin-v3');
    const v4 = await capture('hadron-automation-pin-v4');
    const mk = (name: string, pin: unknown, extra: Record<string, unknown> = {}) => db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, name, cron: '0 0 1 1 *', entryNodeUrn: address, automationPin: pin as never, ...extra } });
    expect((await preview(NEW)).pinsChanged).toBe(0);
    await mk('rp-v3', v3);
    await mk('rp-v4', v4);
    await mk('rp-v3-deleted', v3, { deletedAt: new Date() });
    // A v3 WEBHOOK pin counts (the pin loop reads webhooks too); a deleted one and another organization's v3 schedule do not.
    const hook = (name: string, extra: Record<string, unknown> = {}) => db.agentWebhook.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, name, secret: generateId().padEnd(16, 'h'), entryNodeUrn: address, automationPin: v3 as never, ...extra } });
    await hook('rp-hook-v3');
    await hook('rp-hook-v3-deleted', { deletedAt: new Date() });
    const { other, otherApp } = await plant2();
    await db.agentSchedule.create({ data: { id: generateId(), organizationId: other.id, appId: otherApp.id, name: 'rp-foreign-v3', cron: '0 0 1 1 *', entryNodeUrn: address, automationPin: v3 as never } });
    // A v4-format pin whose entry text names the old root anyway: a rename does not change a v4 pin, so it is not counted.
    await mk('rp-v4-planted', { ...(v4 as unknown as Record<string, unknown>), entry: address });
    // A v3 pin whose entry is elsewhere but one node of whose graph is under the old root, and one wholly elsewhere.
    const nodes = v3 && (v3 as unknown as { nodes: Record<string, { urn: string; hash: string }> }).nodes;
    const pin = v3 as unknown as Record<string, unknown>;
    await mk('rp-v3-node', { ...pin, entry: 'hrn:node:elsewhere.example:m:x' });
    await mk('rp-v3-elsewhere', { ...pin, entry: 'hrn:node:elsewhere.example:m:x', nodes: Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, { ...n, urn: 'hrn:node:elsewhere.example:m:y' }])) });
    const seen = await preview(NEW);
    expect(seen.pinsChanged).toBe(3);
    // The same answer for an invalid name and the counts are not 0 there either: they do not depend on the new name.
    expect((await preview('bad:name')).pinsChanged).toBe(3);
  });

  it('the matcher: the bare and any-scheme forms, case-folded; not another root that starts the same, and not an address that merely contains :node: later', async () => {
    const app = await db.app.findFirstOrThrow({ where: { organizationId: orgId } });
    const run = await db.appRun.findFirstOrThrow({ where: { organizationId: orgId, status: 'RUNNING' } });
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: orgId } });
    const mk = (entryNodeUrn: string) => db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn, status: 'PENDING' } as never });
    for (const a of [`HRN:NODE:${ORG.toUpperCase()}:m:x`, `zz+1.x-y:node:${ORG}:m:x`, `${ORG.toUpperCase()}:m:x`]) await mk(a);
    for (const a of [`${ORG}2:m:x`, `hrn:node:${ORG}2:m:x`, `hrn:node:elsewhere.example:node:${ORG}:m:x`, `1bad:node:${ORG}:m:x`, `${ORG.replace('.', '_')}:m:x`]) await mk(a);
    void run;
    // The fixture's two RUNNING runs hold the old root too: 2 + the three written here as matching.
    expect(counts(await preview(NEW))['app_runs.entry_node_urn']).toBe(5);
  });

  // Mutant: the matcher is a LIKE on the root (`_` and `%` become wildcards): `a_b.example` then also matches `axb.example:...`.
  it('the matcher treats the root as text: an underscore or a percent sign in it matches only itself', async () => {
    const [row] = await db.$queryRaw<{ hit: boolean; wild: boolean; pct: boolean; scheme: boolean }[]>(Prisma.sql`
      SELECT ${addressUnderRoot(Prisma.sql`'hrn:node:a_b.example:m:x'`, 'A_B.example')} AS hit,
             ${addressUnderRoot(Prisma.sql`'axb.example:m:x'`, 'a_b.example')} AS wild,
             ${addressUnderRoot(Prisma.sql`'anything.example:m:x'`, '%')} AS pct,
             ${addressUnderRoot(Prisma.sql`'hrn:node:a_b.example:m:x'`, 'a_b.example')} AS scheme`);
    expect(row).toEqual({ hit: true, wild: false, pct: false, scheme: true });
  });

  it('the same name changes no address: every field 0 and no pin (the rename does nothing); an invalid or a taken name still counts what the organization has', async () => {
    await plant();
    const same = await preview(ORG);
    expect(same.oldAddressNotCountedReason).toBeNull();
    expect(Object.values(counts(same)).every((n) => n === 0)).toBe(true);
    expect(same.pinsChanged).toBe(0);
    for (const urn of ['bad:name', 'platform']) {
      const seen = await preview(urn);
      expect(counts(seen)['app_runs.entry_node_urn']).toBe(2);
      expect(seen.oldAddressNotCountedReason).toBeNull();
    }
  });

  it('what the preview counted is what is left holding the old address after the rename (the stored fields are not rewritten)', async () => {
    await plant();
    const seen = await preview(NEW);
    await rename(NEW);
    const still = await db.appRun.count({ where: { organizationId: orgId, status: { in: ['PENDING', 'RUNNING'] }, OR: [{ entryNodeUrn: { startsWith: `hrn:node:${ORG}:` } }, { entryNodeUrn: { startsWith: `ama:node:${ORG}:` } }, { entryNodeUrn: { startsWith: `${ORG}:` } }] } });
    expect(counts(seen)['app_runs.entry_node_urn']).toBe(still);
    expect(still).toBe(2);
  });
});

describe('#9898 (1) it writes nothing, in a read-only transaction', () => {
  it('the transaction is READ ONLY, and no row changes', async () => {
    let readOnly: string | undefined;
    const watched = new Proxy(db, { get: (t, p) => p === '$transaction'
      ? (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => t.$transaction(async (tx) => {
        const out = await fn(tx);
        readOnly = (await tx.$queryRaw<{ transaction_read_only: string }[]>`SHOW transaction_read_only`)[0]?.transaction_read_only;
        return out;
      }, opts as never)
      : (t as unknown as Record<string | symbol, unknown>)[p] }) as PrismaClient;
    const before = await everything();
    await previewOrganizationRename(watched, orgId, NEW);
    expect(readOnly).toBe('on');
    expect(await everything()).toEqual(before);
  });
});

describe('#9898 (1) every statement of the preview runs under its time limit', () => {
  it('the statement_timeout is set right after READ ONLY, before the first plan query, and holds to the end', async () => {
    const statements: string[] = [];
    let timeoutAtEnd: string | undefined;
    const record = (tx: object) => new Proxy(tx, { get: (t, p) => {
      const v = (t as Record<string | symbol, unknown>)[p];
      if ((p === '$queryRaw' || p === '$executeRaw') && typeof v === 'function') {
        return (strings: TemplateStringsArray | { strings: readonly string[] }, ...values: unknown[]) => {
          // The tagged form gives the strings; the counts of item 6 pass a composed `Prisma.sql`, which carries them.
          const parts = Array.isArray(strings) ? (strings as unknown as string[]) : (strings as { strings: readonly string[] }).strings;
          statements.push(parts.join('?').replace(/\s+/g, ' ').trim());
          return (v as (...a: unknown[]) => unknown).call(t, strings, ...values);
        };
      }
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    } });
    const watched = new Proxy(db, { get: (t, p) => p === '$transaction'
      ? (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => t.$transaction(async (tx) => {
        const out = await fn(record(tx));
        timeoutAtEnd = (await tx.$queryRaw<{ statement_timeout: string }[]>`SHOW statement_timeout`)[0]?.statement_timeout;
        return out;
      }, opts as never)
      : (t as unknown as Record<string | symbol, unknown>)[p] }) as PrismaClient;
    await previewOrganizationRename(watched, orgId, NEW);
    expect(statements[0]).toBe('SET TRANSACTION READ ONLY');
    expect(statements[1]).toMatch(/^SELECT set_config\('statement_timeout', \?, true\)$/);
    // The plan queries (memories, Agents, Apps) all come after it, and there are some.
    const firstPlan = statements.findIndex((q) => /\bFROM (memories|agents|apps)\b/.test(q));
    expect(firstPlan).toBeGreaterThan(1);
    expect(timeoutAtEnd).toBe(`${RENAME_PREVIEW_STATEMENT_TIMEOUT_MS / 1000}s`);
  });
});

describe('#9898 (4) what stops the rename: taken, never reserved and never whose; not valid', () => {
  it('an invalid name is INVALID, with nothing planned', async () => {
    const before = await everything();
    const seen = await preview('bad:name');
    expect(seen.blockers).toEqual([{ reason: 'INVALID', subject: 'NAME', count: 1 }]);
    expect([seen.memories, seen.agents, seen.apps]).toEqual([0, 0, 0]);
    expect(await everything()).toEqual(before);
    expect(await codeOf(rename('bad:name'))).not.toBe('NO_ERROR');
  });

  it('a fixed word (platform) is not a valid name, for the preview as for the rename', async () => {
    expect((await preview('platform')).blockers).toEqual([{ reason: 'INVALID', subject: 'NAME', count: 1 }]);
    expect(await codeOf(rename('platform'))).not.toBe('NO_ERROR');
  });

  it('a reserved name and another owner\'s name both read TAKEN, with the same answer', async () => {
    const other = await M.createOrganization(null, { name: 'Someone Else Co', urn: 'rp9898-other.example' }, as(outsider.id)) as unknown as { id: string; urn: string };
    expect(other.urn).toBe('rp9898-other.example');
    const before = await everything();
    // A word the server's list reserves (the fixed words, `platform` among them, are not valid names at all: see below).
    const reserved = await preview('staging');
    const held = await preview('rp9898-other.example');
    expect(reserved.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(held.blockers).toEqual(reserved.blockers);
    // Never which rule, nor whose: no "reserved", and nothing of the other owner (their handle, id, organization or its name).
    const said = JSON.stringify([reserved, held]);
    for (const secret of ['reserved', 'rp-outsider', outsider.id, other.id, 'Someone Else']) expect(said).not.toContain(secret);
    expect(await everything()).toEqual(before);
    expect(await codeOf(rename('rp9898-other.example'))).not.toBe('NO_ERROR');
  });

  it('a name only another organization\'s urn holds (no principal) is TAKEN, as the rename then refuses it', async () => {
    // An organization that never got a principal: its root is held by organizations.urn alone, not by the principal pool.
    await db.organization.create({ data: { name: 'No principal', urn: 'rp9898-noprincipal.example' } });
    expect(await db.principal.count({ where: { name: 'rp9898-noprincipal.example' } })).toBe(0);
    const before = await everything();
    const seen = await preview('rp9898-noprincipal.example');
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(JSON.stringify(seen)).not.toContain('No principal');
    expect(await codeOf(rename('rp9898-noprincipal.example'))).toBe('CONFLICT');
    expect(await everything()).toEqual(before);
  });

  it('a name another owner holds says nothing about that owner\'s rows: the same answer whether a slug exists there or not', async () => {
    // Two other organizations; only the first has a memory and an Agent under the slugs this organization moves (m1, a1).
    const present = await db.organization.create({ data: { name: 'Has slugs', urn: 'rp9898-present.example' } });
    await db.organization.create({ data: { name: 'No slugs', urn: 'rp9898-absent.example' } });
    await db.memory.create({ data: { id: generateId(), name: 'secret', urn: 'rp9898-present.example::m1', class: 'knowledge', organizationId: present.id } as never });
    await db.agent.create({ data: { name: 'Secret', urn: 'rp9898-present.example::a1', organizationId: present.id } });
    const withSlugs = await preview('rp9898-present.example');
    const without = await preview('rp9898-absent.example');
    expect(withSlugs.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(withSlugs.blockers).toEqual(without.blockers);
    expect({ ...withSlugs, newUrn: '' }).toEqual({ ...without, newUrn: '' });
  });

  it('two moving rows given the same new address are TAKEN (ADDRESS), and the rename then refuses and changes nothing', async () => {
    // The drifted memory moves to `${NEW}::drifted`; so would this one: two moving rows, one new address.
    await db.memory.create({ data: { id: generateId(), name: 'twin', urn: `${ORG}::drifted`, class: 'knowledge', organizationId: orgId } as never });
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'ADDRESS', count: 1 }]);
    const before = await everything();
    expect(await codeOf(rename(NEW))).not.toBe('NO_ERROR');
    expect(await everything()).toEqual(before);
  });

  it('a new address another row already holds is TAKEN (ADDRESS), and the rename then refuses and changes nothing', async () => {
    const elsewhere = await M.createOrganization(null, { name: 'Elsewhere', urn: 'rp9898-elsewhere.example' }, as(outsider.id)) as unknown as { id: string };
    await db.memory.create({ data: { id: generateId(), name: 'squatter', urn: `${NEW}::m1`, class: 'knowledge', organizationId: elsewhere.id } as never });
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'ADDRESS', count: 1 }]);
    const before = await everything();
    expect(await codeOf(rename(NEW))).not.toBe('NO_ERROR');
    expect(await everything()).toEqual(before);
  });
});

describe('#9898 (3) only someone who may rename the organization sees it, with the rename\'s refusal', () => {
  it('a contributor and an outsider get exactly the refusal updateOrganization gives them', async () => {
    for (const userId of [contributor.id, outsider.id]) {
      const refused = await codeOf(rename(NEW, userId));
      expect(refused).not.toBe('NO_ERROR');
      expect(await codeOf(preview(NEW, userId))).toBe(refused);
    }
  });
});

describe('#9898 (7) its rate class', () => {
  it('is a charged FAN_OUT_READS query (count-only)', () => {
    expect(RATE_CLASS_TABLE.get(rateKey('Query', 'organizationRenamePreview'))).toMatchObject({ status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true });
  });
});
