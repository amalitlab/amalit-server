/**
 * #8881 (#6382 W7; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, B4 and 4.2; QAFS = a,
 * Q19, QAHI = A): one boot-prompt pointer, on the Worker, with its source.
 *
 * - An App-level compile and `setAppAgentBootPrompt` write every non-retired Worker of the pair whose source is not OWN, and set
 *   APP; a person's pointer on one Worker sets OWN; clearing it leaves the Worker with none until the next App-level write.
 * - A serve with no Worker reads the oldest non-retired Worker whose source is APP, else the Agent's pointer (never the
 *   `AppAgent` row, and never one Worker's customisation).
 * - A Worker made later (cast, revived, made for a derived install, moved by `changeWorkerAgent`) takes the App's current pointer
 *   with source APP; a customised Worker keeps its own.
 * - A worker session's App-level compile refresh for a derived install is admitted (it read the missing `AppAgent` row before).
 * - `Worker.bootPromptSource` has the gate of `Worker.bootPromptRef`.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { computeApprovalHash } from '../../../../core/lib/approvalHash.js';
import { BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_NODE_TYPE, withCompileWrite } from '../../../lib/bootPrompt.js';
import { resolveServedBootPrompt } from '../../../lib/bootPrompt/serve.js';
import { sha256Hex } from '../../../lib/bootCompile/provenance.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { lockInstallWorkers, reconcileInstallWorkers } from '../../../lib/installWorkers.js';
import { writeAppPointerToWorkers } from '../../../lib/bootPrompt/appPointer.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;
const W = (resolvers as unknown as { Worker: Record<string, (...a: unknown[]) => Promise<unknown>> }).Worker;

let orgId: string;
let admin: { id: string };
let member: { id: string };
let agent: { id: string; name: string; systemMemoryId: string };
let appId: string;
let installId: string;
let agentNodeId: string;

const ctxOf = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [], clientId: `user:${userId}` }) as Context;
const ctx = () => ctxOf(admin.id);

async function approve(nodeId: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.node.update({
    where: { id: nodeId },
    data: { approvedRevNo: n.revSeq, approvedAt: new Date(), approvedByInfo: 'test', approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }) },
  });
}

/** An approved compiled node at `loc` in the install memory (with its compile row), for a pointer to name. */
async function compiledInInstall(loc: string, content: string, memoryId = installId, forAgent = agent.id) {
  const node = await withCompileWrite(() => db.node.create({
    data: { id: generateId(), memoryId, loc, name: loc, content, role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE },
  }));
  await db.compiledPromptRevision.create({
    data: { compiledNodeId: node.id, compiledRevNo: node.revSeq, contentHash: sha256Hex(content), targetKind: 'APP_AGENT', targetAgentId: forAgent, targetAppId: appId, provenance: { version: 1, occurrences: [{ order: 0, depth: 0, parent: null, kind: 'source', nodeId: node.id, revNo: 1, hash: sha256Hex(content), selection: { rev: null, approved: true, signed: false } }] } as never, occurrenceCount: 1 },
  });
  await approve(node.id);
  return node.id;
}

/** A Worker of the pair, `minutesAgo` old, so "oldest" is decided by the test. */
async function worker(name: string, minutesAgo: number, agentId = agent.id) {
  return (await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: name.toLowerCase(), createdAt: new Date(Date.now() - minutesAgo * 60_000) },
    select: { id: true },
  })).id;
}

type Row = { node: string | null; source: string | null };
async function pointerOf(workerId: string): Promise<Row> {
  const [r] = await db.$queryRaw<Array<Row>>`SELECT boot_prompt_node_id AS node, boot_prompt_source::text AS source FROM workers WHERE id = ${workerId}`;
  return r!;
}

/** The App-level compile, through its mutation, approved so it may serve. */
async function appCompile(): Promise<string> {
  const r = await M.compileAppAgentBootPrompt(null, { appRef: appId, agentRef: agent.id }, ctx());
  await approve(r.node.id);
  return r.node.id;
}

