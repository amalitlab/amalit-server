/**
 * #2973 PR1 (cor:agt:040:10 R35/R36, G2) — the signed serve matrix: where the serving organisation has switched signing
 * on AND the deployment ships signing, the serve picks the newest revision that is BOTH approved and signed, refusing
 * BOOT_PROMPT_NOT_SIGNED when an approved revision exists but none of them is signed (a pending-only signature
 * included), and BOOT_PROMPT_NOT_APPROVED when nothing is approved. Either conjunct false keeps today's approval-only
 * serving, and an App with no organisation has no switch at all (today's behaviour, rest on the open question
 * cor:agt:040:09 "does a user-owned App ever require signing").
 *
 * The refusals stay byte-identical in shape on bind, chat and run (the surface and the Agent only — no node, no
 * revision), because they are #2047's one typed refusal list; this file pins that the signed walk reuses it.
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../../auth/test/softPasskey.js';
import { generateId } from '../../../../shared/lib/id.js';
import { computeApprovalHash } from '../../../core/lib/approvalHash.js';
import { NEWEST_APPROVED_REVISION_SCAN_BATCHES, NEWEST_APPROVED_REVISION_SCAN_CAP } from '../../../core/lib/nodeApproval.js';
import { BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_NODE_TYPE, withCompileWrite } from '../bootPrompt.js';
import { sha256Hex, type CompiledProvenance } from '../bootCompile/provenance.js';
import { signaturePayloadBytes, SIGNATURE_PAYLOAD_V3 } from '../../../core/lib/signing/payload.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { completeSigningRequestInTransaction, createSigningRequestInTransaction } from '../../../core/lib/signing/requests.js';
import { resolveServedBootPrompt } from './serve.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { requireMemoryWriteAccess, type Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';

let orgId: string;
let memoryId: string;
let agentId: string;
let appId: string;
let workerId: string;
let signerId: string; // org ADMIN: manages the agent, so the real gate admits them to its system memory
let writerId: string; // org CONTRIBUTOR: manages nothing; the real gate refuses them in a system memory

beforeEach(async () => {
  await cleanDb(db);
  clearSignatureVerifyCache();
  process.env.SIGNING_CEREMONY_ORIGINS = ORIGIN;
  process.env.PASSKEY_RP_ID = RP;
  delete process.env.PASSKEY_SIGNING_ENABLED; // each test states the deployment policy it wants (G2's env term)
  const org = await db.organization.create({ data: { id: generateId(), name: 'sv-org', urn: 'sv-org' } });
  orgId = org.id;
  signerId = (await db.user.create({ data: { githubId: 297331, githubUsername: 'r2973-serve-signer', roles: [] } })).id;
  writerId = (await db.user.create({ data: { githubId: 297332, githubUsername: 'r2973-serve-writer', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: signerId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: writerId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: 'sv-org:sys', organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'Ada', urn: 'sv-org:ada', organizationId: orgId, systemMemoryId: memoryId } })).id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'App', urn: 'sv-org:app', organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } as never });
  workerId = (await db.worker.create({ data: { id: generateId(), appId, agentId, name: 'W', slug: 'w', signature: '', trailer: '' } })).id;
});
afterEach(() => {
  delete process.env.SIGNING_CEREMONY_ORIGINS;
  delete process.env.PASSKEY_RP_ID;
  delete process.env.PASSKEY_SIGNING_ENABLED;
});

/** The deployment's signing policy (G2's env term), read per call by the serve. */
const signingShips = (on: boolean) => {
  if (on) process.env.PASSKEY_SIGNING_ENABLED = 'true';
  else delete process.env.PASSKEY_SIGNING_ENABLED;
};
/** The organisation's switch (PR2 adds the control API; PR1 tests set the column directly). */
const switchOn = () => db.organization.update({ where: { id: orgId }, data: { bootPromptSigningRequired: true } });

const prov = (hash: string): CompiledProvenance => ({
  version: 1,
  occurrences: [{ order: 0, depth: 0, parent: null, kind: 'source', nodeId: 'src-node', revNo: 1, hash, selection: { rev: null, approved: true, signed: false } }],
});

