/**
 * hadron-server#6235 (D3 of #5431; hrn:node:hadronmemory.com:specs:cor:dmo:060:04,
 * hrn:node:hadronmemory.com:specs:cor:dmo:150:07, hrn:node:hadronmemory.com:specs:cor:dmo:130:05) — automatic pruning
 * may remove an older signed or approved revision once a NEWER revision of the node, in the same memory, matches it:
 * the same title, abstract and content, carrying at least every signature and the approval the older one carried
 * (QEO A, extras do not matter), a signature counting on a newer revision it covers (QEN A). A pin on the pruned
 * revision serves the newer match, with no broken-include notice (QEP B, scenario S11).
 *
 * Every revision is written through the real resolvers (`updateNode`, `approveNode`) and every signature through the
 * real ceremony, so each history row and each prune is what production makes of it. The memory keeps two revisions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { createSigningRequestInTransaction, completeSigningRequestInTransaction } from '../../../core/lib/signing/requests.js';
import { signaturePayloadBytes, SIGNATURE_PAYLOAD_V3 } from '../../../core/lib/signing/payload.js';
import { signatureRecordVerifies } from '../../../core/lib/signing/recordVerify.js';
import { revisionSignatureCounts, revisionsCoveredBy, type CoverageWitness } from '../../../core/lib/signing/revisionSignatureCounts.js';
import { BROKEN_INCLUDE_NOTICE, IncludeReadMemo, selectIncludeRevision } from '../../../core/lib/includes/spliceIncludes.js';
import { ResolutionBudget } from '../../../core/lib/includes/resolutionBudget.js';
import { computeApprovalHash } from '../../../core/lib/approvalHash.js';
import { ensureCurrentNodeRevisionInTransaction, revisionsExemptFromPruning } from '../../../core/lib/nodeRevisionSnapshot.js';

const ORIGIN = 'https://sign6235.example.test', RP = 'example.test';
let orgId: string, memoryId: string, adminId: string, writerId: string;
let appId: string, agentId: string, workerId: string;

interface NodeResolvers { content(node: unknown, args: object, ctx: Context, info: object): Promise<string> }
const nodeResolvers = (resolvers as unknown as { Node: NodeResolvers }).Node;
const as = (): Context => ({ workerCredential: null, db, userId: adminId, roles: [] });

const mk = (loc: string, content = 'A') =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `Title ${loc}`, abstract: `Abstract ${loc}`, content } });
const edit = (id: string, content: string) => resolvers.Mutation.updateNode(null, { input: { ref: id, content } }, as());
const tag = (id: string, tags: string[]) => resolvers.Mutation.updateNode(null, { input: { ref: id, tags } }, as());
const approve = (id: string) => resolvers.Mutation.approveNode(null, { nodeRef: id }, as());
const retained = async (nodeId: string) =>
  (await db.nodeRevision.findMany({ where: { nodeId }, select: { revNo: true } })).map((r) => r.revNo as number).sort((a, b) => a - b);
const liveRev = async (nodeId: string) => (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).revSeq;

/** Resolve an includer holding `body`, as a reader does. */
async function readIncluding(body: string): Promise<string> {
  const loc = `inc:${generateId()}`;
  await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: body } });
  const n = await resolvers.Query.node(null, { ref: loc, memoryRef: memoryId }, as());
  return nodeResolvers.content(n, {}, as(), {});
}