/** Clear the pointer's old home (the `AppAgent` row and the customisation), as the contract slice (W9) will drop it. */
const clearOldHome = async () => {
  await db.appAgent.updateMany({ where: { appId, agentId: agent.id }, data: { bootPromptNodeId: null, bootPromptUrn: null } });
  await db.appAgentCustomization.deleteMany({ where: { appId, agentId: agent.id } });
};
const chat = () => resolveServedBootPrompt(db, { surface: 'chat', appId, agent: { id: agent.id, name: agent.name }, workerId: null });
const setOwn = (workerId: string, nodeRef: string | null) => M.setWorkerBootPrompt(null, { workerRef: workerId, nodeRef }, ctx());
const setApp = (nodeRef: string | null) => M.setAppAgentBootPrompt(null, { appRef: appId, agentRef: agent.id, nodeRef }, ctx());

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ps-org', urn: 'ps8881' } })).id;
  admin = await db.user.create({ data: { id: generateId(), name: 'admin' } });
  member = await db.user.create({ data: { id: generateId(), name: 'member' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'agent-sys', urn: 'ps8881:agent-sys', organizationId: orgId } });
  agent = { ...(await db.agent.create({ data: { id: generateId(), name: 'Ada', urn: 'ps8881:ada', organizationId: orgId, systemMemoryId: mem.id, personaRole: 'engineer' } })), systemMemoryId: mem.id };
  agentNodeId = await serveAgentBootPrompt(db, agent.id, 'AGENT text');
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'boot:source', name: 'source', content: 'APP compiled text', role: 'boot-prompt' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'App', urn: 'ps8881:app', organizationId: orgId } })).id;
  await createDbAppAgent(db, appId, agent.id);
  await createDbAppMember(db, appId, member.id, 'member');
  installId = (await db.memory.create({
    data: { id: generateId(), class: 'system', name: 'install', urn: 'ps8881:install', organizationId: orgId, appId, installOfAgentId: agent.id, isInstallMemory: true },
  })).id;
});