/** A compiled node at revision 1 holding `content`, with its compile row. Approved when `approve`. */
async function compiled(content: string, approve = true) {
  const node = await withCompileWrite(() => db.node.create({
    data: { id: generateId(), memoryId, loc: `boot:${generateId().slice(0, 6)}`, name: 'compiled', content, role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE },
  }));
  await db.compiledPromptRevision.create({
    data: { compiledNodeId: node.id, compiledRevNo: 1, contentHash: sha256Hex(content), targetKind: 'AGENT', targetAgentId: agentId, provenance: prov(sha256Hex('src')) as never, occurrenceCount: 1 },
  });
  if (approve) await approveLive(node.id);
  return node.id as string;
}
async function approveLive(nodeId: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.node.update({
    where: { id: nodeId },
    data: { approvedRevNo: n.revSeq, approvedAt: new Date(), approvedByInfo: 'test', approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }) },
  });
}
/** A newer revision holding `content` (the old one kept as a history row with its approval copied onto it); approved when `approve`. */
async function recompile(nodeId: string, content: string, approve = true) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.nodeRevision.create({
    data: {
      nodeId, memoryId, loc: n.loc, name: n.name, content: n.content, revNo: n.revSeq, tags: [],
      approvedAt: n.approvedAt, approvedByInfo: n.approvedByInfo, approvalHash: n.approvalHash,
    } as never,
  });
  await withCompileWrite(() => db.node.update({
    where: { id: nodeId },
    data: { content, revSeq: n.revSeq + 1, contentRevSeq: n.revSeq + 1 },
  }));
  await db.compiledPromptRevision.create({
    data: { compiledNodeId: nodeId, compiledRevNo: n.revSeq + 1, contentHash: sha256Hex(content), targetKind: 'AGENT', targetAgentId: agentId, provenance: prov(sha256Hex('src2')) as never, occurrenceCount: 1 },
  });
  if (approve) await approveLive(nodeId);
}

/**
 * Sign the node's CURRENT revision through the real completion, with the signer check STUBBED (`mayWrite` admits
 * anyone; the signer was eligible when it was made). The org ADMIN signs by default; `as: 'contributor'` signs as the
 * CONTRIBUTOR, whom the real gate would refuse here: a signature made through the stub stands for one by a writer the
 * gate admitted. `firstWindow` registers a first passkey whose 72-hour window is still open, so the signature starts
 * PENDING — the shape cor:dmo:130:04 reads as pending until the window ends normally.
 */
async function sign(nodeId: string, opts: { firstWindow?: boolean; as?: 'admin' | 'contributor' } = {}) {
  const who = opts.as === 'contributor' ? writerId : signerId;
  const key = softPasskey();
  await insertSoftPasskey(db, who, key, { firstWindow: opts.firstWindow ?? false, label: 'Serve signer', rpId: RP });
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
    memoryId, requester: { userId: who, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  await db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
    memoryId, signerId: who, credentialId: key.credentialId,
    assertion: key.assert({
      payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash: req.approvalHash, requestId: req.id }),
      origin: ORIGIN, rpId: RP,
    }),
    mayWrite: async () => true,
  }));
}

const pointAgent = (id: string) => db.agent.update({ where: { id: agentId }, data: { bootPromptNodeId: id, bootPromptUrn: `sv-org:sys:${id}` } });
const serve = (surface: 'bind' | 'chat' | 'run' = 'bind', withWorker = true) =>
  resolveServedBootPrompt(db, { surface, appId, agent: { id: agentId, name: 'Ada' }, workerId: withWorker ? workerId : null });
const code = async (p: Promise<unknown>) => {
  try { await p; return 'SERVED'; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message; }
};
const refusalOf = async (p: Promise<unknown>): Promise<{ code: string; message: string; extensions: Record<string, unknown> } | null> => {
  try { await p; return null; } catch (e) {
    const err = e as { message?: string; extensions?: Record<string, unknown> };
    return { code: String(err.extensions?.code), message: String(err.message), extensions: err.extensions ?? {} };
  }
};