/** Sign the node's live revision through the real ceremony (the at-signing stamp included). */
async function sign(nodeId: string, signerId = writerId) {
  const key = softPasskey();
  await insertSoftPasskey(db, signerId, key, { rpId: RP });
  const req = await db.$transaction(tx => createSigningRequestInTransaction(tx, nodeId, {
    memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  await db.$transaction(tx => completeSigningRequestInTransaction(tx, req.id, {
    memoryId, signerId, credentialId: key.credentialId, mayWrite: async () => true,
    assertion: key.assert({ payload: signaturePayloadBytes(req.payloadVersion, { nodeId, approvalHash: req.approvalHash, requestId: req.id }), origin: ORIGIN, rpId: RP }),
  }));
}

/** Every signature record of the node still verifies against its own passkey and RP ID (cor:dmo:130:05). */
async function signaturesVerify(nodeId: string): Promise<boolean[]> {
  const rows = await db.nodeSignature.findMany({ where: { nodeId }, include: { passkey: true } });
  return Promise.all(rows.map((s) => signatureRecordVerifies(
    {
      id: s.id, nodeId: s.nodeId, approvalHash: s.approvalHash, payloadVersion: s.payloadVersion, requestId: s.signingRequestId,
      authenticatorData: Buffer.from(s.authenticatorData), clientDataJson: Buffer.from(s.clientDataJson), signature: Buffer.from(s.signature),
    },
    { credentialId: Buffer.from(s.passkey.credentialId), publicKey: Buffer.from(s.passkey.publicKey), counter: 0n },
    s.rpId,
  )));
}

beforeEach(async () => {
  await cleanDb(db);
  clearSignatureVerifyCache();
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('PASSKEY_RP_ID', RP);
  const org = await db.organization.create({ data: { id: generateId(), name: 'D3 Org', urn: 'prune6235.example' } });
  orgId = org.id;
  adminId = (await db.user.create({ data: { githubId: 623501, githubUsername: 'd3-admin', handle: 'd3-admin', roles: [] } })).id;
  writerId = (await db.user.create({ data: { githubId: 623502, githubUsername: 'd3-writer', handle: 'd3-writer', roles: [] } })).id;
  await db.orgMember.createMany({ data: [{ organizationId: orgId, userId: adminId, role: 'ADMIN' }, { organizationId: orgId, userId: writerId, role: 'CONTRIBUTOR' }] });
  memoryId = (await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'd3' }, as())).id;
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 2 } });
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'A', organizationId: orgId, urn: `${org.urn}:a` } as never })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'T', urn: `${org.urn}:t` } })).id;
  workerId = (await db.worker.create({ data: { id: generateId(), appId, agentId, name: 'W', slug: 'w', signature: '', trailer: '' } })).id;
});
afterEach(() => { vi.unstubAllEnvs(); });

/**
 * Revision 1 = A, approved at it; revision 2 = A with a tag, carrying that approval forward (the newest approved
 * revision); then three content edits. Revision 2 matches revision 1 and is kept (the newest approved revision).
 */
async function approvedThenTagged(loc: string) {
  const n = await mk(loc, 'A');
  await approve(n.id); // recorded AT revision 1
  await tag(n.id, ['t']); // row 1 holds its own record; live 2 carries it forward
  await edit(n.id, 'B'); // row 2 = A, carrying the record of revision 1
  await edit(n.id, 'C'); // row 3
  await edit(n.id, 'D'); // row 4; live 5
  return n;
}

describe('#6235 acceptance 1: pruned once a newer revision carries the same text and approval', () => {
  it('approval: revision 1 goes, revision 2 (the same record carried forward) stays', async () => {
    const n = await approvedThenTagged('a1');
    expect(await liveRev(n.id)).toBe(5);
    expect(await retained(n.id)).toEqual([2, 3, 4]);
  });
});