describe('#8881 the App-level pointer lives on the Workers', () => {
  it('a chat in an App whose Agent was compiled at App level is served that prompt after the AppAgent pointer is cleared', async () => {
    await worker('Iris', 10);
    const appNode = await appCompile();
    await clearOldHome();
    expect(await chat()).toMatchObject({ compiledNodeId: appNode, pointerLevel: 'APP_AGENT', content: 'APP compiled text' });
  });

  it('a customised Worker keeps its pointer across an App-level compile; the others take the App\'s, source APP', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    const own = await compiledInInstall(`boot:workers:${otto}:compiled`, 'OTTO text');
    await setOwn(otto, own);
    expect(await pointerOf(otto)).toEqual({ node: own, source: 'OWN' });
    const appNode = await appCompile();
    expect(await pointerOf(iris)).toEqual({ node: appNode, source: 'APP' });
    expect(await pointerOf(otto)).toEqual({ node: own, source: 'OWN' });
  });

  it('a second App-level write refreshes every APP Worker and no OWN one; a cleared OWN pointer returns to the App\'s at the next write', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    const kim = await worker('Kim', 3);
    const own = await compiledInInstall(`boot:workers:${otto}:compiled`, 'OTTO text');
    await setOwn(otto, own);
    const first = await appCompile();
    const kimOwn = await compiledInInstall(`boot:workers:${kim}:compiled`, 'KIM text');
    await setOwn(kim, kimOwn);
    await setOwn(kim, null);
    expect(await pointerOf(kim)).toEqual({ node: null, source: null });
    const second = await compiledInInstall('boot:other', 'SECOND text');
    await setApp(second);
    expect(await pointerOf(iris)).toEqual({ node: second, source: 'APP' });
    expect(await pointerOf(kim)).toEqual({ node: second, source: 'APP' });
    expect(await pointerOf(otto)).toEqual({ node: own, source: 'OWN' });
    expect(first).not.toBe(second);
    await setApp(null);
    expect(await pointerOf(iris)).toEqual({ node: null, source: null });
    expect(await pointerOf(otto)).toEqual({ node: own, source: 'OWN' });
  });

  it('when the oldest Worker is customised, a Worker-less chat is served the App\'s pointer from the next APP Worker', async () => {
    const oldest = await worker('Iris', 10);
    await worker('Otto', 5);
    const own = await compiledInInstall(`boot:workers:${oldest}:compiled`, 'IRIS custom text');
    await setOwn(oldest, own);
    const appNode = await appCompile();
    // The App's pointer is read from the Workers: with the old home cleared it still serves (and never the customisation).
    await clearOldHome();
    const served = await chat();
    expect(served).toMatchObject({ compiledNodeId: appNode, content: 'APP compiled text' });
    expect(served.content).not.toContain('IRIS');
  });

  it('one Agent installed in two Apps: neither App\'s pointer reaches the other\'s Workers or its Worker-less serve', async () => {
    const mine = await worker('Iris', 10);
    const app2 = (await db.app.create({ data: { id: generateId(), name: 'App2', urn: 'ps8881:app2', organizationId: orgId } })).id;
    await createDbAppAgent(db, app2, agent.id);
    const theirs = (await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app2, agentId: agent.id, name: 'Theo', slug: 'theo', createdAt: new Date(Date.now() - 60 * 60_000) },
      select: { id: true },
    })).id;
    const appNode = await appCompile();
    expect(await pointerOf(mine)).toEqual({ node: appNode, source: 'APP' });
    expect(await pointerOf(theirs)).toEqual({ node: null, source: null });
    // App2's Worker is the oldest Worker of the Agent anywhere and holds an APP pointer of its own App: App1 never serves it.
    const other = await compiledInInstall('boot:app2', 'APP2 text');
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hadron.boot_prompt_app_write', 'on', true)`;
      await tx.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${other}, boot_prompt_urn = 'o', boot_prompt_source = 'APP' WHERE id = ${theirs}`;
    });
    await clearOldHome();
    expect(await chat()).toMatchObject({ compiledNodeId: appNode });
    const served2 = await resolveServedBootPrompt(db, { surface: 'chat', appId: app2, agent: { id: agent.id, name: agent.name }, workerId: null });
    expect(served2.compiledNodeId).not.toBe(appNode);
  });

  it('a Worker-less chat is served the OLDEST APP Worker\'s pointer, not a newer one\'s', async () => {
    const oldest = await worker('Iris', 10);
    const newer = await worker('Otto', 5);
    const a = await compiledInInstall('boot:a', 'A text');
    const b = await compiledInInstall('boot:b', 'B text');
    // Two APP pointers only an App-level writer could leave (its mark set), so the order alone decides which is served.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hadron.boot_prompt_app_write', 'on', true)`;
      await tx.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${b}, boot_prompt_urn = 'b', boot_prompt_source = 'APP' WHERE id = ${newer}`;
      await tx.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${a}, boot_prompt_urn = 'a', boot_prompt_source = 'APP' WHERE id = ${oldest}`;
    });
    await clearOldHome();
    expect(await chat()).toMatchObject({ compiledNodeId: a });
  });

  it('when every Worker is customised, a Worker-less chat is served the Agent\'s pointer (Q19)', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    await appCompile();
    await setOwn(iris, await compiledInInstall(`boot:workers:${iris}:compiled`, 'IRIS text'));
    await setOwn(otto, await compiledInInstall(`boot:workers:${otto}:compiled`, 'OTTO text'));
    expect(await chat()).toMatchObject({ compiledNodeId: agentNodeId, pointerLevel: 'AGENT', content: 'AGENT text' });
  });

  it('a retired Worker\'s pointer is never served to a Worker-less chat', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    const first = await appCompile();
    // Iris is retired holding an APP pointer (written by the App-level compile, so the trigger leaves its source APP), then the
    // App changes its pointer: only the non-retired Otto takes it. Iris, the oldest, still holds the first one with source APP, so
    // only the serve's `retiredAt` filter keeps it from being read (#9243 item 3; a plain update would have turned it OWN).
    await db.worker.update({ where: { id: iris }, data: { retiredAt: new Date(), retiredReason: 'MANUAL' } });
    expect(await pointerOf(iris)).toEqual({ node: first, source: 'APP' });
    const second = await compiledInInstall('boot:app:second', 'SECOND text');
    await setApp(second);
    expect(await pointerOf(otto)).toEqual({ node: second, source: 'APP' });
    expect(await pointerOf(iris)).toEqual({ node: first, source: 'APP' });
    expect(await chat()).toMatchObject({ compiledNodeId: second });
  });

  it('a bound Worker with no pointer of its own is served the App\'s pointer; one with its own is served its own', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    const appNode = await appCompile();
    await setOwn(otto, await compiledInInstall(`boot:workers:${otto}:compiled`, 'OTTO text'));
    await setOwn(otto, null);
    const bind = (workerId: string) => resolveServedBootPrompt(db, { surface: 'bind', appId, agent: { id: agent.id, name: agent.name }, workerId });
    expect(await bind(otto)).toMatchObject({ compiledNodeId: appNode, pointerLevel: 'APP_AGENT' });
    expect(await bind(iris)).toMatchObject({ compiledNodeId: appNode, pointerLevel: 'APP_AGENT' });
    const own = await compiledInInstall(`boot:workers:${otto}:compiled2`, 'OTTO again');
    await setOwn(otto, own);
    expect(await bind(otto)).toMatchObject({ compiledNodeId: own, pointerLevel: 'WORKER' });
  });
});