describe('#2973 serve matrix — switch on and signing shipped (the conjunction true)', () => {
  it('serves the approved and signed revision', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('signed text');
    await sign(node);
    await pointAgent(node);
    expect(await serve()).toMatchObject({ pointerLevel: 'AGENT', compiledNodeId: node, servedRevSeq: 1, content: 'signed text' });
  });

  it('refuses BOOT_PROMPT_NOT_SIGNED for an approved but unsigned revision, byte-identical in shape on every surface', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('unsigned text');
    await pointAgent(node);
    const refusals = {
      bind: await refusalOf(serve('bind')),
      chat: await refusalOf(serve('chat', false)),
      run: await refusalOf(serve('run', false)),
    };
    for (const [surface, r] of Object.entries(refusals)) {
      expect(r, surface).not.toBeNull();
      expect(r!.code, surface).toBe('BOOT_PROMPT_NOT_SIGNED');
      // R26: the refusal names the surface and the Agent only — no node id, loc or revision.
      expect(Object.keys(r!.extensions).sort(), surface).toEqual(['agentName', 'code', 'surface']);
      expect(r!.extensions.agentName, surface).toBe('Ada');
      expect(r!.extensions.surface, surface).toBe(surface);
      expect(r!.message, surface).not.toContain(node);
    }
    // One builder (#2047 refusal.ts): the message is the same for all three surfaces.
    expect(refusals.bind!.message).toBe(refusals.chat!.message);
    expect(refusals.bind!.message).toBe(refusals.run!.message);
  });

  it('refuses BOOT_PROMPT_NOT_APPROVED, never NOT_SIGNED, when no revision is approved', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('x', false); // never approved
    await pointAgent(node);
    expect(await code(serve())).toBe('BOOT_PROMPT_NOT_APPROVED');
  });

  it('refuses BOOT_PROMPT_NOT_SIGNED when the only signature is pending (its first-key window still open)', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('pending text');
    await sign(node, { firstWindow: true }); // PENDING: the window is open
    await pointAgent(node);
    expect(await code(serve())).toBe('BOOT_PROMPT_NOT_SIGNED');
  });

  // #6153 (one rule for every node): this was "refuses BOOT_PROMPT_NOT_SIGNED when the only signature is a lawful
  // writer-grade one". It is now two facts. (1) With the REAL signer check, a person who does not manage the Agent
  // cannot sign its boot prompt at all: the write gate of an Agent's system memory admits only its managers, so no
  // signature is made. (2) A signature made through the stub (standing for a writer the gate admitted) counts, like
  // every signature: there is no second, manager grade.
  it('#6153 (1): the real signer check refuses a non-manager in the Agent\'s system memory, so no signature is made', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('writer text');
    const key = softPasskey();
    await insertSoftPasskey(db, writerId, key, { label: 'Serve writer', rpId: RP });
    const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, node, {
      memoryId, requester: { userId: writerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
    }));
    const realGate = (tx: Prisma.TransactionClient) => async (userId: string, m: string) => {
      try { await requireMemoryWriteAccess({ db: tx, userId, roles: [] } as unknown as Context, m); return true; } catch { return false; }
    };
    await expect(db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
      memoryId, signerId: writerId, credentialId: key.credentialId,
      assertion: key.assert({
        payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId: node, approvalHash: req.approvalHash, requestId: req.id }),
        origin: ORIGIN, rpId: RP,
      }),
      mayWrite: realGate(tx),
    }))).rejects.toMatchObject({ code: 'SIGNER_NOT_ELIGIBLE' });
    expect(await db.nodeSignature.count({ where: { nodeId: node } })).toBe(0);
    await pointAgent(node);
    expect(await code(serve())).toBe('BOOT_PROMPT_NOT_SIGNED');
  });

  it('#6153 (2): a signature made through the stub (a writer the gate admitted) counts, with no owner recorded', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('writer text');
    await sign(node, { as: 'contributor' });
    await pointAgent(node);
    const row = await db.nodeSignature.findFirstOrThrow({ where: { nodeId: node } });
    expect([row.stampOwnerKind, row.stampOwnerId]).toEqual([null, null]);
    expect(await serve()).toMatchObject({ servedRevSeq: 1, content: 'writer text' });
  });

  it('#6153: a new signature by the manager carries NULL owner fields and the boot-prompt serve counts it', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('manager text');
    await sign(node);
    await pointAgent(node);
    const row = await db.nodeSignature.findFirstOrThrow({ where: { nodeId: node } });
    expect([row.stampOwnerKind, row.stampOwnerId]).toEqual([null, null]);
    expect(row.ceremonyStamp).not.toBeNull();
    expect(await serve()).toMatchObject({ servedRevSeq: 1, content: 'manager text' });
  });

  it('serves the newest revision that is BOTH approved and signed when a newer approved revision is unsigned (R35)', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('v1');
    await sign(node); // revision 1: approved + signed
    await recompile(node, 'v2'); // revision 2: approved, unsigned
    await pointAgent(node);
    expect(await serve()).toMatchObject({ servedRevSeq: 1, content: 'v1' });
  });

  it('a pending signature on the newer revision is not a signed one: the older approved and signed revision serves', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('v1');
    await sign(node); // revision 1: approved + signed
    await recompile(node, 'v2');
    await sign(node, { firstWindow: true }); // the newer revision: approved, only a PENDING signature
    await pointAgent(node);
    expect(await serve()).toMatchObject({ servedRevSeq: 1, content: 'v1' });
  });
});

