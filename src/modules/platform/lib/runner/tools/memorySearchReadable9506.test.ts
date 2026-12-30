/**
 * amalit-server#9506: a run's `amalit_find_nodes` shows only nodes the run can open. The GraphQL readable set it narrows to does not
 * ask the licence rule of a canonical holding (`memberHolding.licensed`, an owner who actively subscribes to an Agent installed and
 * licensed in the App) that the MCP row gate asks, so a run for an unlicensed owner found nodes `amalit_read_node` refused.
 * Each row asks both doors about the same node and requires them to agree; the unlicensed rows are red on main.
 * The last row starts from a real launch (`mintAppRun`), not an inserted run row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { mintAppRun } from '../../../jobs/appRuns.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { amalitFindNodes } from './memorySearchTools.js';
import { amalitReadNode, amalitUpdateNode } from './nodeTools.js';
import { amalitStoreFile } from './storeTools.js';
import { runReadsNode } from '../runAuthoring.js';
import { getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import * as objectStore from '../../../../core/integrations/objectstore/index.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import type { RunToolContext } from './types.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let orgId: string, userId: string, appId: string, otherAppId: string, agentId: string;
const queryText = 'cellar';
type Hit = { urn: string };
const ctxOf = (run: AppRun): RunToolContext => ({ db, run, principal: runContext(db, run), log: vi.fn() });
async function runFor(withUser: boolean): Promise<RunToolContext> {
  const run = await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId, userId: withUser ? userId : null,
    triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:search9506.example:flow:entry', status: 'RUNNING' } });
  return ctxOf(run);
}
async function memory(name: string, shape: Record<string, unknown>) {
  const m = await db.memory.create({ data: { id: generateId(), urn: `search9506.example:${name}`, name, organizationId: orgId, class: 'knowledge',
    visibility: 'ORGANIZATION', ...shape } });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: name, name: `cellar ${name}`, content: 'cellar body' } });
  return m;
}
/** A canonical holding: the person's own memory held under the App, which the licence rule governs. */
const holding = (name: string, extra: Record<string, unknown> = {}) =>
  memory(name, { class: 'personal', visibility: null, userId, appId, appMemberHolding: true, userMemoryOfAgentId: agentId, ...extra });
const subscribe = (extra: Record<string, unknown> = {}) => db.agentSubscription.create({ data: { userId, agentId, activatedAt: new Date(), ...extra } });