describe('#8881 a Worker made later takes the App\'s current pointer (QAHI = A)', () => {
  it('a Worker cast after an App-level compile holds the App\'s pointer, source APP', async () => {
    await worker('Iris', 10);
    const appNode = await appCompile();
    const cast = await M.castWorker(null, { appRef: appId, agentRef: agent.id, name: 'Nova' }, ctx());
    expect(await pointerOf(cast.id)).toEqual({ node: appNode, source: 'APP' });
  });

  it('a Worker moved by changeWorkerAgent holds the new pair\'s current pointer, source APP', async () => {
    await worker('Iris', 10);
    const appNode = await appCompile();
    const mem2 = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'b-sys', urn: 'ps8881:b-sys', organizationId: orgId } });
    const other = await db.agent.create({ data: { id: generateId(), name: 'Bea', urn: 'ps8881:bea', organizationId: orgId, systemMemoryId: mem2.id, personaRole: 'engineer' } });
    await serveAgentBootPrompt(db, other.id, 'BEA text');
    await createDbAppAgent(db, appId, other.id);
    const mover = await worker('Mover', 4, other.id);
    const otherInstall = await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'install-b', urn: 'ps8881:install-b', organizationId: orgId, appId, installOfAgentId: other.id, isInstallMemory: true },
    });
    await setOwn(mover, await compiledInInstall(`boot:workers:${mover}:compiled`, 'MOVER text', otherInstall.id, other.id));
    await M.changeWorkerAgent(null, { workerRef: mover, agentRef: agent.id }, ctx());
    expect(await pointerOf(mover)).toEqual({ node: appNode, source: 'APP' });
  });

  it('a revived Worker takes the App\'s current pointer, and keeps its own when it is customised', async () => {
    await worker('Iris', 10);
    const appNode = await appCompile();
    const stale = await compiledInInstall('boot:stale', 'STALE text');
    const revived = await worker('Rex', 12); // older than Iris: adoption must not read its own stale pointer
    const ownRevived = await worker('Oz', 7);
    const own = await compiledInInstall(`boot:workers:${ownRevived}:compiled`, 'OZ text');
    await db.worker.update({ where: { id: revived }, data: { retiredAt: new Date(), retiredReason: 'UNINSTALL', bootPromptNodeId: stale, bootPromptUrn: 'x', bootPromptSource: 'APP' } as never });
    await db.worker.update({ where: { id: ownRevived }, data: { retiredAt: new Date(), retiredReason: 'UNINSTALL', bootPromptNodeId: own, bootPromptUrn: 'x', bootPromptSource: 'OWN' } as never });
    await db.$transaction((tx) => reconcileInstallWorkers(tx, { appId, agentId: agent.id, byUserId: admin.id, make: true, onNoWitness: 'strand' }));
    expect(await pointerOf(revived)).toEqual({ node: appNode, source: 'APP' });
    expect(await pointerOf(ownRevived)).toEqual({ node: own, source: 'OWN' });
  });

  it('after an uninstall and a reinstall the revived Worker holds no App pointer (the uninstall took it), and the next App compile gives it one', async () => {
    const iris = (await M.castWorker(null, { appRef: appId, agentRef: agent.id, name: 'Iris' }, ctx())).id;
    await appCompile();
    expect((await pointerOf(iris)).source).toBe('APP');
    await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
    await M.uninstallAgentFromApp(null, { appRef: appId, agentRef: agent.id }, ctx());
    await M.installAgentIntoApp(null, { appRef: appId, agentRef: agent.id }, ctx());
    expect(await pointerOf(iris)).toEqual({ node: null, source: null });
    const again = await appCompile();
    expect(await pointerOf(iris)).toEqual({ node: again, source: 'APP' });
  });

  it('a Worker made for a derived install holds the App\'s current pointer for that pair, source APP', async () => {
    // The importer installed by row; the imported Agent derived from it, with an App-level pointer and (as before W5) no Worker.
    const childMem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'c-sys', urn: 'ps8881:c-sys', organizationId: orgId } });
    const child = await db.agent.create({ data: { id: generateId(), name: 'Cy', urn: 'ps8881:cy', organizationId: orgId, systemMemoryId: childMem.id, personaRole: 'engineer' } });
    await db.agentOrgGrant.create({ data: { orgId, agentId: child.id, activatedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: agent.id, importedAgentId: child.id, position: 100, required: true, agentOrgGrantOrgId: orgId, agentOrgGrantAgentId: child.id } });
    const childInstall = await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'install-c', urn: 'ps8881:install-c', organizationId: orgId, appId, installOfAgentId: child.id, isInstallMemory: true },
    });
    const node = await compiledInInstall('boot:compiled', 'CHILD app text', childInstall.id, child.id);
    await db.appAgentCustomization.create({ data: { appId, agentId: child.id, bootPromptNodeId: node, bootPromptUrn: 'x' } });
    const out = await db.$transaction((tx) => reconcileInstallWorkers(tx, { appId, agentId: child.id, byUserId: admin.id, make: true, onNoWitness: 'strand' }));
    expect(out.created).not.toBeNull();
    expect(await pointerOf(out.created!)).toEqual({ node, source: 'APP' });
  });
});

