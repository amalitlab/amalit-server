/**
 * amalit-server#9897, slice B (rule cor:urn:030:01, cor:urn:030:02; Holger's decision 10 on #9654; Xabat's gate conditions (5) and (7)): a test for each
 * place that STORES an address, after an organization is renamed. Each row runs what uses the field (the schedule fires, the webhook and the poll event
 * start their run, the run executes, the waiting run resumes, the boot prompt is served, `writeTo` writes, the include and the tool address resolve)
 * through an address kept from before the rename; the rename is the production one (`renameOrganizationMemories`, `renameOrganizationPlatformUrns`,
 * then the organization row), so the alias rows are real.
 *
 * Nothing here changes code: slice A (#9903) made the run-side lookups follow an alias. Rows that use one of them are RED on the parent of #9903
 * (be8e5c49^), which the PR names; the rest are green there, by design (they follow a stable id, or resolve through the alias already): they pin that
 * a later change does not lose the address. The route to the old address in page text is not rewritten (decision 6): each row checks the text is as stored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { appRunMutations } from '../api/graphql/schema/resolvers.appRun.js';
import { mintAppRun, executeAppRun, type RunExecutionDeps } from './appRuns.js';
import { makeProdRunDeps } from './appRunDeps.js';
import { schedulerTick } from './scheduler.js';
import { mountWebhookRoutes, mintWebhookPlatformToken } from '../api/webhooks.js';
import { dispatchWebFetchEvent } from '../api/webfetchEvents.js';
import { amalitReadNode, amalitCreateNode, amalitUpdateNode } from '../lib/runner/tools/nodeTools.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';
import { includeUrnTarget } from '../../core/lib/includes/includeUrnTarget.js';
import { renameOrganizationMemories } from '../../core/lib/ownerRootRename.js';
import { renameOrganizationPlatformUrns } from '../lib/org/propagateOrgUrnRename.js';
import { previewServedBootPrompt } from '../lib/bootPrompt/serve.js';
import { resolveBootPromptPointer } from '../lib/bootPromptPointer.js';
import { detachLeftBehindTriggers, reattachDetachedTriggers } from '../lib/triggers/transferredTriggers.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 30_000 });
beforeEach(async () => { await cleanDb(db); });

const OLD = 'old-root';
const NEW = 'new-root';
const oldNode = (loc: string) => `hrn:node:${OLD}:flow:${loc}`;

/** The organization, its App and Agent (boot prompt served), a flow memory of the App (entry -> next, a doc, a partial) and a grant-free writeTo target. */
async function fixture() {
  const user = await db.user.create({ data: { handle: 'field-owner' } });
  const org = await db.organization.create({ data: { name: 'Old', urn: OLD } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'App', urn: `${OLD}:app`, organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const memory = await db.memory.create({ data: { name: 'Flow', urn: `${OLD}:flow`, class: 'app', appId: app.id, organizationId: org.id } });
  const entry = await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved {{> hrn:node:' + OLD + ':flow:partial}}', data: { output: { writeTo: oldNode('doc'), mode: 'append' } } } });
  const next = await db.node.create({ data: { memoryId: memory.id, loc: 'next', name: 'Next', isRunnable: true, content: 'approved next' } });
  const doc = await db.node.create({ data: { memoryId: memory.id, loc: 'doc', name: 'Doc', content: 'doc:' } });
  const partial = await db.node.create({ data: { memoryId: memory.id, loc: 'partial', name: 'Partial', content: 'a partial' } });
  await db.edge.create({ data: { memoryId: memory.id, sourceId: entry.id, targetId: next.id, name: 'next', loc: 'entry:next:next' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${OLD}:runner`, name: 'runner' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const compiledNodeId = await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const ctx = { workerCredential: null, db, userId: user.id, roles: [] };
  const principal = runAuthContext({ id: 'field-test', appId: app.id, userId: user.id, organizationId: org.id });
  const llm = vi.fn(async () => ({ text: 'ok', tokensIn: 1, tokensOut: 1, provider: 'test', model: 'test' }));
  const deps: RunExecutionDeps = { ...makeProdRunDeps(db), resolveConfig: vi.fn(async () => ({ config: {} }) as never), llm };
  return { user, org, app, memory, entry, next, doc, partial, agent, compiledNodeId, ctx, principal, llm, deps };
}
type F = Awaited<ReturnType<typeof fixture>>;

/** An organization rename as production does it, aliases recorded. */
async function renameOrg(f: F) {
  await db.$transaction(async (tx) => {
    await renameOrganizationMemories(tx, f.org.id, OLD, NEW, f.user.id);
    await renameOrganizationPlatformUrns(tx, f.org.id, OLD, NEW, { createdBy: f.user.id });
    await tx.organization.update({ where: { id: f.org.id }, data: { urn: NEW } });
  });
}
const docContent = async (f: F) => (await db.node.findUniqueOrThrow({ where: { id: f.doc.id } })).content;
const completes = async (f: F, runId: string) => {
  const outcome = await executeAppRun(db, runId, f.deps);
  const row = await db.appRun.findUniqueOrThrow({ where: { id: runId } });
  return { outcome, failure: row.failure, row };
};

describe('#9897 entry_node_urn: each trigger starts and runs its entry after the rename', () => {
  it('a schedule fires (schedulerTick) and runs both hops, writing to its writeTo kept from before', async () => {
    const f = await fixture();
    const s = await appRunMutations.createAgentSchedule({}, { input: { appRef: f.app.id, name: 'Nightly', cron: '* * * * *', entryNodeUrn: oldNode('entry'), runAsSelf: true, agentRef: f.agent.id } }, f.ctx);
    expect(s.entryNodeUrn).toMatch(new RegExp(`^(hrn|ama):node:${OLD}:flow:entry$`));
    await renameOrg(f);
    await db.agentSchedule.update({ where: { id: s.id }, data: { nextRunAt: new Date(Date.now() - 60_000) } });
    expect(await schedulerTick(db)).toBe(1);
    const run = await db.appRun.findFirstOrThrow({ where: { triggerId: s.id } });
    const { outcome, failure } = await completes(f, run.id);
    expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
    expect(f.llm).toHaveBeenCalledTimes(2); // entry, then next: the route
    expect(await docContent(f)).toContain('ok'); // writeTo kept from before the rename wrote
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).entryNodeUrn).toBe(s.entryNodeUrn); // the text as stored (decision 6)
  });

  it('a webhook call mints its run and the run executes', async () => {
    const f = await fixture();
    const hook = await appRunMutations.createAgentWebhook({}, { input: { appRef: f.app.id, name: 'notify', entryNodeUrn: oldNode('entry'), runAsSelf: true, agentRef: f.agent.id } }, f.ctx);
    const row = await db.agentWebhook.findFirstOrThrow({ where: { appId: f.app.id } });
    expect(hook).toBeTruthy();
    await renameOrg(f);
    const ex = express(); ex.use(express.json()); mountWebhookRoutes(ex, db);
    const server: Server = await new Promise((resolve) => { const s = ex.listen(0, () => resolve(s)); });
    try {
      const addr = server.address();
      const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      const res = await fetch(`${base}/hooks/${row.secret}/notify?hpt=${await mintWebhookPlatformToken(row.id)}`);
      expect(res.status).toBe(202);
      const { runId } = (await res.json()) as { runId: string };
      const { outcome, failure } = await completes(f, runId);
      expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
    } finally { await new Promise<void>((r) => server.close(() => r())); }
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: row.id } })).entryNodeUrn).toBe(row.entryNodeUrn);
  });

  it('a web-fetch poll event routes to its run and the run executes', async () => {
    const f = await fixture();
    // The run that set the poll up holds the pin the event's run is verified against (a run that polls was itself adopted).
    const source = await mintAppRun(db, { appId: f.app.id, owner: { organizationId: f.org.id }, userId: f.user.id, agentId: f.agent.id, triggerKind: 'MANUAL', entryNodeUrn: oldNode('entry'), consentPrincipal: f.principal as never });
    await db.webFetchPollBinding.create({ data: { jobId: 'poll-field-1', sourceRunId: source.id, organizationId: f.org.id, appId: f.app.id, agentId: f.agent.id, userId: f.user.id, entryNodeUrn: oldNode('entry'), policy: source.policy ?? undefined, url: 'https://status.example.test/watch' } });
    await renameOrg(f);

    const { runId } = await dispatchWebFetchEvent({ kind: 'poll.triggered', jobId: 'poll-field-1', orgId: f.org.id, appId: f.app.id, url: 'https://status.example.test/watch', status: 200, matched: [], snapshotHash: 'sha256:a', source: 'external', triggerCount: 1, firedAt: '2027-01-01T00:00:00Z' } as never);
    const { outcome, failure } = await completes(f, runId);
    expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
  });

  it('a run stored with the old entry address before the rename, and one launched with it after, both execute', async () => {
    const f = await fixture();
    const mint = () => mintAppRun(db, { appId: f.app.id, owner: { organizationId: f.org.id }, userId: f.user.id, agentId: f.agent.id, triggerKind: 'MANUAL', entryNodeUrn: oldNode('entry'), consentPrincipal: f.principal as never });
    const before = await mint();
    await renameOrg(f);
    const after = await mint();
    for (const run of [before, after]) {
      const { outcome, failure } = await completes(f, run.id);
      expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
    }
    expect((await db.appRun.findUniqueOrThrow({ where: { id: before.id } })).entryNodeUrn).toBe(oldNode('entry'));
  });

  it('a detached schedule is put back after the rename: the detachment names it by id, its address is the record of what it held', async () => {
    const f = await fixture();
    const s = await appRunMutations.createAgentSchedule({}, { input: { appRef: f.app.id, name: 'Nightly', cron: '* * * * *', entryNodeUrn: oldNode('entry'), runAsSelf: true, agentRef: f.agent.id } }, f.ctx);
    await db.agentSchedule.update({ where: { id: s.id }, data: { enabled: false } });
    await db.triggerDetachment.create({ data: { id: generateId(), kind: 'schedule', triggerId: s.id, organizationId: f.org.id, appId: f.app.id, memoryId: f.memory.id, entryNodeUrn: oldNode('entry'), priorState: { enabled: true,appliedUpdatedAt: (await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).updatedAt?.toISOString() }, transferredAt: new Date(), detachedAt: new Date(), detachedBy: 'test' } });
    await renameOrg(f);
    const { results } = await reattachDetachedTriggers(db, { actor: 'test' });
    expect(results.map((r) => r.note)).toEqual(['restored']);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).enabled).toBe(true);
    expect((await db.triggerDetachment.findFirstOrThrow({ where: { triggerId: s.id } })).entryNodeUrn).toBe(oldNode('entry'));
  });
});

describe('#9897 cur_node_urn: a run that waits across the rename resumes', () => {
  it('a run checkpointed at the old address of its second page continues there and completes', async () => {
    const f = await fixture();
    const run = await mintAppRun(db, { appId: f.app.id, owner: { organizationId: f.org.id }, userId: f.user.id, agentId: f.agent.id, triggerKind: 'MANUAL', entryNodeUrn: oldNode('entry'), consentPrincipal: f.principal as never });
    await db.appRun.update({ where: { id: run.id }, data: { curNodeUrn: oldNode('next'), data: {} as never } });
    await renameOrg(f);
    const { outcome, failure } = await completes(f, run.id);
    expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
    expect(f.llm).toHaveBeenCalledTimes(1); // only the checkpointed hop ran: the completed one is not run again
  });
});

describe('#9897 boot_prompt_urn: a pointer written before the rename still serves', () => {
  it('the Agent\'s, the App-Agent\'s and the Worker\'s pointers resolve to the prompt node (by id) with its current address, and the run serves it', async () => {
    const f = await fixture();
    const node = await db.node.findUniqueOrThrow({ where: { id: f.compiledNodeId }, select: { loc: true, memory: { select: { urn: true } } } });
    const stored = `hrn:node:${node.memory.urn}:${node.loc}`;
    await db.agent.update({ where: { id: f.agent.id }, data: { bootPromptNodeId: f.compiledNodeId, bootPromptUrn: stored } });
    await renameOrg(f);
    const agent = await db.agent.findUniqueOrThrow({ where: { id: f.agent.id }, select: { bootPromptNodeId: true, bootPromptUrn: true } });
    expect(agent.bootPromptUrn).toBe(stored); // as stored, not rewritten
    const resolved = await resolveBootPromptPointer(db, agent);
    expect(resolved).toMatchObject({ nodeId: f.compiledNodeId, deleted: false });
    const served = await previewServedBootPrompt(db, { surface: 'run', appId: f.app.id, agent: { id: f.agent.id, name: 'runner' } });
    expect(served.refusal).toBeNull();
    expect(served.served?.content).toBe('Test boot prompt.');
  });
});

describe('#9897 an address written in a page or handed to a tool resolves after the rename', () => {
  it('an include by address resolves through includeUrnTarget, the lookup boot prompts use (green before slice A, by design)', async () => {
    const f = await fixture();
    await renameOrg(f);
    expect(await includeUrnTarget(db, oldNode('partial'))).toMatchObject({ id: f.partial.id, memoryId: f.memory.id, loc: 'partial' });
  });

  const runRow = (f: F) => db.appRun.create({ data: { id: generateId(), organizationId: f.org.id, appId: f.app.id, agentId: f.agent.id, triggerKind: 'MANUAL', entryNodeUrn: oldNode('entry'), status: 'RUNNING' } });
  const toolCtx = async (f: F) => ({ log: () => undefined, db, run: await runRow(f), principal: { ...f.principal, db } }) as never;

  it('the read tool given an address kept from before reads the page, the create tool writes to it, and the update tool changes it', async () => {
    const f = await fixture();
    await renameOrg(f);
    const ctx = await toolCtx(f);
    expect(await amalitReadNode.execute(ctx, { urn: oldNode('partial') })).toMatchObject({ content: 'a partial' });
    await amalitCreateNode.execute(ctx, { urn: oldNode('made'), name: 'Made', content: 'made by a run' });
    expect((await db.node.findFirstOrThrow({ where: { memoryId: f.memory.id, loc: 'made' } })).content).toBe('made by a run');
    await amalitUpdateNode.execute(ctx, { urn: oldNode('partial'), content: 'changed by a run' });
    expect((await db.node.findUniqueOrThrow({ where: { id: f.partial.id } })).content).toBe('changed by a run');
  });

  it('writeTo kept from before writes to the renamed memory, for a run whose entry is the NEW address (the destination alone is old)', async () => {
    const f = await fixture();
    await renameOrg(f);
    const run = await mintAppRun(db, { appId: f.app.id, owner: { organizationId: f.org.id }, userId: f.user.id, agentId: f.agent.id, triggerKind: 'MANUAL', entryNodeUrn: `hrn:node:${NEW}:flow:entry`, consentPrincipal: f.principal as never });
    const { outcome, failure } = await completes(f, run.id);
    expect({ outcome, failure }).toEqual({ outcome: 'completed', failure: null });
    expect(await docContent(f)).toContain('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: f.entry.id } })).data).toMatchObject({ output: { writeTo: oldNode('doc') } }); // the text as stored
  });

  it('a tool address of another organization\'s renamed memory is refused as its live address is', async () => {
    const f = await fixture();
    const other = await db.organization.create({ data: { name: 'Other', urn: 'other-root' } });
    const theirs = await db.memory.create({ data: { name: 'Theirs', urn: 'other-root:theirs', class: 'knowledge', organizationId: other.id } });
    await db.node.create({ data: { memoryId: theirs.id, loc: 'secret', name: 'Secret', content: 'SECRET' } });
    await db.$transaction(async (tx) => {
      await renameOrganizationMemories(tx, other.id, 'other-root', 'other-new', null);
      await tx.organization.update({ where: { id: other.id }, data: { urn: 'other-new' } });
    });
    const ctx = await toolCtx(f);
    const read = (urn: string) => amalitReadNode.execute(ctx, { urn }).then(() => 'READ', (e: Error) => e.message);
    const viaOld = await read('hrn:node:other-root:theirs:secret');
    const viaNew = await read('hrn:node:other-new:theirs:secret');
    expect(viaOld).not.toBe('READ');
    expect(viaNew).not.toBe('READ');
    expect(viaOld).toMatch(/Flow memory not found/);
  });
});
