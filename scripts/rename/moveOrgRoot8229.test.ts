/**
 * hadron-server#8229: the org-root move script (`moveOrgRoot.ts`) on a database that holds `hadronmemory.com`.
 *
 * Gate conditions (Xenophon, AT0.17522): (1) a rewritten signed node reads EARLIER, never CURRENT, and its approval
 * SUPERSEDED, never TAMPERED (the content revision moves); (2) the dry run lists signed nodes with their signers and open
 * requests; (3) changed boot prompts are listed first. Also: the dry run writes nothing, the apply moves exactly what
 * the dry run listed and refuses a count that differs, history and aliases gain no row, a rerun writes nothing, a
 * collision stops both, and an old-root URN still resolves afterwards.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../src/modules/auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../src/modules/auth/lib/signing/verify.js';
import { computeApprovalHash } from '../../src/modules/core/lib/approvalHash.js';
import { approvalStateOf, checkNodeIntegrity } from '../../src/modules/core/lib/nodeApproval.js';
import { signaturePayloadBytes } from '../../src/modules/core/lib/signing/payload.js';
import { completeSigningRequestInTransaction, createSigningRequestInTransaction } from '../../src/modules/core/lib/signing/requests.js';
import { loadSignatureStatuses } from '../../src/modules/core/lib/signing/status.js';
import { resolveNodeRef } from '../../src/modules/core/lib/entityRef/nodeRef.js';
import { generateId } from '../../src/shared/lib/id.js';
import {
  CollisionError, ExpectMismatchError, ModeMismatchError, applyMove, expectedOf, planMove, readExpected, type ApplyMode, type ExpectedPlan,
} from './moveOrgRoot.js';

const OLD = 'hadronmemory.com';
const NEW = 'us.amalit.ai';
const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';
const writer = async () => true;

let memoryId: string;
let orgId: string;
let signerId: string;
let key: SoftPasskey;
const ids: Record<string, string> = {};

async function approve(nodeId: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { name: true, abstract: true, content: true, revSeq: true } });
  await db.$executeRaw`UPDATE nodes SET approved_rev_no = ${n.revSeq}, approval_hash = ${computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content })},
    approved_at = now(), approved_by = ${signerId} WHERE id = ${nodeId}`;
}

async function sign(nodeId: string) {
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
    memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: writer,
  }));
  const payload = signaturePayloadBytes(req.payloadVersion, { nodeId, approvalHash: req.approvalHash, requestId: req.id });
  await db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
    memoryId, signerId, credentialId: key.credentialId, assertion: key.assert({ payload, origin: ORIGIN, rpId: RP }), mayWrite: writer,
  }));
}

const signatureState = async (nodeId: string) => (await loadSignatureStatuses(db, [nodeId])).get(nodeId)!.signatures.map((s) => s.state);

async function seed() {
  await cleanDb(db);
  clearSignatureVerifyCache();
  process.env.SIGNING_CEREMONY_ORIGINS = ORIGIN;
  process.env.PASSKEY_RP_ID = RP;
  signerId = (await db.user.create({ data: { githubId: 8229001, githubUsername: 'move-signer', roles: [] } })).id;
  key = softPasskey();
  await insertSoftPasskey(db, signerId, key, { label: 'Key' });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: OLD, graphName: 'dev' });
  orgId = org.id;
  memoryId = graph.id;
  const principal = await db.principal.create({ data: { name: OLD, kind: 'org' } });
  await db.organization.update({ where: { id: orgId }, data: { principalId: principal.id } });
  const mem = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true } });
  const slug = mem.urn.split(':').pop()!;
  ids.slug = slug;
  ids.plain = (await createDbNode(db, { memoryId, loc: 'notes:plain', name: 'Plain', content: `See hrn:node:${OLD}:${slug}:notes:signed and ${OLD}:${slug}. Mail a@${OLD}.` })).id;
  ids.approved = (await createDbNode(db, { memoryId, loc: 'notes:approved', name: 'Approved', content: `Cites hrn:mem:${OLD}:${slug}.` })).id;
  ids.signed = (await createDbNode(db, { memoryId, loc: 'notes:signed', name: 'Signed', content: `Policy at hrn:node:${OLD}:${slug}:notes:plain.` })).id;
  ids.untouched = (await createDbNode(db, { memoryId, loc: 'notes:untouched', name: 'Untouched', content: 'No root here.' })).id;
  ids.boot = (await createDbNode(db, { memoryId, loc: 'boot:prompt', name: 'Boot', content: `Read hrn:node:${OLD}:${slug}:notes:plain first.` })).id;
  await approve(ids.approved);
  await approve(ids.untouched);
  await sign(ids.signed);
  // Gate (2), the open-request half (Joost LOCAL F1 on #8274): a second request on the signed node, still open.
  ids.openRequest = (await db.$transaction((tx) => createSigningRequestInTransaction(tx, ids.signed!, {
    memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: writer,
  }))).id;
  const agent = await db.agent.create({ data: { name: 'Coder', urn: `${OLD}:coder`, organizationId: orgId, bootPromptUrn: `hrn:node:${OLD}:${slug}:boot:prompt`, bootPromptNodeId: ids.boot } });
  ids.agent = agent.id;
  await db.urnAlias.create({ data: { urn: `${OLD}:old-dev`, entityType: 'MEMORY', entityId: memoryId, reason: 'RENAME', replacedByUrn: mem.urn } });
  await db.memory.update({ where: { id: memoryId }, data: { legacyUrn: `urn:memory:${OLD}:dev-v1` } });
  ids.edge = (await db.edge.create({ data: { memoryId, sourceId: ids.plain, targetId: ids.signed, loc: 'refs:signed', data: { see: `hrn:node:${OLD}:${ids.slug}:notes:signed` } } })).id;
}

beforeEach(seed);

afterEach(() => {
  delete process.env.SIGNING_CEREMONY_ORIGINS;
  delete process.env.PASSKEY_RP_ID;
});

/** A dry run's expectations, then the apply in `mode` against them. */
const run = async (mode: ApplyMode, opts: { pageSize?: number; interrupt?: (step: string) => void } = {}) =>
  applyMove(db, expectedOf(await planMove(db, opts)), { mode, ...opts });