describe('#8881 a worker session refreshes a derived install\'s App-level compile', () => {
  it('no longer refuses: the App pointer is read from the Workers, not from a missing AppAgent row', async () => {
    const childMem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'c-sys', urn: 'ps8881:c-sys', organizationId: orgId } });
    const child = await db.agent.create({ data: { id: generateId(), name: 'Cy', urn: 'ps8881:cy', organizationId: orgId, systemMemoryId: childMem.id, personaRole: 'engineer' } });
    await db.node.create({ data: { id: generateId(), memoryId: childMem.id, loc: 'boot:source', name: 'source', content: 'CHILD text', role: 'boot-prompt' } });
    await db.agentOrgGrant.create({ data: { orgId, agentId: child.id, activatedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: agent.id, importedAgentId: child.id, position: 100, required: true, agentOrgGrantOrgId: orgId, agentOrgGrantAgentId: child.id } });
    const childWorker = await worker('Cyd', 6, child.id);
    const first = await M.compileAppAgentBootPrompt(null, { appRef: appId, agentRef: child.id }, ctx());
    expect(await db.appAgent.count({ where: { appId, agentId: child.id } })).toBe(0);
    const refreshed = await runAsActor({ workerId: childWorker, agentId: null }, () =>
      M.compileAppAgentBootPrompt(null, { appRef: appId, agentRef: child.id }, ctx()));
    expect(refreshed).toMatchObject({ node: { id: first.node.id }, pointerSet: false });
    expect(refreshed.revNo).toBeGreaterThan(first.revNo);
    expect(await pointerOf(childWorker)).toEqual({ node: first.node.id, source: 'APP' });
  });
});