/** What each door says about one node of `m`: the run's search, and the run's read (the tool and the shared run gate). */
async function doors(c: RunToolContext, m: { id: string; urn: string }, named: boolean) {
  const found = (await amalitFindNodes.execute(c, { query: queryText, limit: 20, ...(named ? { memoryUrn: `hrn:mem:${m.urn}` } : {}) }) as { hits: Hit[] })
    .hits.map(h => h.urn).includes(emitNodeUrnV2(m.urn, m.urn.split(':')[1]));
  const loc = m.urn.split(':')[1];
  // Only the refusal counts as "not opened"; any other failure surfaces as itself, so a broken setup is never read as a refusal.
  const opened = await amalitReadNode.execute(c, { urn: emitNodeUrnV2(m.urn, loc) }).then(() => true, (error: Error) => {
    if (!/Memory not readable/.test(error.message)) throw error;
    return false;
  });
  const gate = await runReadsNode(db, c.principal, c.run, m.id, loc);
  return { found, opened, gate };
}

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'search9506', urn: 'search9506.example' } })).id;
  userId = (await db.user.create({ data: { id: generateId(), githubId: 95061, githubUsername: 'search9506', handle: 'search9506', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'READER' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'Search9506', urn: 'search9506.example:app', organizationId: orgId } })).id;
  otherAppId = (await db.app.create({ data: { id: generateId(), name: 'Other9506', urn: 'search9506.example:other', organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'Search9506', urn: 'search9506.example:agent', organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
});

describe('#9506 search and open agree for a canonical holding, whichever door asks', () => {
  it('owner licensed: found and opened (the positive control: the rows below are not red for another reason)', async () => {
    const m = await holding('licensed'); await subscribe();
    for (const named of [false, true]) expect(await doors(await runFor(true), m, named)).toEqual({ found: true, opened: true, gate: true });
  });

  it.each([['a member with no subscription', async (): Promise<void> => undefined],
    ['a subscription that expired', async (): Promise<void> => { await subscribe({ expiresAt: new Date(Date.now() - 86_400_000) }); }],
    ['a subscription that was revoked', async (): Promise<void> => { await subscribe({ revokedAt: new Date() }); }],
  ] as const)('owner %s: not found, not opened', async (_label, setup) => {
    const m = await holding('unlicensed'); await setup();
    for (const named of [false, true]) expect(await doors(await runFor(true), m, named)).toEqual({ found: false, opened: false, gate: false });
  });

  it('a run for nobody: not found, not opened', async () => {
    const m = await holding('nobody'); await subscribe();
    for (const named of [false, true]) expect(await doors(await runFor(false), m, named)).toEqual({ found: false, opened: false, gate: false });
  });

  it('the owner\'s other personal memories, of this App and of another: search never shows what open refuses', async () => {
    const here = await memory('mine-here', { class: 'personal', visibility: null, userId, appId, userMemoryOfAgentId: agentId });
    const there = await memory('mine-there', { class: 'personal', visibility: null, userId, appId: otherAppId, userMemoryOfAgentId: agentId });
    const bare = await memory('mine-bare', { class: 'personal', visibility: null, userId });
    for (const licensed of [false, true]) {
      if (licensed) await subscribe();
      for (const m of [here, there, bare]) for (const named of [false, true]) {
        const seen = await doors(await runFor(true), m, named);
        expect(seen.found && !seen.opened, `${m.urn} named=${named} licensed=${licensed}`).toBe(false);
      }
    }
    // a control that the comparison is not vacuous: the bare personal memory is reachable by its owner's run
    expect((await doors(await runFor(true), bare, false)).found).toBe(true);
  });

  it('positive controls: an org-visible knowledge memory and the App\'s own memory stay found and opened for a user run', async () => {
    const org = await memory('org-visible', {});
    const app = await memory('app-own', { class: 'app', visibility: null, appId });
    // The App's memory as an Agent reaches it: through the Agent's memory item, not only by the App id.
    const item = await memory('app-item', { class: 'app', visibility: null, appId });
    await db.agentMemoryItem.create({ data: { agentId, memoryId: item.id, role: 'read-write' } });
    for (const m of [org, app, item]) for (const named of [false, true]) expect(await doors(await runFor(true), m, named), `${m.urn} named=${named}`).toEqual({ found: true, opened: true, gate: true });
  });

  it('negative controls beside them: another App\'s memory and another member\'s private memory stay neither found nor opened', async () => {
    // The controls above fail only if search drops too much; these fail if it shows too much, on memories of the same tenant.
    const other = (await db.user.create({ data: { id: generateId(), githubId: 95062, githubUsername: 'search9506-b', handle: 'search9506-b', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: other, role: 'READER' } });
    const otherApp = await memory('app-other', { class: 'app', visibility: null, appId: otherAppId });
    const theirs = await memory('theirs-private', { class: 'private', visibility: null, userId: other });
    for (const m of [otherApp, theirs]) for (const named of [false, true]) expect(await doors(await runFor(true), m, named), `${m.urn} named=${named}`).toEqual({ found: false, opened: false, gate: false });
  });

  it.each(['reader', 'writer'] as const)('a %s share of another member\'s memory to the run\'s person: neither found, opened nor written by the run', async (role) => {
    const grantor = (await db.user.create({ data: { id: generateId(), githubId: 95063, githubUsername: 'search9506-c', handle: 'search9506-c', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: grantor, role: 'READER' } });
    const bare = await memory('shared-bare', { class: 'personal', visibility: null, userId: grantor });
    const held = await memory('shared-holding', { class: 'personal', visibility: null, userId: grantor, appId, appMemberHolding: true, userMemoryOfAgentId: agentId });
    await db.agentSubscription.create({ data: { userId: grantor, agentId, activatedAt: new Date() } });
    // The object store is a spy (a mock of its module would raise the boundary count): a refused write never reaches it.
    const put = vi.spyOn(objectStore, 'putObject').mockResolvedValue(undefined as never);
    for (const m of [bare, held]) {
      await db.memoryShare.create({ data: { memoryId: m.id, granteeId: userId, grantorId: grantor, role } });
      // The control: the share is live, so the person signed in reads the memory through it; only the run is refused (its
      // caller acts as no person: no sign-in credential, no API key).
      const signedIn = { workerCredential: null, userId, signInCredential: true } as const;
      expect(await canReadMemory(db, signedIn, m.id), m.urn).toBe(true);
      // The share arm's own refusal of a run (`refusedShareArm`), observed on the readable set GraphQL starts from: the run's second
      // filter in search, and `actsAsThemselves`' credential half, would each hide the share if only `isRunPrincipal` were dropped from
      // it. The signed-in person's set holds the memory (a control that the exclusion below is not an empty set).
      expect(await getAccessibleMemoryIds({ ...signedIn, db }), `${m.urn}: the signed-in grantee's set`).toContain(m.id);
      const c = await runFor(true);
      expect(await getAccessibleMemoryIds(c.principal), `${m.urn}: the run's set`).not.toContain(m.id);
      for (const named of [false, true]) expect(await doors(await runFor(true), m, named), `${m.urn} named=${named}`).toEqual({ found: false, opened: false, gate: false });
      // The write doors, for either role: the run's update and store of the shared memory are refused, and nothing is written.
      const loc = m.urn.split(':')[1];
      await expect(amalitUpdateNode.execute(c, { urn: emitNodeUrnV2(m.urn, loc), content: 'rewritten by the run' }), `${m.urn} update`).rejects.toThrow(/Flow memory not readable/);
      await expect(amalitStoreFile.execute(c, { urn: emitNodeUrnV2(m.urn, 'by-the-run'), filename: 'f.txt', content: 'x' }), `${m.urn} store`).rejects.toThrow(/Memory not writable/);
      expect(await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: m.id } }, select: { content: true } }), `${m.urn} body`).toEqual({ content: 'cellar body' });
      expect(await db.node.count({ where: { memoryId: m.id, loc: 'by-the-run' } }), `${m.urn} stored node`).toBe(0);
      expect(await db.asset.count({ where: { memoryId: m.id } }), `${m.urn} assets`).toBe(0);
      expect(put, `${m.urn} object store`).not.toHaveBeenCalled();
    }
  });

  it('the run\'s tenant fence still holds in search: a memory of another organization the run\'s organization subscribes to is never returned', async () => {
    const otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'search9506 B', urn: 'search9506-b.example' } })).id;
    const foreign = await memory('foreign-subscribed', { organizationId: otherOrg, urn: 'search9506-b.example:foreign-subscribed' });
    const own = await memory('own-control', {});
    const nodeOf = (m: { urn: string }) => emitNodeUrnV2(m.urn, m.urn.split(':')[1]);
    // No manual cleanup: `beforeEach` runs `cleanDb`, which removes these rows (and the second organization) before the next row.
    await db.memorySubscription.create({ data: { memoryId: foreign.id, organizationId: orgId, activated: true, role: 'READER' } });
    const c = await runFor(true);
    // Not vacuous: the subscription really puts the foreign memory in the set search starts from; only the fence keeps it out.
    expect(await getAccessibleMemoryIds(c.principal)).toContain(foreign.id);
    const hits = (await amalitFindNodes.execute(c, { query: queryText, limit: 20 }) as { hits: Hit[] }).hits.map(h => h.urn);
    expect(hits).not.toContain(nodeOf(foreign));
    // the control: the same search does find its own tenant
    expect(hits).toContain(nodeOf(own));
  });

  it('a named PUBLIC knowledge memory stays searchable for a run for nobody, and opens', async () => {
    const m = await memory('own-public', { visibility: 'PUBLIC' });
    expect(await doors(await runFor(false), m, true)).toEqual({ found: true, opened: true, gate: true });
  });

  it('the run\'s write door refuses the unlicensed owner and writes for the licensed one (a test, not a fix: storeTools uses the MCP gate)', async () => {
    const m = await holding('store-holding');
    const store = (c: RunToolContext, loc: string) => amalitStoreFile.execute(c, { urn: emitNodeUrnV2(m.urn, loc), filename: 'f.txt', content: 'x' });
    await expect(store(await runFor(true), 'before')).rejects.toThrow(/Memory not writable/);
    expect(await db.node.count({ where: { memoryId: m.id, loc: 'before' } })).toBe(0);
    await subscribe();
    // The licensed twin writes: the object store is a spy (a mock of its module would raise the boundary count), the rest is real.
    const put = vi.spyOn(objectStore, 'putObject').mockResolvedValue(undefined as never);
    expect(await store(await runFor(true), 'after')).toMatchObject({ stored: true, nodeUrn: emitNodeUrnV2(m.urn, 'after') });
    expect(put).toHaveBeenCalledTimes(1);
    expect(await db.node.count({ where: { memoryId: m.id, loc: 'after', nodeType: 'reference' } })).toBe(1);
    expect(await db.asset.count({ where: { memoryId: m.id } })).toBe(1);
  });
});