describe('#2973 G2 — the deployment policy AND the organisation switch', () => {
  it('switch on, signing NOT shipped: approval-only serving holds (the newest approved revision serves, signatures ignored)', async () => {
    await switchOn();
    signingShips(false);
    const node = await compiled('v1');
    await sign(node); // revision 1 signed
    await recompile(node, 'v2'); // revision 2 approved, unsigned
    await pointAgent(node);
    expect(await serve()).toMatchObject({ servedRevSeq: 2, content: 'v2' });
  });

  it('switch off, signing shipped: approval-only serving holds (an unsigned approved revision serves)', async () => {
    signingShips(true);
    const node = await compiled('unsigned text'); // switch stays off (the column defaults false)
    await pointAgent(node);
    expect(await serve()).toMatchObject({ servedRevSeq: 1, content: 'unsigned text' });
  });

  it('an App with no organisation has no switch: it serves on approval alone even while signing ships', async () => {
    signingShips(true);
    // A personal App (organizationId null) and its personal Agent; today's behaviour, no "stays fixed" wording.
    const owner = signerId;
    const personalApp = (await db.app.create({ data: { id: generateId(), name: 'Personal', urn: `handle-${generateId().slice(0, 6)}:personal`, ownerUserId: owner } })).id;
    const personalAgent = (await db.agent.create({ data: { id: generateId(), name: 'Solo', urn: `handle-${generateId().slice(0, 6)}:solo`, ownerUserId: owner } })).id;
    const node = await compiled('personal text'); // approved, unsigned, in the org's memory: the serve never reads the memory's org
    await db.agent.update({ where: { id: personalAgent }, data: { bootPromptNodeId: node, bootPromptUrn: `sv-org:sys:${node}` } });
    expect(await resolveServedBootPrompt(db, { surface: 'chat', appId: personalApp, agent: { id: personalAgent, name: 'Solo' } }))
      .toMatchObject({ servedRevSeq: 1, content: 'personal text' });
  });
});