describe('#8881 Worker.bootPromptSource has the gate of Worker.bootPromptRef', () => {
  it('a reader who cannot see bootPromptRef gets null for bootPromptSource; one who can sees the source', async () => {
    const iris = await worker('Iris', 10);
    await appCompile();
    const row = await db.worker.findUniqueOrThrow({ where: { id: iris } });
    const outsider = await db.user.create({ data: { id: generateId(), name: 'outsider' } });
    expect(await W.bootPromptRef(row, {}, ctxOf(outsider.id))).toBeNull();
    expect(await W.bootPromptSource(row, {}, ctxOf(outsider.id))).toBeNull();
    expect(await W.bootPromptRef(row, {}, ctx())).not.toBeNull();
    expect(await W.bootPromptSource(row, {}, ctx())).toBe('APP');
  });
});

describe('#8881 the schema: expand-safe, and the installation pointers copied once', () => {
  const file = (p: string) => readFileSync(new URL(`../../../../../../prisma/${p}`, import.meta.url), 'utf8');
  const MIGRATION = 'migrations/20261228160000_worker_boot_prompt_source_8881/migration.sql';

  it('the migration applies worker-boot-prompt-source-invariants.sql verbatim, and post-push applies it', () => {
    expect(file(MIGRATION)).toContain(file('worker-boot-prompt-source-invariants.sql'));
    expect(file('post-push.sql')).toContain('\\ir worker-boot-prompt-source-invariants.sql');
  });

  it('the previous image writes the pointer pair alone: a set reads OWN, a clear drops the source; a source with no pointer is refused', async () => {
    const iris = await worker('Iris', 10);
    const node = await compiledInInstall(`boot:workers:${iris}:compiled`, 'IRIS text');
    await db.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${node}, boot_prompt_urn = 'x' WHERE id = ${iris}`;
    expect(await pointerOf(iris)).toEqual({ node, source: 'OWN' });
    await db.$executeRaw`UPDATE workers SET boot_prompt_source = 'APP' WHERE id = ${iris}`;
    await db.$executeRaw`UPDATE workers SET boot_prompt_node_id = NULL, boot_prompt_urn = NULL WHERE id = ${iris}`;
    expect(await pointerOf(iris)).toEqual({ node: null, source: null });
    await expect(db.$executeRaw`UPDATE workers SET boot_prompt_source = 'APP' WHERE id = ${iris}`).rejects.toThrow(/chk_workers_boot_prompt_source/);
  });

  it('the previous image writes a person\'s pointer on a Worker that held the App\'s: it reads OWN, and the next App-level write keeps it', async () => {
    const iris = await worker('Iris', 10);
    const otto = await worker('Otto', 5);
    const appNode = await appCompile();
    expect(await pointerOf(iris)).toEqual({ node: appNode, source: 'APP' });
    const own = await compiledInInstall(`boot:workers:${iris}:compiled`, 'IRIS text');
    await db.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${own}, boot_prompt_urn = 'x' WHERE id = ${iris}`;
    expect(await pointerOf(iris)).toEqual({ node: own, source: 'OWN' });
    // The same pointer written again is no change; the source stays as it is.
    await db.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${appNode} WHERE id = ${otto}`;
    expect(await pointerOf(otto)).toEqual({ node: appNode, source: 'APP' });
    const second = await compiledInInstall('boot:other', 'SECOND text');
    await setApp(second);
    expect(await pointerOf(iris)).toEqual({ node: own, source: 'OWN' });
    expect(await pointerOf(otto)).toEqual({ node: second, source: 'APP' });
  });

  it('the migration file, run whole, gives every non-retired Worker with no pointer its install\'s pointer (row, else customisation), source APP', async () => {
    const plain = await worker('Plain', 10);
    const own = await worker('Own', 9);
    const retired = await worker('Gone', 8);
    const ownNode = await compiledInInstall(`boot:workers:${own}:compiled`, 'OWN text');
    await db.worker.update({ where: { id: own }, data: { bootPromptNodeId: ownNode, bootPromptUrn: 'o', bootPromptSource: 'OWN' } });
    await db.worker.update({ where: { id: retired }, data: { retiredAt: new Date(), retiredReason: 'MANUAL' } });
    const rowNode = await compiledInInstall('boot:row', 'ROW text');
    await db.appAgent.update({ where: { appId_agentId: { appId, agentId: agent.id } }, data: { bootPromptNodeId: rowNode, bootPromptUrn: 'r' } });
    // A derived pair: no row, its pointer in the customisation.
    const childMem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'c-sys', urn: 'ps8881:c-sys', organizationId: orgId } });
    const child = await db.agent.create({ data: { id: generateId(), name: 'Cy', urn: 'ps8881:cy', organizationId: orgId, systemMemoryId: childMem.id } });
    const derived = await worker('Cyd', 7, child.id);
    const childNode = await compiledInInstall('boot:child', 'CHILD text');
    await db.appAgentCustomization.create({ data: { appId, agentId: child.id, bootPromptNodeId: childNode, bootPromptUrn: 'c' } });
    // The whole migration file, as `migrate deploy` runs it (one transaction, simple protocol), twice: it is idempotent.
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      for (let i = 0; i < 2; i++) await pg.query(`BEGIN;\n${file(MIGRATION)}\nCOMMIT;`);
    } finally {
      await pg.end();
    }
    expect(await pointerOf(plain)).toEqual({ node: rowNode, source: 'APP' });
    expect(await pointerOf(own)).toEqual({ node: ownNode, source: 'OWN' });
    expect(await pointerOf(retired)).toEqual({ node: null, source: null });
    expect(await pointerOf(derived)).toEqual({ node: childNode, source: 'APP' });
  });
});

describe('#8881 the App-level write takes the pair\'s locks in the bind\'s order', () => {
  /** Hold `lock` in another transaction until the returned release is called. */
  async function holding(lock: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => { await lock(tx); locked(); await held; }, { timeout: 20_000 });
    await lockedP;
    return async () => { release(); await holder; };
  }

  it('parked on a Worker row a bind holds, the App-level compile holds no lock on the compiled node (Worker row, then node)', async () => {
    const iris = await worker('Iris', 10);
    const first = await appCompile();
    const release = await holding((tx) => tx.$queryRaw`SELECT id FROM workers WHERE id = ${iris} FOR UPDATE`);
    let done = false;
    const recompiling = M.compileAppAgentBootPrompt(null, { appRef: appId, agentRef: agent.id }, ctx()).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    // A bind holding the Worker row wants the node next: it must be free to take it.
    await expect(db.$transaction((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${first} FOR SHARE NOWAIT`)).resolves.toBeTruthy();
    await release();
    expect((await recompiling).revNo).toBe(2);
  });

  it('an App-level write waits for the pair lock a cast holds, then writes the Worker the cast made', async () => {
    await worker('Iris', 10);
    const node = await compiledInInstall('boot:other', 'OTHER text');
    let made!: string;
    const release = await holding(async (tx) => {
      await lockInstallWorkers(tx, appId, agent.id);
      made = (await tx.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: 'Late', slug: 'late' }, select: { id: true } })).id;
    });
    let done = false;
    const writing = setApp(node).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    await release();
    await writing;
    expect(await pointerOf(made)).toEqual({ node, source: 'APP' });
  });

  it('a move into the pair waits for the pair lock an App-level write holds, then adopts the pointer that write committed', async () => {
    const iris = await worker('Iris', 10);
    const first = await appCompile();
    const mem2 = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'b-sys', urn: 'ps8881:b-sys', organizationId: orgId } });
    const other = await db.agent.create({ data: { id: generateId(), name: 'Bea', urn: 'ps8881:bea', organizationId: orgId, systemMemoryId: mem2.id, personaRole: 'engineer' } });
    await serveAgentBootPrompt(db, other.id, 'BEA text');
    await createDbAppAgent(db, appId, other.id);
    const mover = await worker('Mover', 4, other.id);
    const second = await compiledInInstall('boot:other', 'SECOND text');
    // The Workers' half of an App-level write: the pair lock, then the pair's APP Workers (marked as the App-level writer). It locks
    // no AppAgent row (a derived install has none), so only the move's own pair lock makes it wait.
    const release = await holding(async (tx) => {
      await lockInstallWorkers(tx, appId, agent.id);
      await tx.$queryRaw`SELECT set_config('hadron.boot_prompt_app_write', 'on', true)`;
      await tx.$executeRaw`UPDATE workers SET boot_prompt_node_id = ${second}, boot_prompt_urn = 'x' WHERE id = ${iris}`;
    });
    let done = false;
    const moving = M.changeWorkerAgent(null, { workerRef: mover, agentRef: agent.id }, ctx()).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    await release();
    await moving;
    expect(await pointerOf(mover)).toEqual({ node: second, source: 'APP' });
    expect(first).not.toBe(second);
  });
});