describe('#9506 a run from a real launch', () => {
  it('mintAppRun for a member with no subscription: the holding is neither found nor opened; with one, both', async () => {
    const flow = await memory('flow', { class: 'app', visibility: null, appId });
    await db.agentMemoryItem.create({ data: { agentId, memoryId: flow.id, role: 'read-write' } });
    await db.node.create({ data: { id: generateId(), memoryId: flow.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'Say ok.' } });
    await serveAgentBootPrompt(db, agentId, 'Test boot prompt.');
    const m = await holding('launched');
    const launch = () => mintAppRun(db, { owner: { organizationId: orgId }, appId, agentId, userId, triggerKind: 'MANUAL',
      entryNodeUrn: 'hrn:node:search9506.example:flow:entry', publish: false });
    const before = await launch();
    expect(before.status).toBe('PENDING');
    await db.appRun.update({ where: { id: before.id }, data: { status: 'RUNNING' } });
    const c1 = ctxOf(await db.appRun.findUniqueOrThrow({ where: { id: before.id } }));
    expect(await doors(c1, m, false)).toEqual({ found: false, opened: false, gate: false });
    await subscribe();
    const after = await launch();
    await db.appRun.update({ where: { id: after.id }, data: { status: 'RUNNING' } });
    expect(await doors(ctxOf(await db.appRun.findUniqueOrThrow({ where: { id: after.id } })), m, false)).toEqual({ found: true, opened: true, gate: true });
  });
});