describe('#6235 acceptance 3: kept while no newer revision matches', () => {
  it('kept when the newer revision with the same text lacks the approval (QEO: at least the same)', async () => {
    const n = await mk('a3-lacks', 'A');
    await approve(n.id); // recorded AT revision 1
    await edit(n.id, 'B'); // row 1 = A, own record
    await edit(n.id, 'A'); // row 2 = B; live 3 = A again, NOT approved (#5481)
    await edit(n.id, 'C'); // row 3 = A, no approval: same text as revision 1, in the kept window
    await approve(n.id); // recorded AT revision 4, so revision 1 is no longer the newest approved
    await tag(n.id, ['t']); // row 4 = C, own record; live 5
    expect(await retained(n.id)).toEqual([1, 3, 4]);
  });

  it('kept when the newer revision only has ANOTHER approval of the same text (an approval is its record, #5481)', async () => {
    const n = await mk('a3-reapproved', 'A');
    await approve(n.id); // recorded AT revision 1
    await edit(n.id, 'B'); // row 1 = A, own record
    await edit(n.id, 'A'); // row 2 = B; live 3 = A, not approved
    await approve(n.id); // a new record AT revision 3, same text
    await tag(n.id, ['t']); // row 3 = A, its own record; live 4 carries it
    await edit(n.id, 'C'); // row 4 = A, carrying revision 3's record
    await edit(n.id, 'D'); // row 5; live 6
    const kept = await retained(n.id);
    expect(kept).toContain(1); // nothing newer carries revision 1's record
    expect(kept).not.toContain(3); // row 4 carries revision 3's record
    expect(kept).toContain(4);
  });

  it('kept when every newer revision has a different text (no newer match exists)', async () => {
    const n = await mk('a3-text', 'A');
    await approve(n.id); // recorded AT revision 1
    await edit(n.id, 'B'); // row 1 = A, own record
    await approve(n.id); // recorded AT revision 2
    await edit(n.id, 'C'); // row 2 = B, own record: the newest approved
    await edit(n.id, 'D'); // row 3; live 4
    await edit(n.id, 'E'); // row 4; live 5
    expect(await retained(n.id)).toEqual([1, 2, 3, 4]);
  });

  it('the exemption moves to the newest row carrying the record, so the approved text is never lost to a later write', async () => {
    const n = await mk('a3-survive', 'A');
    await approve(n.id); // recorded AT revision 1
    await tag(n.id, ['t']); // row 1 = A, own record; live 2 carries it
    await edit(n.id, 'B'); // row 2 = A, carrying revision 1's record: a match, but ordinary history
    await approve(n.id); // recorded AT revision 3
    await edit(n.id, 'C'); // row 3 = B, own record: the newest approved
    await edit(n.id, 'D'); // row 4
    await edit(n.id, 'E'); // row 5; live 6. Rows 1 and 2 carry the same record; row 2 is kept, outside the window
    expect(await retained(n.id)).toEqual([2, 3, 4, 5]);
    expect(await readIncluding('[{{> a3-survive rev=1 approved}}|{{> a3-survive rev=2 approved}}]')).toBe('[A|A]');
  });
});

describe('#6235 acceptance 5 (S11, QEP B): a pin on a pruned approved revision serves the newer match', () => {
  it('`rev=1 approved` reads revision 2\'s text (the same approved text), never the notice', async () => {
    const n = await approvedThenTagged('s11-a');
    expect(await retained(n.id)).not.toContain(1);
    expect(await readIncluding('[{{> s11-a rev=1 approved}}]')).toBe('[A]');
  });

  it('a plain `rev=1` pin on that pruned approved revision serves the match too (cor:dmo:150:07; coordinator ruling 7727624792)', async () => {
    const n = await approvedThenTagged('s11-plain');
    expect(await retained(n.id)).not.toContain(1);
    expect(await readIncluding('[{{> s11-plain rev=1}}]')).toBe('[A]');
  });

  it('a plain pin on a pruned PLAIN revision is still broken (S4)', async () => {
    const n = await approvedThenTagged('s4-plain');
    await edit(n.id, 'E'); // row 5; the cap prunes row 3 (C), which carries nothing
    expect(await retained(n.id)).not.toContain(3);
    expect(await readIncluding('[{{> s4-plain rev=3}}]')).toBe(`[${BROKEN_INCLUDE_NOTICE}]`);
  });

  it('a pin on a revision that never existed is still broken', async () => {
    await approvedThenTagged('s11-b');
    expect(await readIncluding('[{{> s11-b rev=40 approved}}]')).toBe(`[${BROKEN_INCLUDE_NOTICE}]`);
  });
});

describe('#6235 acceptance 6: the served-revision exemption still holds; a recorded boot-prompt revision is pruned the same way', () => {
  const served = { pointerLevel: 'AGENT' as const, provenanceRevSeq: 1, compiledContentHash: 'h' };
  const session = async (endedAt: Date | null) =>
    (await db.session.create({ data: { id: generateId(), appId, agentId, workerId, type: 'DEVELOPER', endedAt } as never })).id;
  const bindOf = async (endedAt: Date | null, nodeId: string, rev: number) =>
    db.servedPrompt.create({ data: { id: generateId(), kind: 'BIND', sessionId: await session(endedAt), workerId, appId, agentId, compiledNodeId: nodeId, servedRevSeq: rev, ...served } as never });

  it('an open session\'s served revision is kept even though a newer revision matches it', async () => {
    const n = await mk('served-open', 'A');
    await approve(n.id);
    await bindOf(null, n.id, 1);
    await tag(n.id, ['t']);
    for (const c of ['B', 'C', 'D']) await edit(n.id, c);
    expect(await retained(n.id)).toContain(1);
  });

  it('once that session has ended, the matched revision is pruned like any other', async () => {
    const n = await mk('served-ended', 'A');
    await approve(n.id);
    await bindOf(new Date(), n.id, 1);
    await tag(n.id, ['t']);
    for (const c of ['B', 'C', 'D']) await edit(n.id, c);
    expect(await retained(n.id)).toEqual([2, 3, 4]);
  });
});