describe('#2973 × #3801 — the approved-and-signed walk past the scan cap (Bob P2-1, delta review of deef730133)', () => {
  /**
   * n APPROVED-but-unsigned revisions above the signed rev 1, seeded directly (a real recompile plus a real ceremony
   * per revision would be slow): each snapshot carries its OWN approval record (`approvedAt` plus a hash of its own
   * text), so every one reads APPROVED and fails only the signature leg — exactly the shape that buries an older
   * SIGNED revision. The live head stays unapproved, like #3801's seed.
   */
  const burySignedRevOne = async (nodeId: string, n: number) => {
    const node = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    // rev 1 keeps its approval as a snapshot (the recompile idiom); the buried rows each carry their own approval.
    await db.nodeRevision.create({ data: {
      nodeId, memoryId, loc: node.loc, name: node.name, content: node.content, revNo: node.revSeq, tags: [],
      approvedAt: node.approvedAt, approvedByInfo: node.approvedByInfo, approvalHash: node.approvalHash,
    } as never });
    const rows = Array.from({ length: n - 1 }, (_, i) => {
      const content = `approved unsigned ${i}`;
      return {
        nodeId, memoryId, loc: node.loc, name: node.name, content, revNo: node.revSeq + 1 + i, tags: [],
        approvedAt: new Date(), approvedByInfo: 'test', approvalHash: computeApprovalHash({ title: node.name, abstract: null, content }),
      };
    });
    await db.nodeRevision.createMany({ data: rows as never });
    await withCompileWrite(() => db.node.update({ where: { id: nodeId }, data: { content: 'unapproved head', revSeq: node.revSeq + n, contentRevSeq: node.revSeq + n } }));
    await db.compiledPromptRevision.create({ data: { compiledNodeId: nodeId, compiledRevNo: node.revSeq + n, contentHash: sha256Hex('unapproved head'), targetKind: 'AGENT', targetAgentId: agentId, provenance: prov(sha256Hex('src2')) as never, occurrenceCount: 1 } });
  };

  it('an older revision that is BOTH approved and signed, buried under more than the cap of approved-but-unsigned ones, still serves (R35 survives the cap)', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('signed text');
    await sign(node); // revision 1: approved + signed, now buried
    await burySignedRevOne(node, NEWEST_APPROVED_REVISION_SCAN_CAP + 5);
    await pointAgent(node);
    for (const s of ['bind', 'chat', 'run'] as const) {
      expect(await serve(s)).toMatchObject({ content: 'signed text', servedRevSeq: 1, compiledNodeId: node });
    }
  }, 120_000);

  it('past the hard ceiling it fails closed NOT_SIGNED, never NOT_APPROVED — approved-but-unsigned was passed (R36, bounded work)', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('signed text');
    await sign(node); // revision 1: approved + signed, buried past the ceiling
    await burySignedRevOne(node, NEWEST_APPROVED_REVISION_SCAN_CAP * NEWEST_APPROVED_REVISION_SCAN_BATCHES + 5);
    await pointAgent(node);
    // The walk examined cap × batches approved-but-unsigned revisions without reaching the signed one: the refusal is
    // R36's fork (an approved revision exists, none of them counted as signed), never "not approved", and never wrong text.
    // Every examined revision is APPROVED (the walk's worst case — #3801's ceiling seed skips unapproved candidates
    // pre-filter, this one pays a verdict AND a signature predicate per candidate), so the bound proof needs the room.
    expect(await code(serve())).toBe('BOOT_PROMPT_NOT_SIGNED');
  }, 120_000);

  it('the walk-exhausted NOT_SIGNED refusal arrives TYPED inside the bind-shaped default-timeout transaction, on ONE predicate read set (Clark F1, QA of 8f8d48c1)', async () => {
    await switchOn();
    signingShips(true);
    const node = await compiled('signed text');
    // #5105: the fixture is sized for the 5000 ms transaction budget, not for the hard ceiling (the ceiling itself is
    // pinned by the test above, outside any transaction). Nothing is signed, and CAP + 5 approved revisions sit
    // above rev 1: more than the 100-candidate scan cap, so the walk takes a SECOND batch and the per-candidate
    // defect form (one `nodeSignature.findMany` per approved candidate, ~105 here against the ONE read the interval
    // law issues) would still show in the count; the walk then runs out of candidates and refuses NOT_SIGNED (R36's
    // fork: approved exists, none signed). The fixture setup above runs outside the transaction; the body inside it
    // read ~10x fewer rows than the 1,005-revision ceiling fixture did (measured; see the PR).
    await burySignedRevOne(node, NEWEST_APPROVED_REVISION_SCAN_CAP + 5);
    await pointAgent(node);
    // The fixture still exceeds the scan cap (100 approved candidates per batch), so the cap leg is exercised.
    expect(await db.nodeRevision.count({ where: { nodeId: node, approvedAt: { not: null } } })).toBeGreaterThan(NEWEST_APPROVED_REVISION_SCAN_CAP);
    // A bind serves INSIDE ctx.db.$transaction(...) with DEFAULT options (resolvers.mutation.session.ts), so the walk
    // has Prisma's 5000 ms interactive-transaction budget. Judging the signed predicate per candidate re-read the node,
    // the requests, the owner, the clock and a candidate-sized span slice PER ASK — O(candidates × span) ≈ 500 K rows
    // on this very fixture — and blew that budget: the author's local reproduction hit it as a P2028 (the live
    // requests' own cause stays unclassified in the QA record, which retained no server diagnostics).
    //
    // The DETERMINISTIC assertion is the read count (Bob P2, BLIND delta at f22b3340; Rico P3, §10 delta): only the
    // signed predicate issues `nodeSignature.findMany` on this path, once per evaluation — the per-candidate form
    // issued ~one per APPROVED candidate (≈ 1000 on this fixture), the interval law issues exactly ONE. Wall time is
    // not asserted: a wall-clock ceiling would false-green on a fast box and false-red on a loaded one, while the
    // count is the shape of the defect itself. The transaction wrapper stays because the typed refusal arriving
    // within the bind's own default budget is the behaviour F1 was filed against.
    let signatureReads = 0;
    const counting = db.$extends({
      query: {
        nodeSignature: {
          async findMany({ args, query }) {
            signatureReads += 1;
            return query(args);
          },
        },
      },
    });
    const inside = await counting.$transaction(async (tx) => {
      try {
        await resolveServedBootPrompt(tx as never, { surface: 'bind', appId, agent: { id: agentId, name: 'Ada' }, workerId });
        return 'SERVED';
      } catch (e) {
        return (e as { extensions?: { code?: string } }).extensions?.code ?? `RAW:${(e as Error).message.slice(0, 120)}`;
      }
    });
    expect(inside).toBe('BOOT_PROMPT_NOT_SIGNED');
    expect(signatureReads).toBe(1);
  }, 120_000);
});