describe('#9243 the App-level writer mark (hadron.boot_prompt_app_write)', () => {
  const pair = () => ({ appId, agentId: agent.id });

  it('is cleared after the write: a raw pointer change later in the same transaction reads OWN', async () => {
    const iris = await worker('Iris', 10);
    const first = await compiledInInstall('boot:app:first', 'FIRST text');
    const other = await compiledInInstall('boot:app:other', 'OTHER text');
    await db.$transaction(async (tx) => {
      expect(await writeAppPointerToWorkers(tx, pair().appId, pair().agentId, { bootPromptNodeId: first, bootPromptUrn: 'x' })).toBe(1);
      // A later write that is not the App-level writer's (the previous image's `setWorkerBootPrompt` shape): the mark must be off.
      await tx.worker.update({ where: { id: iris }, data: { bootPromptNodeId: other, bootPromptUrn: 'y' } });
    });
    expect(await pointerOf(iris)).toEqual({ node: other, source: 'OWN' });
  });

  it('is kept when the write fails: the real error reaches the caller, not 25P02', async () => {
    await worker('Iris', 10);
    const first = await compiledInInstall('boot:app:first', 'FIRST text');
    let error: unknown;
    await db.$transaction(async (tx) => {
      // A trigger that makes the next update of a Worker fail, inside this transaction only (the failure rolls the DDL back too).
      await tx.$executeRawUnsafe(`CREATE FUNCTION zz_fail_9243() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom 9243'; END $$`);
      await tx.$executeRawUnsafe('CREATE TRIGGER zz_fail_9243 BEFORE UPDATE ON workers FOR EACH ROW EXECUTE FUNCTION zz_fail_9243()');
      await writeAppPointerToWorkers(tx, appId, agent.id, { bootPromptNodeId: first, bootPromptUrn: 'x' });
    }).catch((e: unknown) => { error = e; });
    expect(String((error as Error)?.message)).toContain('boom 9243');
    expect(String((error as Error)?.message)).not.toContain('25P02');
  });
});