describe('#6235 signatures (QEN A: a newer revision the signature covers carries it)', () => {
  it('S11: revision 1 is signed, revision 2 changes only a tag; revision 1 is pruned and every read serves revision 2', async () => {
    const n = await mk('s11', 'v1');
    await sign(n.id); // recorded AT revision 1
    await tag(n.id, ['t']); // live 2: covered by the signature, recorded on revision 1 only
    for (const c of ['x', 'y', 'z']) await edit(n.id, c); // rows 2..4; live 5
    expect(await retained(n.id)).toEqual([2, 3, 4]);
    // acceptance 4: the record is kept and still verifies; the signature still counts on the revision that carries it
    expect(await signaturesVerify(n.id)).toEqual([true]);
    expect(await revisionSignatureCounts(db, n.id, 2)).toBe(true);
    // acceptance 5: both pinned forms serve the newer match, and an unpinned `signed` keeps its text
    expect(await readIncluding('[{{> s11 rev=1 signed}}]')).toBe('[v1]');
    expect(await readIncluding('[{{> s11 signed}}]')).toBe('[v1]');
    expect(await readIncluding('[{{> s11 rev=1}}]')).toBe('[v1]'); // a plain pin too (re-gate acceptance 7)
  });

  it('a pin on a revision that only inherited the signature is broken once pruned; the signed one serves the kept match', async () => {
    const n = await mk('inherited', 'v1');
    await sign(n.id); // AT revision 1
    await tag(n.id, ['a']); // live 2, covered
    await tag(n.id, ['b']); // live 3, covered
    for (const c of ['x', 'y', 'z']) await edit(n.id, c); // rows 3..5; live 6
    expect(await retained(n.id)).toEqual([3, 4, 5]); // row 3 is the newest match; rows 1 and 2 go
    expect(await readIncluding('[{{> inherited rev=2}}|{{> inherited rev=2 signed}}]')).toBe(`[${BROKEN_INCLUDE_NOTICE}|${BROKEN_INCLUDE_NOTICE}]`);
    expect(await readIncluding('[{{> inherited rev=1}}|{{> inherited rev=1 signed}}]')).toBe('[v1|v1]');
  });

  it('a row captured before the column (no content boundary) cannot stand in for the signed revision (re-gate acceptance 4)', async () => {
    const n = await mk('legacy', 'v1');
    await sign(n.id); // AT revision 1
    await tag(n.id, ['t']); // live 2, covered
    await edit(n.id, 'x'); // row 2 = v1; live 3
    await db.nodeRevision.updateMany({ where: { nodeId: n.id, revNo: 2 }, data: { contentRevSeq: null } }); // a pre-column row
    for (const c of ['y', 'z']) await edit(n.id, c); // rows 3, 4; live 5
    expect(await retained(n.id)).toEqual([1, 3, 4]);
    expect(await readIncluding('[{{> legacy rev=1 signed}}]')).toBe('[v1]');
  });

  it('A to B to A: once the B row is pruned the restored A is still not signed, and the signed row stays', async () => {
    const n = await mk('aba', 'v1');
    await sign(n.id); // AT revision 1
    await edit(n.id, 'v2'); // row 1 = v1; live 2 = v2
    await edit(n.id, 'v1'); // row 2 = v2; live 3 = v1 again (a change came between)
    for (const t of ['a', 'b', 'c']) await tag(n.id, [t]); // rows 3..5 = v1; live 6
    const kept = await retained(n.id);
    expect(kept).not.toContain(2); // the B row is gone
    expect(kept).toContain(1); // nothing newer carries the signature
    for (const rev of [3, 4, 5, 6]) expect(await revisionSignatureCounts(db, n.id, rev), `rev ${rev}`).toBe(false);
  });

  it('a text changed to B and back to A outside the platform never revives the signature (re-gate acceptance 3)', async () => {
    const n = await mk('outside', 'v1');
    await sign(n.id); // AT revision 1
    const reconcile = () => db.$transaction((tx) => ensureCurrentNodeRevisionInTransaction(tx, n.id, { expectedMemoryId: memoryId }));
    await db.node.update({ where: { id: n.id }, data: { content: 'B outside' } }); // no refresh marker: drift
    await reconcile(); // row 1 = B outside; live 2
    await db.node.update({ where: { id: n.id }, data: { content: 'v1' } });
    await reconcile(); // row 2 = v1; live 3 = v1
    await db.nodeRevision.deleteMany({ where: { nodeId: n.id, revNo: 1 } }); // a deliberate delete of the B row
    expect(await revisionSignatureCounts(db, n.id, 2)).toBe(false);
    expect(await revisionSignatureCounts(db, n.id, 3)).toBe(false);
  });

  it('extras do not matter: a newer revision signed again and approved still matches (QEO A)', async () => {
    const n = await mk('extras', 'v1');
    await sign(n.id); // revision 1
    await tag(n.id, ['t']); // live 2
    await sign(n.id, adminId); // a second signature, recorded AT revision 2
    await approve(n.id); // and an approval at revision 2
    for (const c of ['x', 'y', 'z']) await edit(n.id, c);
    expect(await retained(n.id)).toEqual([2, 3, 4]);
    expect(await signaturesVerify(n.id)).toEqual([true, true]);
  });

  it('kept when the newer revision with the same text lacks one signature', async () => {
    const n = await mk('lacks-sig', 'v1');
    await sign(n.id); // S1 AT revision 1
    await edit(n.id, 'v2'); // row 1 = v1 (S1); live 2 = v2
    await edit(n.id, 'v1'); // row 2 = v2; live 3 = v1 again: S1 does not cover it (a change came between)
    await sign(n.id, adminId); // S2 AT revision 3
    await tag(n.id, ['t']); // row 3 = v1 (S2); live 4 = v1, covered by S2, not by S1
    await edit(n.id, 'w'); // row 4 = v1 (covered by S2); live 5
    await edit(n.id, 'w2'); // row 5; live 6
    const kept = await retained(n.id);
    expect(kept).toContain(1); // nothing newer carries S1
    expect(kept).not.toContain(3); // revision 4 carries S2 and is kept
    expect(kept).toContain(4);
  });
});