/** What the move leaves, keyed by loc and table (not by id), so two seeded databases compare. */
const outcome = async () => ({
  nodes: await db.$queryRaw`SELECT loc, name, abstract, content, description, tags, properties, data FROM nodes ORDER BY loc`,
  edges: await db.$queryRaw`SELECT loc, data, condition FROM edges ORDER BY loc`,
  orgs: await db.$queryRaw`SELECT urn FROM organizations ORDER BY urn`,
  memories: await db.$queryRaw`SELECT urn, legacy_urn FROM memories ORDER BY urn`,
  agents: await db.$queryRaw`SELECT urn, boot_prompt_urn FROM agents ORDER BY urn`,
  aliases: await db.$queryRaw`SELECT urn, replaced_by_urn FROM urn_aliases ORDER BY urn`,
  principals: await db.$queryRaw`SELECT name, status FROM principals ORDER BY name`,
});

const snapshot = async () => ({
  nodes: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM nodes ORDER BY id`,
  orgs: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM organizations ORDER BY id`,
  memories: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM memories ORDER BY id`,
  revisions: await db.nodeRevision.count(),
  aliases: await db.urnAlias.count(),
});

// Each test plans and applies on a seeded database, several times over: CI's shared runners need more than the 5 s default.
describe('#8229 move-org-root', { timeout: 60_000 }, () => {
  it('the dry run lists the move and writes nothing', async () => {
    const before = await snapshot();
    const plan = await planMove(db);
    expect(await snapshot()).toEqual(before);
    expect(plan.collisions).toEqual([]);
    expect(plan.moves).toEqual([{ from: OLD, to: NEW, organizationId: orgId, principalTaken: false }]);
    expect(plan.nodes.map((n) => n.id).sort()).toEqual([ids.plain, ids.approved, ids.signed, ids.boot].sort());
    expect(plan.nodes[0]!.id).toBe(ids.boot); // (3) boot prompts first
    expect(plan.signed).toEqual([{ nodeId: ids.signed, loc: 'notes:signed', signers: [signerId], openRequests: [ids.openRequest] }]); // (2)
    const col = (t: string, c: string) => plan.columns.find((x) => x.table === t && x.column === c)!.changes;
    expect(col('memories', 'urn')).toEqual([{ from: `${OLD}:${ids.slug}`, to: `${NEW}:${ids.slug}`, rows: 1 }]);
    expect(col('memories', 'legacy_urn')).toEqual([{ from: `urn:memory:${OLD}:dev-v1`, to: `urn:memory:${NEW}:dev-v1`, rows: 1 }]);
    expect(col('agents', 'boot_prompt_urn')[0]!.to).toBe(`hrn:node:${NEW}:${ids.slug}:boot:prompt`);
    expect(col('urn_aliases', 'urn')).toEqual([{ from: `${OLD}:old-dev`, to: `${NEW}:old-dev`, rows: 1 }]);
  });

  it('the apply moves exactly what the dry run listed; a rerun writes nothing', async () => {
    const plan = await planMove(db);
    const revisionsBefore = await db.nodeRevision.count();
    const aliasesBefore = await db.urnAlias.count();
    const done = await applyMove(db, expectedOf(plan), { mode: 'apply' });
    expect(done.nodesWritten).toBe(plan.nodes.length);

    expect(await db.organization.findUniqueOrThrow({ where: { id: orgId }, select: { urn: true } })).toEqual({ urn: NEW });
    const principals = await db.principal.findMany({ where: { name: { in: [OLD, NEW] } }, select: { name: true, status: true } });
    expect(principals.sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ name: OLD, status: 'released' }, { name: NEW, status: 'active' }]);
    const mem = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true, legacyUrn: true } });
    expect(mem).toEqual({ urn: `${NEW}:${ids.slug}`, legacyUrn: `urn:memory:${NEW}:dev-v1` });
    const plain = await db.node.findUniqueOrThrow({ where: { id: ids.plain }, select: { content: true } });
    expect(plain.content).toBe(`See hrn:node:${NEW}:${ids.slug}:notes:signed and ${NEW}:${ids.slug}. Mail a@${OLD}.`);
    expect(await db.nodeRevision.count()).toBe(revisionsBefore); // no per-row history
    expect(await db.urnAlias.count()).toBe(aliasesBefore); // no alias row added
    expect((await db.urnAlias.findFirstOrThrow()).urn).toBe(`${NEW}:old-dev`);

    const again = await planMove(db);
    expect(again.nodes).toEqual([]);
    expect(again.columns.every((c) => c.changes.length === 0)).toBe(true);
    const before = await snapshot();
    const rerun = await applyMove(db, expectedOf(again), { mode: 'resume' });
    expect(rerun.nodesWritten).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  // #8274 BLIND F1 (Axel): the identity step commits first, so a resumed or repeated run sees the memories under the
  // current root only; a bare `<old root>:<slug>` left in a node (skipped, or the run stopped) must still be found.
  it('a rerun after the identity step still finds and rewrites a bare old-root ref', async () => {
    await run('apply');
    const left = (await createDbNode(db, { memoryId, loc: 'notes:left', name: 'Left', content: `Bare ${OLD}:${ids.slug} here.` })).id;
    const again = await planMove(db);
    expect(again.nodes.map((n) => n.id)).toEqual([left]);
    await applyMove(db, expectedOf(again), { mode: 'resume' });
    expect((await db.node.findUniqueOrThrow({ where: { id: left }, select: { content: true } })).content).toBe(`Bare ${NEW}:${ids.slug} here.`);
  });

  // #8274 QA F3 (Colette): nodes.tags is nullable, and raw SQL can write NULL. A NULL must not stop the dry run (it ran before
  // anything is written, so the window would stop at that step), and the apply writes it back as NULL, not as an empty list.
  it('a node with NULL tags is planned, rewritten and keeps NULL tags', async () => {
    const nullTags = (await createDbNode(db, { memoryId, loc: 'notes:null-tags', name: 'Null tags', content: `Bare ${OLD}:${ids.slug} here.` })).id;
    await db.$executeRaw`UPDATE nodes SET tags = NULL WHERE id = ${nullTags}`;
    const plan = await planMove(db);
    const planned = plan.nodes.find((n) => n.id === nullTags);
    expect(planned?.set.tags).toBeNull();
    await applyMove(db, expectedOf(plan), { mode: 'apply' });
    const [row] = await db.$queryRaw<{ tags: string[] | null; content: string }[]>`SELECT tags, content FROM nodes WHERE id = ${nullTags}`;
    expect(row).toEqual({ tags: null, content: `Bare ${NEW}:${ids.slug} here.` });
  });

  it('(1) a rewritten approved node reads SUPERSEDED, never TAMPERED; an untouched one stays APPROVED', async () => {
    await run('apply');
    for (const [id, want] of [[ids.approved, 'SUPERSEDED'], [ids.untouched, 'APPROVED']] as const) {
      const n = await db.node.findUniqueOrThrow({ where: { id } });
      expect(approvalStateOf(n)).toBe(want);
      const integrity = checkNodeIntegrity(n, { title: n.name, abstract: n.abstract, content: n.content }, null);
      expect(integrity.state).toBe(want === 'APPROVED' ? 'INTACT' : 'SUPERSEDED');
    }
  });

  it('(1) a rewritten signed node reads EARLIER, never CURRENT; its content revision moved', async () => {
    expect(await signatureState(ids.signed)).toEqual(['CURRENT']);
    const before = await db.node.findUniqueOrThrow({ where: { id: ids.signed }, select: { contentRevSeq: true } });
    await run('apply');
    expect(await signatureState(ids.signed)).toEqual(['EARLIER']);
    // (2) its open request ends stale: only the signer, signing anew, makes the node current again.
    expect(await db.signingRequest.findUniqueOrThrow({ where: { id: ids.openRequest }, select: { state: true } })).toEqual({ state: 'stale' });
    const after = await db.node.findUniqueOrThrow({ where: { id: ids.signed }, select: { contentRevSeq: true } });
    expect(after.contentRevSeq).toBeGreaterThan(before.contentRevSeq);
  });

  it('an old-root URN still resolves after the move', async () => {
    await run('apply');
    await expect(resolveNodeRef(db, `hrn:node:${OLD}:${ids.slug}:notes:plain`)).resolves.toEqual({ id: ids.plain });
    await expect(resolveNodeRef(db, `hrn:node:${NEW}:${ids.slug}:notes:plain`)).resolves.toEqual({ id: ids.plain });
  });

  it('the apply refuses counts that differ from the dry run, and writes nothing', async () => {
    const expected = expectedOf(await planMove(db));
    const before = await snapshot();
    await expect(applyMove(db, { ...expected, counts: { ...expected.counts, nodes: expected.counts.nodes! + 1 } }, { mode: 'apply' }))
      .rejects.toBeInstanceOf(ExpectMismatchError);
    expect(await snapshot()).toEqual(before);
  });

  it('a collision stops the dry run and the apply', async () => {
    await createDbOrgAndGraph(db, { orgName: NEW, graphName: ids.slug });
    const plan = await planMove(db);
    expect(plan.collisions.join('\n')).toContain(`organization ${NEW} already exists`);
    expect(plan.collisions.join('\n')).toContain(`memories.urn: ${NEW}:${ids.slug} is already held`);
    await expect(applyMove(db, expectedOf(plan), { mode: 'apply' })).rejects.toBeInstanceOf(CollisionError);
  });
  // #8290 item 2: each mode is checked against the database, and a resume takes the counts of a fresh dry run.
  it('apply refuses once the move has run, resume refuses before it; neither writes', async () => {
    const before = await snapshot();
    await expect(run('resume')).rejects.toBeInstanceOf(ModeMismatchError);
    expect(await snapshot()).toEqual(before);
    await run('apply');
    const after = await snapshot();
    await expect(run('apply')).rejects.toBeInstanceOf(ModeMismatchError);
    expect(await snapshot()).toEqual(after);
  });

  // #8290 items 1 and 2 (the acceptance's resumed run): a run stopped after the identity step, then resumed from a fresh
  // dry run, leaves exactly what one uninterrupted run leaves; the first dry run's expectations no longer fit.
  it('an interrupted apply, resumed from a fresh dry run, writes every rewrite a fresh run would', async () => {
    await run('apply');
    const fresh = await outcome();

    await seed();
    const first = expectedOf(await planMove(db));
    await expect(applyMove(db, first, { mode: 'apply', interrupt: (step) => { if (step === 'identity') throw new Error('stopped'); } }))
      .rejects.toThrow('stopped');
    await expect(applyMove(db, first, { mode: 'resume' })).rejects.toBeInstanceOf(ExpectMismatchError);
    const resumed = await run('resume');
    expect(resumed.nodesSkipped + resumed.edgesSkipped).toBe(0);
    expect(await outcome()).toEqual(fresh);
  });

  // #8290 item 21: the digest covers content, so a change that keeps every count is refused.
  it('equal counts with different content are refused by the digest, and nothing is written', async () => {
    const expected = expectedOf(await planMove(db));
    await db.$executeRaw`UPDATE nodes SET content = ${`Cites hrn:mem:${OLD}:${ids.slug}-other.`} WHERE id = ${ids.approved}`;
    const now = expectedOf(await planMove(db));
    expect(now.counts).toEqual(expected.counts);
    expect(now.digest).not.toBe(expected.digest);
    const before = await snapshot();
    await expect(applyMove(db, expected, { mode: 'apply' })).rejects.toThrow(/digest/);
    expect(await snapshot()).toEqual(before);
  });

  // #8290 item 5: nodes are read and written a page at a time; one over the page size still moves every node.
  it('at one over the page size, the plan and the apply cover every node', async () => {
    const all = await planMove(db);
    const sameMemory = all.nodes.filter((n) => n.memoryId === memoryId).length;
    expect(sameMemory).toBe(4);
    const paged = await planMove(db, { pageSize: sameMemory - 1 });
    expect(paged.nodes.map((n) => n.id).sort()).toEqual(all.nodes.map((n) => n.id).sort());
    expect(expectedOf(paged)).toEqual(expectedOf(all));
    const done = await run('apply', { pageSize: sameMemory - 1 });
    expect(done.nodesWritten).toBe(sameMemory);
    expect((await planMove(db)).nodes).toEqual([]);
  });

  // #8290 item 6: two old alias rows that become one key are a collision, among themselves.
  it('two alias rows that rewrite to one key stop the dry run and the apply', async () => {
    await db.urnAlias.create({ data: { urn: `${OLD.toUpperCase()}:old-dev`, entityType: 'MEMORY', entityId: memoryId, reason: 'RENAME' } });
    const plan = await planMove(db);
    expect(plan.collisions).toEqual([`urn_aliases: ${OLD}:old-dev and ${OLD.toUpperCase()}:old-dev both become ${NEW}:old-dev (MEMORY ${memoryId})`]);
    await expect(applyMove(db, expectedOf(plan), { mode: 'apply' })).rejects.toBeInstanceOf(CollisionError);
  });

  // #8290 item 7 (and item 14's encrypted skip): the dry run lists every encrypted memory, the stored URNs still under
  // `hrn:`, and pins in every pin table, including one whose entry node is rewritten while its own JSON names no root.
  it('the dry run reports encrypted memories, pre-rename URNs and every pin table', async () => {
    const locked = await db.memory.create({ data: { id: generateId(), name: 'Vault', urn: `${OLD}:vault`, organizationId: orgId, class: 'knowledge', isEncrypted: true } });
    await db.node.create({ data: { id: generateId(), memoryId: locked.id, loc: 'secret:x', name: 'X', nodeType: 'note', content: 'ciphertext', tags: [] } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'App', urn: `${NEW}:pins-app` } });
    const runRow = await db.appRun.create({ data: {
      id: generateId(), organizationId: orgId, appId: app.id, agentId: ids.agent!, triggerKind: 'MANUAL', status: 'COMPLETED',
      entryNodeUrn: `hrn:node:example.com:x:entry`, entryNodeId: ids.approved,
    } });
    await db.manualAutomationPin.create({ data: { runId: runRow.id, pin: { format: 'v4', hash: 'h' } } });

    const plan = await planMove(db);
    expect(plan.skippedEncrypted).toEqual([{ memoryId: locked.id, urn: `${OLD}:vault`, nodes: 1, edges: 0 }]);
    expect(plan.preRenameScheme).toContainEqual({ table: 'agents', column: 'boot_prompt_urn', rows: 1 });
    expect(plan.pins).toContainEqual({ table: 'manual_automation_pins', format: 'v4', appId: app.id, entryNodeUrn: 'hrn:node:example.com:x:entry', rows: 1 });
    // The encrypted memory's node is never read or written.
    await run('apply');
    expect((await db.node.findFirstOrThrow({ where: { memoryId: locked.id } })).content).toBe('ciphertext');
  });

  // #8290 item 12 (and item 14's rev_seq guard): a node or edge written after the plan read it is skipped and counted,
  // never overwritten; a fresh dry run and a resume then finish both.
  it('a node and an edge changed after the plan are skipped and counted; a resume finishes them', async () => {
    const meanwhileNode = `Edited: hrn:node:${OLD}:${ids.slug}:notes:plain`;
    const meanwhileEdge = { see: `hrn:node:${OLD}:${ids.slug}:notes:approved` };
    const done = await applyMove(db, expectedOf(await planMove(db)), {
      mode: 'apply',
      interrupt: async (step) => {
        if (step !== 'identity') return;
        await db.$executeRaw`UPDATE nodes SET content = ${meanwhileNode}, rev_seq = rev_seq + 1 WHERE id = ${ids.boot}`;
        await db.$executeRaw`UPDATE edges SET data = ${JSON.stringify(meanwhileEdge)}::jsonb WHERE id = ${ids.edge}`;
      },
    });
    expect(done).toMatchObject({ nodesSkipped: 1, edgesSkipped: 1, edgesWritten: 0 });
    expect((await db.node.findUniqueOrThrow({ where: { id: ids.boot }, select: { content: true } })).content).toBe(meanwhileNode);
    expect((await db.edge.findUniqueOrThrow({ where: { id: ids.edge }, select: { data: true } })).data).toEqual(meanwhileEdge);

    const resumed = await run('resume');
    expect(resumed).toMatchObject({ nodesWritten: 1, nodesSkipped: 0, edgesWritten: 1, edgesSkipped: 0 });
    expect((await db.node.findUniqueOrThrow({ where: { id: ids.boot }, select: { content: true } })).content).toBe(`Edited: hrn:node:${NEW}:${ids.slug}:notes:plain`);
    expect((await db.edge.findUniqueOrThrow({ where: { id: ids.edge }, select: { data: true } })).data).toEqual({ see: `hrn:node:${NEW}:${ids.slug}:notes:approved` });
  });

  // #8290 item 14: an edge's JSON is rewritten.
  it('an edge is rewritten', async () => {
    const done = await run('apply');
    expect(done.edgesWritten).toBe(1);
    expect((await db.edge.findUniqueOrThrow({ where: { id: ids.edge }, select: { data: true } })).data).toEqual({ see: `hrn:node:${NEW}:${ids.slug}:notes:signed` });
  });

  // BLIND P3 on amalit-server#9448: the driver reads a JSON null and an SQL NULL alike. An edge holding a JSON null
  // beside a token is still written (not skipped by every run), and each column keeps the null it held.
  it('a JSON null and an SQL NULL are both kept, and an edge holding a JSON null is written', async () => {
    await db.$executeRaw`UPDATE edges SET condition = 'null'::jsonb WHERE id = ${ids.edge}`;
    await db.$executeRaw`UPDATE nodes SET properties = 'null'::jsonb, data = NULL WHERE id = ${ids.plain}`;
    const done = await run('apply');
    expect(done).toMatchObject({ edgesWritten: 1, edgesSkipped: 0, nodesSkipped: 0 });
    const [edge] = await db.$queryRaw<{ data: unknown; condition: string | null }[]>`SELECT data, condition::text AS condition FROM edges WHERE id = ${ids.edge}`;
    expect(edge).toEqual({ data: { see: `hrn:node:${NEW}:${ids.slug}:notes:signed` }, condition: 'null' });
    const [node] = await db.$queryRaw<{ properties: string | null; data: string | null; content: string }[]>`
      SELECT properties::text AS properties, data::text AS data, content FROM nodes WHERE id = ${ids.plain}`;
    expect(node).toMatchObject({ properties: 'null', data: null });
    expect(node!.content).toContain(`hrn:node:${NEW}:${ids.slug}:notes:signed`);
  });

  // SECURITY P3 and LOCAL F1 on amalit-server#9448: JSON that a read and write would change (a number beyond double
  // precision) is set aside and listed, never rounded and never retried forever.
  it('a node or edge whose JSON would not survive the write is listed and left as written', async () => {
    const big = '12345678901234567890';
    await db.$executeRawUnsafe(`UPDATE edges SET data = jsonb_set(data, '{n}', '${big}'::jsonb) WHERE id = $1`, ids.edge);
    await db.$executeRawUnsafe(`UPDATE nodes SET properties = '{"n": ${big}}'::jsonb WHERE id = $1`, ids.plain);
    const plan = await planMove(db);
    expect(plan.lossyJson.map((r) => [r.table, r.id]).sort()).toEqual([['edges', ids.edge], ['nodes', ids.plain]].sort());
    expect(plan.edges).toEqual([]);
    expect(plan.nodes.map((n) => n.id)).not.toContain(ids.plain);
    const before = await db.$queryRaw<{ t: string }[]>`SELECT data::text AS t FROM edges WHERE id = ${ids.edge}
      UNION ALL SELECT properties::text || content FROM nodes WHERE id = ${ids.plain}`;
    const done = await run('apply');
    expect(done).toMatchObject({ edgesWritten: 0, edgesSkipped: 0, nodesSkipped: 0 });
    expect(await db.$queryRaw`SELECT data::text AS t FROM edges WHERE id = ${ids.edge}
      UNION ALL SELECT properties::text || content FROM nodes WHERE id = ${ids.plain}`).toEqual(before);
  });

  // The main carry for #8274: a detached trigger's record keeps its entry node URN, which a re-attach reads back.
  it('a detached trigger record\'s entry node URN is rewritten', async () => {
    const urn = `hrn:node:${OLD}:${ids.slug}:boot:prompt`;
    await db.$executeRaw`INSERT INTO trigger_detachments (id, kind, trigger_id, organization_id, app_id, memory_id, entry_node_urn, prior_state, transferred_at, detached_at, detached_by)
      VALUES (${generateId()}, 'schedule', ${generateId()}, ${orgId}, ${generateId()}, ${memoryId}, ${urn}, '{}'::jsonb, now(), now(), ${signerId})`;
    const plan = await planMove(db);
    expect(plan.columns.find((c) => c.table === 'trigger_detachments')?.changes).toEqual([{ from: urn, to: `hrn:node:${NEW}:${ids.slug}:boot:prompt`, rows: 1 }]);
    await run('apply');
    const [row] = await db.$queryRaw<{ entry_node_urn: string }[]>`SELECT entry_node_urn FROM trigger_detachments`;
    expect(row!.entry_node_urn).toBe(`hrn:node:${NEW}:${ids.slug}:boot:prompt`);
  });

  // #8290 item 13: every other text or JSON column that still holds the former root is listed.
  it('the dry run lists residue outside the rewritten columns', async () => {
    await db.$executeRaw`UPDATE agents SET description = ${`Was ${OLD}`} WHERE id = ${ids.agent}`;
    expect((await planMove(db)).residueColumns).toEqual([]); // the apply's plan skips the sweep
    const plan = await planMove(db, { residue: true });
    expect(plan.residueColumns).toContainEqual({ table: 'agents', column: 'description', rows: 1 });
    expect(plan.residueColumns.some((c) => c.table === 'nodes' && c.column === 'content')).toBe(false);
  });

  // #8290 item 10: an e-mail address at the former domain is left as written, and is no residue.
  it('an e-mail address is not residue', async () => {
    const plan = await planMove(db);
    expect(plan.nodes.find((n) => n.id === ids.plain)!.residue).toBe(false);
  });

  // #8290 item 10: the --expect file holds counts and a digest; anything else is refused.
  it('the --expect file must hold counts and a digest', () => {
    const good: ExpectedPlan = { counts: { nodes: 1 }, digest: 'abc' };
    expect(readExpected(JSON.stringify({ ...good, moves: [] }))).toEqual(good);
    for (const bad of [{ counts: { nodes: 1 } }, { digest: 'abc' }, { counts: [1], digest: 'abc' }, { counts: { nodes: '1' }, digest: 'abc' }, null]) {
      expect(() => readExpected(JSON.stringify(bad))).toThrow(/--expect/);
    }
  });
});
