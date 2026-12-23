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
import { signaturePayloadBytes, SIGNATURE_PAYLOAD_V3 } from '../../src/modules/core/lib/signing/payload.js';
import { completeSigningRequestInTransaction, createSigningRequestInTransaction } from '../../src/modules/core/lib/signing/requests.js';
import { loadSignatureStatuses } from '../../src/modules/core/lib/signing/status.js';
import { resolveNodeRef } from '../../src/modules/core/lib/entityRef/nodeRef.js';
import { CollisionError, ExpectMismatchError, applyMove, countsOf, planMove } from './moveOrgRoot.js';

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
  const payload = signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash: req.approvalHash, requestId: req.id });
  await db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
    memoryId, signerId, credentialId: key.credentialId, assertion: key.assert({ payload, origin: ORIGIN, rpId: RP }), mayWrite: writer,
  }));
}

const signatureState = async (nodeId: string) => (await loadSignatureStatuses(db, [nodeId])).get(nodeId)!.signatures.map((s) => s.state);

beforeEach(async () => {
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
});

afterEach(() => {
  delete process.env.SIGNING_CEREMONY_ORIGINS;
  delete process.env.PASSKEY_RP_ID;
});

const snapshot = async () => ({
  nodes: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM nodes ORDER BY id`,
  orgs: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM organizations ORDER BY id`,
  memories: await db.$queryRaw<{ id: string; xmin: string }[]>`SELECT id, xmin::text FROM memories ORDER BY id`,
  revisions: await db.nodeRevision.count(),
  aliases: await db.urnAlias.count(),
});

describe('#8229 move-org-root', () => {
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
    const done = await applyMove(db, countsOf(plan));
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
    const rerun = await applyMove(db, countsOf(again));
    expect(rerun.nodesWritten).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  // #8274 BLIND F1 (Axel): the identity step commits first, so a resumed or repeated run sees the memories under the
  // current root only; a bare `<old root>:<slug>` left in a node (skipped, or the run stopped) must still be found.
  it('a rerun after the identity step still finds and rewrites a bare old-root ref', async () => {
    await applyMove(db, countsOf(await planMove(db)));
    const left = (await createDbNode(db, { memoryId, loc: 'notes:left', name: 'Left', content: `Bare ${OLD}:${ids.slug} here.` })).id;
    const again = await planMove(db);
    expect(again.nodes.map((n) => n.id)).toEqual([left]);
    await applyMove(db, countsOf(again));
    expect((await db.node.findUniqueOrThrow({ where: { id: left }, select: { content: true } })).content).toBe(`Bare ${NEW}:${ids.slug} here.`);
  });

  it('(1) a rewritten approved node reads SUPERSEDED, never TAMPERED; an untouched one stays APPROVED', async () => {
    await applyMove(db, countsOf(await planMove(db)));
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
    await applyMove(db, countsOf(await planMove(db)));
    expect(await signatureState(ids.signed)).toEqual(['EARLIER']);
    // (2) its open request ends stale: only the signer, signing anew, makes the node current again.
    expect(await db.signingRequest.findUniqueOrThrow({ where: { id: ids.openRequest }, select: { state: true } })).toEqual({ state: 'stale' });
    const after = await db.node.findUniqueOrThrow({ where: { id: ids.signed }, select: { contentRevSeq: true } });
    expect(after.contentRevSeq).toBeGreaterThan(before.contentRevSeq);
  });

  it('an old-root URN still resolves after the move', async () => {
    await applyMove(db, countsOf(await planMove(db)));
    await expect(resolveNodeRef(db, `hrn:node:${OLD}:${ids.slug}:notes:plain`)).resolves.toEqual({ id: ids.plain });
    await expect(resolveNodeRef(db, `hrn:node:${NEW}:${ids.slug}:notes:plain`)).resolves.toEqual({ id: ids.plain });
  });

  it('the apply refuses counts that differ from the dry run, and writes nothing', async () => {
    const counts = countsOf(await planMove(db));
    const before = await snapshot();
    await expect(applyMove(db, { ...counts, nodes: counts.nodes + 1 })).rejects.toBeInstanceOf(ExpectMismatchError);
    expect(await snapshot()).toEqual(before);
  });

  it('a collision stops the dry run and the apply', async () => {
    await createDbOrgAndGraph(db, { orgName: NEW, graphName: ids.slug });
    const plan = await planMove(db);
    expect(plan.collisions.join('\n')).toContain(`organization ${NEW} already exists`);
    expect(plan.collisions.join('\n')).toContain(`memories.urn: ${NEW}:${ids.slug} is already held`);
    await expect(applyMove(db, countsOf(plan))).rejects.toBeInstanceOf(CollisionError);
  });
});