/** The revision an include tag on the node at `loc` selects, through the selector every include read uses. */
async function selected(nodeId: string, settings: { rev?: number; signed?: boolean; approved?: boolean }, db0: unknown = db, budget?: ResolutionBudget) {
  const t = await db.node.findUniqueOrThrow({ where: { id: nodeId }, include: { memory: { select: { id: true, isEncrypted: true } } } });
  const target = { id: t.id, memoryId: t.memoryId, content: t.content, revSeq: t.revSeq, memory: t.memory };
  return selectIncludeRevision(db0 as never, new IncludeReadMemo(), target, { approved: false, ...settings }, budget);
}

describe('#6235 BLIND findings at e1193b8f', () => {
  it('F1: a carrier captured before the column never stands in for the approval\'s own row, so an inherited signature keeps its walk', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 50 } }); // no prune while the legacy rows are made
    const n = await mk('f1-legacy', 'A');
    await sign(n.id); // AT revision 1
    await tag(n.id, ['a']); // row 1 = A (signed); live 2, covered
    await approve(n.id); // recorded AT revision 2
    await tag(n.id, ['b']); // row 2 = A, its own record; live 3 carries it
    await edit(n.id, 'x'); // row 3 = A, carrying revision 2's record; live 4
    await db.nodeRevision.updateMany({ where: { nodeId: n.id }, data: { contentRevSeq: null } }); // rows 1..3 are pre-column
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 2 } });
    for (const c of ['y', 'z']) await edit(n.id, c); // rows 4, 5; live 6: the cap presses on rows 1..3
    const kept = await retained(n.id);
    expect(kept).toContain(1); // signed, and no row with a boundary can stand in
    expect(kept).toContain(2); // the approval's own row: the legacy carrier cannot stand in for it
    expect(kept).toContain(3);
    for (const rev of [2, 3]) expect(await revisionSignatureCounts(db, n.id, rev), `rev ${rev}`).toBe(true);
  });

  it('F2: the match kept for a signed and approved revision carries its approval through a second prune, and the pin selects it', async () => {
    const n = await mk('f2-cycle', 'v1');
    await sign(n.id); // AT revision 1
    await approve(n.id); // recorded AT revision 1
    await tag(n.id, ['a']); // row 1; live 2 carries both
    await tag(n.id, ['b']); // row 2; live 3
    await tag(n.id, ['c']); // row 3; live 4
    for (const c of ['x', 'y', 'z']) await edit(n.id, c); // rows 4..6; live 7: several prunes after row 1 went
    const kept = await retained(n.id);
    expect(kept).not.toContain(1);
    const pick = await selected(n.id, { rev: 1, signed: true });
    expect(pick?.revNo).toBe(4); // the newest row the signature covers
    const row = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id, revNo: pick!.revNo } });
    expect(row.approvedRevNo).toBe(1); // it carries revision 1's approval record, not another
    expect(row.approvalHash).toBe(computeApprovalHash({ title: row.name, abstract: row.abstract, content: row.content }));
    expect(await revisionSignatureCounts(db, n.id, 4)).toBe(true);
    expect((await selected(n.id, { rev: 1, approved: true }))?.revNo).toBe(4);
    expect((await selected(n.id, { rev: 1 }))?.revNo).toBe(4);
  });

  it('F3: approving an approved revision again records nothing, so a revision has at most one approval record', async () => {
    const n = await mk('f3-once', 'A');
    await approve(n.id);
    const first = await db.node.findUniqueOrThrow({ where: { id: n.id } });
    await approve(n.id);
    const again = await db.node.findUniqueOrThrow({ where: { id: n.id } });
    expect([again.approvedRevNo, again.approvedAt?.getTime(), again.approvalHash])
      .toEqual([first.approvedRevNo, first.approvedAt?.getTime(), first.approvalHash]);
  });

  it('F5: the exemption reads the history once, however many revisions were signed', async () => {
    const queriesFor = async (loc: string, signings: number) => {
      await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 50 } });
      const n = await mk(loc, 'v0');
      for (let i = 1; i <= signings; i++) { await sign(n.id); await edit(n.id, `v${i}`); }
      let queries = 0;
      const counted = db.$extends({ query: { $allModels: { async $allOperations({ args, query }) { queries += 1; return query(args); } } } });
      await revisionsExemptFromPruning(counted as never, n.id, memoryId);
      return queries;
    };
    expect(await queriesFor('f5-many', 4)).toBe(await queriesFor('f5-one', 1));
  });

  it('F4: the pruned-pin fallbacks charge every query they run to the read\'s budget', async () => {
    const n = await mk('f4-meter', 'v1');
    await sign(n.id);
    await approve(n.id);
    await tag(n.id, ['t']);
    for (const c of ['x', 'y', 'z']) await edit(n.id, c);
    expect(await retained(n.id)).not.toContain(1);
    for (const settings of [{ rev: 1 }, { rev: 1, signed: true }, { rev: 1, approved: true }]) {
      let queries = 0, charged = 0;
      const counted = db.$extends({ query: { $allModels: { async $allOperations({ args, query }) { queries += 1; return query(args); } } } });
      const budget = new ResolutionBudget();
      const charge = budget.chargeLookup.bind(budget);
      budget.chargeLookup = (count = 1) => { charged += count; charge(count); };
      expect((await selected(n.id, settings, counted, budget))?.revNo, JSON.stringify(settings)).toBe(2);
      expect(charged, JSON.stringify(settings)).toBeGreaterThanOrEqual(queries);
    }
  });
});

describe('#6235 BLIND F6: coverage by a row\'s own boundary (revisionsCoveredBy)', () => {
  const A = { name: 'T', abstract: null, content: 'A' }, B = { ...A, content: 'B' };
  const sig = { revision: 2, approvalHash: computeApprovalHash({ title: A.name, abstract: A.abstract, content: A.content }) };
  const w = (entries: Array<[number, typeof A, number | null]>) =>
    new Map<number, CoverageWitness>(entries.map(([r, f, b]) => [r, { ...f, contentRevSeq: b }]));

  it('a boundary at or below the signature covers across a missing row', () => {
    expect([...revisionsCoveredBy(sig, w([[2, A, 1], [5, A, 2]]), null)]).toEqual([2, 5]);
  });

  it('a boundary above the row\'s own number is no value: that row needs the gap-free walk', () => {
    expect([...revisionsCoveredBy(sig, w([[2, A, 1], [5, A, 9]]), null)]).toEqual([2]);
    expect([...revisionsCoveredBy(sig, w([[2, A, 1], [3, A, 9]]), null)].sort()).toEqual([2, 3]);
    // LOCAL F1 at e1193b8f, the seat's own case: R = 1, matching witnesses 1 and 2, boundary 99 on row 2.
    const r1 = { ...sig, revision: 1 };
    expect([...revisionsCoveredBy(r1, w([[1, A, 1], [2, A, 99]]), null)].sort()).toEqual([1, 2]);
  });

  it('a present contradicting row between refuses a later row whatever its boundary says', () => {
    expect([...revisionsCoveredBy(sig, w([[2, A, 1], [3, B, 3], [5, A, 2]]), null)]).toEqual([2]);
  });

  it('a boundary after the signature refuses the row even where the walk would reach it', () => {
    expect([...revisionsCoveredBy(sig, w([[2, A, 1], [3, A, 3]]), null)]).toEqual([2]);
  });

  it('legacy and boundary rows mix: legacy rows by the walk, boundary rows by their own boundary', () => {
    expect([...revisionsCoveredBy(sig, w([[2, A, null], [3, A, null], [6, A, 2], [8, A, null]]), null)].sort()).toEqual([2, 3, 6]);
  });
});

describe('#6235 SEC findings at e1193b8f', () => {
  const otherMemory = async () => (await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: `other-${generateId()}` }, as())).id;

  it('F1: with no boundary on any row, a pruned changed row ends the walk, so the restored text never counts as signed', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 50 } });
    const n = await mk('sec-f1', 'v1');
    await sign(n.id); // AT revision 1
    await edit(n.id, 'v2'); // row 1 = v1; live 2 = v2
    await edit(n.id, 'v1'); // row 2 = v2; live 3 = v1 again
    await tag(n.id, ['a']); // row 3 = v1; live 4
    await db.nodeRevision.updateMany({ where: { nodeId: n.id }, data: { contentRevSeq: null } }); // every row pre-column
    await db.nodeRevision.deleteMany({ where: { nodeId: n.id, revNo: 2 } }); // the changed row is gone
    expect(await revisionSignatureCounts(db, n.id, 1)).toBe(true);
    expect(await revisionSignatureCounts(db, n.id, 3)).toBe(false); // only the walk could reach it, and the walk ends at 2
  });

  it('F2: a pruned approved pin is never served from a carrier captured in another memory, plain or approved', async () => {
    const n = await approvedThenTagged('sec-f2');
    expect(await retained(n.id)).not.toContain(1);
    await db.nodeRevision.updateMany({ where: { nodeId: n.id, revNo: 2 }, data: { memoryId: await otherMemory() } });
    expect(await readIncluding('[{{> sec-f2 rev=1}}|{{> sec-f2 rev=1 approved}}]'))
      .toBe(`[${BROKEN_INCLUDE_NOTICE}|${BROKEN_INCLUDE_NOTICE}]`);
  });

  it('F3: a newer row captured in another memory never stands in for the signed revision on the prune side', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 50 } });
    const n = await mk('sec-f3-prune', 'v1');
    await sign(n.id); // AT revision 1
    await tag(n.id, ['a']); // row 1; live 2, covered
    await edit(n.id, 'x'); // row 2 = v1, covered by its boundary; live 3
    await db.nodeRevision.updateMany({ where: { nodeId: n.id, revNo: 2 }, data: { memoryId: await otherMemory() } });
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 2 } });
    for (const c of ['y', 'z']) await edit(n.id, c); // rows 3, 4; live 5
    expect(await retained(n.id)).toContain(1);
  });

  it('F3: a signed pin is never served from a covered row captured in another memory', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 50 } });
    const n = await mk('sec-f3-read', 'v1');
    await sign(n.id);
    await tag(n.id, ['a']);
    await edit(n.id, 'x'); // row 2 = v1, covered; live 3 = x
    await db.nodeRevision.updateMany({ where: { nodeId: n.id, revNo: 2 }, data: { memoryId: await otherMemory() } });
    await db.nodeRevision.deleteMany({ where: { nodeId: n.id, revNo: 1 } }); // revision 1 is gone
    expect(await readIncluding('[{{> sec-f3-read rev=1 signed}}|{{> sec-f3-read rev=1}}]'))
      .toBe(`[${BROKEN_INCLUDE_NOTICE}|${BROKEN_INCLUDE_NOTICE}]`);
  });
});
