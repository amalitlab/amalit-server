/**
 * #6153 (signing, one rule): the proof the owner was promised BEFORE the signer's manager check is removed.
 *
 * The decision: a signature means one thing for every node, "a person who may write the node's memory signed this
 * version of it". Today the completion also judges, for a node in an Agent's system memory or an App's install memory,
 * whether the signer manages that Agent or App (the stamp's manager grade, `stampOwnerKind` / `stampOwnerId`), and the
 * `compiled-boot-prompt` count demands it. The argument for removing it: in those two kinds of memory the write gate
 * already admits only whoever manages the Agent or App, so the manager grade repeats the write gate. This file proves
 * that on UNCHANGED production code, cell by cell, with real rows and no stub:
 *
 *  (a) the REAL signer check: `requireMemoryWriteAccess({ db: tx, userId, roles: [] }, memoryId)` on a transaction
 *      client, exactly as `mayWriteIn` (`core/lib/signing/requestCeremony.ts`) asks it;
 *  (b) the OLD manager grade, computed here with the platform functions the completion uses
 *      (`bootPromptOwnerOfMemory`, then `managesApp` / `managesAgent` with the signer's LIVE platform roles read from
 *      the user row), and checked against the real thing: the real `completeSigningRequestInTransaction`, run with the
 *      real signer check, must write exactly that grade into the stamp of every admitted cell (and refuse
 *      `SIGNER_NOT_ELIGIBLE` in every refused cell).
 *
 * The claim pinned: in every cell reachable through real doors where the memory has a boot-prompt owner and (a) is
 * yes, (b) is yes. The two DRIFT cells (rows no door produces; see their describe) are the only (a) yes / (b) no.
 *
 * Plus pins of today's count for a few signatures (`revisionSignatureCounts` for both requirements), so the change
 * that removes the manager grade shows, in this file's diff, exactly which answers move.
 *
 * AFTER the change (the same file, kept): the table and the claim are unchanged (the gate is the same code, and (b) is
 * still computed with the platform functions), but the real completion now writes NO owner into any stamp, so the
 * cross-check reads [null, null] in every admitted cell. The count pins hold one answer per case (the requirement is
 * gone). Added: a row tagged over a manager grade before the change still verifies and counts, and the signer check
 * is judged under the memory's authority locks (a demotion that holds its locks makes the completion wait, and the
 * completion is then refused).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import type { Prisma, Role } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { requireMemoryWriteAccess, type Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import {
  completeSigningRequestInTransaction, createSigningRequestInTransaction, newSigningRequestId, SigningRefusal,
} from '../../modules/core/lib/signing/requests.js';
import { lazyRevisionSignatureCounts, revisionSignatureCounts } from '../../modules/core/lib/signing/revisionSignatureCounts.js';
import { signaturePayloadBytes, SIGNATURE_PAYLOAD_V3 } from '../../modules/core/lib/signing/payload.js';
import { computeApprovalHash } from '../../modules/core/lib/approvalHash.js';
import { computeStampTag, mintStampSigningKey } from '../../modules/core/lib/signing/stampKeys.js';
import { backendPid, deadline, within } from '../../shared/test/lockObserver.js';
import { clearSignatureVerifyCache } from '../../modules/auth/lib/signing/verify.js';
import { insertSoftPasskey, softPasskey } from '../../modules/auth/test/softPasskey.js';
import { bootPromptOwnerOfMemory } from '../../modules/platform/lib/bootPromptApproval.js';
import { managesAgent, managesApp } from '../../modules/platform/lib/auth/appManagement.js';

const ORIGIN = 'https://sign6153.example.test';
const RP = 'sign6153.example.test';

beforeAll(() => { clearSignatureVerifyCache(); });
beforeEach(() => {
  process.env.SIGNING_CEREMONY_ORIGINS = ORIGIN;
  process.env.PASSKEY_RP_ID = RP;
});
afterEach(() => {
  delete process.env.SIGNING_CEREMONY_ORIGINS;
  delete process.env.PASSKEY_RP_ID;
});

const MEMORY_KINDS = ['orgAgentSystem', 'personAgentSystem', 'orgAppInstall', 'personAppInstall', 'knowledge'] as const;
type MemoryKind = (typeof MEMORY_KINDS)[number];
const SIGNERS = [
  'orgOwner', 'orgAdmin', 'orgContributor', 'orgReader', 'nonMember', 'platformAdmin', 'person',
  'appOwnerInOrg', 'appOwnerOutsideOrg', 'appOtherRole', 'revokedAdmin',
] as const;
type Signer = (typeof SIGNERS)[number];
/**
 * `agentDeleted`: the Agent rows alone soft-deleted. `agentDeletedByDoor`: what `deleteAgent` writes (the Agent AND its
 * system memory soft-deleted). `orgDeleted`: the organization soft-deleted (its members' signer kinds become "a member
 * of a soft-deleted organization").
 */
const STATES = [
  'base', 'agentDeleted', 'agentDeletedByDoor', 'appDeleted', 'appUninstalled', 'installDetached', 'agentNotInstalled', 'orgDeleted',
] as const;
type State = (typeof STATES)[number];

interface World {
  tag: string;
  orgId: string;
  users: Record<Signer, string>;
  memories: Record<MemoryKind, string>;
  nodes: Record<MemoryKind, string>;
  orgAgentId: string;
  personAgentId: string;
  orgAppId: string;
  personAppId: string;
}

/** One fresh world: an organization, its people, an Agent and an App of the organization, and of one person. */
async function buildWorld(label: string): Promise<World> {
  const tag = `sg6153-${label.toLowerCase()}-${generateId().slice(-8).toLowerCase()}`;
  const users = {} as Record<Signer, string>;
  for (const s of SIGNERS) {
    users[s] = (await db.user.create({ data: { handle: `${tag}-${s.toLowerCase()}`, roles: s === 'platformAdmin' ? ['ADMIN'] : [] } })).id;
  }
  const orgId = (await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } })).id;
  const member = (userId: string, role: Role, deletedAt: Date | null = null) =>
    db.orgMember.create({ data: { organizationId: orgId, userId, role, deletedAt } });
  await member(users.orgOwner, 'OWNER');
  await member(users.orgAdmin, 'ADMIN');
  await member(users.orgContributor, 'CONTRIBUTOR');
  await member(users.orgReader, 'READER');
  await member(users.appOwnerInOrg, 'READER');
  await member(users.appOtherRole, 'READER');
  await member(users.revokedAdmin, 'ADMIN', new Date());
  const P = users.person;

  const orgSystem = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'org-sys', urn: `${tag}-o:sys`, organizationId: orgId } })).id;
  const personSystem = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'p-sys', urn: `${tag}-p:sys`, ownerUserId: P } })).id;
  const orgAgentId = (await db.agent.create({ data: { id: generateId(), name: 'OrgAgent', urn: `${tag}-o:agent`, organizationId: orgId, systemMemoryId: orgSystem } })).id;
  const personAgentId = (await db.agent.create({ data: { id: generateId(), name: 'PersonAgent', urn: `${tag}-p:agent`, ownerUserId: P, systemMemoryId: personSystem } })).id;
  const orgAppId = (await db.app.create({ data: { id: generateId(), name: `${tag}-oapp`, urn: `${tag}-o:app`, organizationId: orgId } })).id;
  const personAppId = (await db.app.create({ data: { id: generateId(), name: `${tag}-papp`, urn: `${tag}-p:app`, ownerUserId: P } })).id;
  await db.appAgent.create({ data: { appId: orgAppId, agentId: orgAgentId } });
  await db.appAgent.create({ data: { appId: personAppId, agentId: personAgentId } });
  for (const appId of [orgAppId, personAppId]) {
    await db.appMember.create({ data: { appId, userId: users.appOwnerInOrg, role: 'owner' } });
    await db.appMember.create({ data: { appId, userId: users.appOwnerOutsideOrg, role: 'owner' } });
    await db.appMember.create({ data: { appId, userId: users.appOtherRole, role: 'member' } });
  }
  const orgInstall = (await db.memory.create({ data: {
    id: generateId(), class: 'system', name: 'org-install', urn: `${tag}-o:install`, organizationId: orgId,
    appId: orgAppId, installOfAgentId: orgAgentId, isInstallMemory: true,
  } })).id;
  const personInstall = (await db.memory.create({ data: {
    id: generateId(), class: 'system', name: 'p-install', urn: `${tag}-p:install`, ownerUserId: P,
    appId: personAppId, installOfAgentId: personAgentId, isInstallMemory: true,
  } })).id;
  const knowledge = (await db.memory.create({ data: {
    id: generateId(), class: 'knowledge', visibility: 'ORGANIZATION', name: 'k', urn: `${tag}-o:k`, organizationId: orgId,
  } as never })).id;
  const memories: Record<MemoryKind, string> = {
    orgAgentSystem: orgSystem, personAgentSystem: personSystem, orgAppInstall: orgInstall, personAppInstall: personInstall, knowledge,
  };
  const nodes = {} as Record<MemoryKind, string>;
  for (const k of MEMORY_KINDS) {
    nodes[k] = (await db.node.create({ data: { id: generateId(), memoryId: memories[k], loc: `prompt-${k.toLowerCase()}`, name: 'Prompt', content: `text of ${k}` } as never })).id;
  }
  return { tag, orgId, users, memories, nodes, orgAgentId, personAgentId, orgAppId, personAppId };
}

async function applyState(w: World, state: State): Promise<void> {
  const now = new Date();
  switch (state) {
    case 'base': return;
    case 'agentDeleted':
      await db.agent.updateMany({ where: { id: { in: [w.orgAgentId, w.personAgentId] } }, data: { deletedAt: now } });
      return;
    case 'agentDeletedByDoor':
      await db.agent.updateMany({ where: { id: { in: [w.orgAgentId, w.personAgentId] } }, data: { deletedAt: now } });
      await db.memory.updateMany({ where: { id: { in: [w.memories.orgAgentSystem, w.memories.personAgentSystem] } }, data: { deletedAt: now } });
      return;
    case 'appDeleted':
      await db.app.updateMany({ where: { id: { in: [w.orgAppId, w.personAppId] } }, data: { deletedAt: now } });
      return;
    case 'appUninstalled':
      await db.app.updateMany({ where: { id: { in: [w.orgAppId, w.personAppId] } }, data: { uninstalledAt: now } });
      return;
    case 'installDetached':
      await db.memory.updateMany({ where: { id: { in: [w.memories.orgAppInstall, w.memories.personAppInstall] } }, data: { installOfAgentId: null } });
      return;
    case 'agentNotInstalled':
      await db.appAgent.deleteMany({ where: { appId: { in: [w.orgAppId, w.personAppId] } } });
      return;
    case 'orgDeleted':
      await db.organization.update({ where: { id: w.orgId }, data: { deletedAt: now } });
      return;
  }
}

/** (a) The real signer check, asked exactly as `mayWriteIn` asks it: on a transaction client, `roles: []`, every error a no. */
async function gateAdmits(userId: string, memoryId: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    try {
      await requireMemoryWriteAccess({ db: tx, userId, roles: [] } as unknown as Context, memoryId);
      return true;
    } catch {
      return false;
    }
  });
}

/** (b) The old manager grade, as the completion computed it: the boot-prompt owner, then the shared manager gate on live roles. */
async function oldManagerGrade(userId: string, memoryId: string): Promise<{ owner: { kind: 'AGENT' | 'APP'; id: string } | null; manager: boolean }> {
  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    const owner = await bootPromptOwnerOfMemory(tx, memoryId);
    if (!owner) return { owner: null, manager: false };
    const [u] = await tx.$queryRaw<Array<{ roles: Role[] }>>`SELECT roles FROM users WHERE id = ${userId}`;
    const ctx = { workerCredential: null, db: tx, userId, roles: u?.roles ?? [] };
    const manager = owner.kind === 'APP' ? await managesApp(ctx, owner) : await managesAgent(ctx, owner);
    return { owner: { kind: owner.kind, id: owner.id }, manager };
  });
}

/** The real signer check as the completion is handed it (the body of `mayWriteIn`). */
const realMayWrite = (tx: Prisma.TransactionClient) => async (userId: string, memoryId: string): Promise<boolean> => {
  try {
    await requireMemoryWriteAccess({ db: tx, userId, roles: [] } as unknown as Context, memoryId);
    return true;
  } catch {
    return false;
  }
};

/**
 * A request on the node's current revision (opened with no named signer: its creation asks nothing of the signer),
 * then the REAL completion by `signerId` with the real signer check. Returns the stamp's owner fields, or the refusal.
 */
async function signReal(nodeId: string, signerId: string): Promise<{ ok: true; stampOwnerKind: string | null; stampOwnerId: string | null } | { ok: false; code: string }> {
  const memoryId = (await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { memoryId: true } })).memoryId;
  const key = softPasskey();
  await insertSoftPasskey(db, signerId, key, { label: 'Signer key', rpId: RP });
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
    memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  try {
    await db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
      memoryId, signerId, credentialId: key.credentialId,
      assertion: key.assert({
        payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash: req.approvalHash, requestId: req.id }),
        origin: ORIGIN, rpId: RP,
      }),
      mayWrite: realMayWrite(tx),
    }));
  } catch (e) {
    if (e instanceof SigningRefusal) return { ok: false, code: e.code };
    throw e;
  }
  const row = await db.nodeSignature.findFirstOrThrow({ where: { signingRequestId: req.id } });
  return { ok: true, stampOwnerKind: row.stampOwnerKind, stampOwnerId: row.stampOwnerId };
}

type Cell = { state: string; memory: MemoryKind; signer: Signer; gate: boolean; owner: string; grade: boolean };
const fmt = (c: Cell) => `${c.state} | ${c.memory} | ${c.signer} | gate=${c.gate ? 'Y' : 'n'} | owner=${c.owner} | grade=${c.grade ? 'Y' : 'n'}`;

/** Every cell of one world, each (b) checked against the real completion's stamp. */
async function cellsOf(w: World, state: string): Promise<Cell[]> {
  const out: Cell[] = [];
  for (const memory of MEMORY_KINDS) {
    for (const signer of SIGNERS) {
      const userId = w.users[signer];
      const memoryId = w.memories[memory];
      const gate = await gateAdmits(userId, memoryId);
      const old = await oldManagerGrade(userId, memoryId);
      const real = await signReal(w.nodes[memory], userId);
      const where = `${state} ${memory} ${signer}`;
      if (gate) {
        expect(real, `${where}: the real completion signs where the real gate admits`).toMatchObject({ ok: true });
        const r = real as { stampOwnerKind: string | null; stampOwnerId: string | null };
        // #6153: the completion judges no manager grade any more; every stamp records no owner. (Before the change
        // this asserted that helper (b) equalled the real stamp in every admitted cell, and it did.)
        expect([r.stampOwnerKind, r.stampOwnerId], `${where}: the real stamp records no owner`).toEqual([null, null]);
      } else {
        expect(real, `${where}: the real completion refuses where the real gate refuses`).toEqual({ ok: false, code: 'SIGNER_NOT_ELIGIBLE' });
      }
      const ownerName = old.owner == null ? '-'
        : old.owner.kind === 'APP' ? (old.owner.id === w.orgAppId ? 'APP:orgApp' : old.owner.id === w.personAppId ? 'APP:personApp' : 'APP:?')
          : (old.owner.id === w.orgAgentId ? 'AGENT:orgAgent' : old.owner.id === w.personAgentId ? 'AGENT:personAgent' : 'AGENT:other');
      out.push({ state, memory, signer, gate, owner: ownerName, grade: old.manager });
    }
  }
  return out;
}

/** The claim: where the memory has a boot-prompt owner and the real gate admits, the old code gave the manager grade. */
function claimViolations(cells: Cell[]): string[] {
  return cells.filter((c) => c.owner !== '-' && c.gate && !c.grade).map(fmt);
}

/**
 * The pinned table, `signerGateImpliesManager6153.golden.txt`: one line per cell, `state | memory | signer | gate |
 * owner | grade`, where `gate` is (a), `owner` what `bootPromptOwnerOfMemory` resolves and `grade` is (b). Generated by
 * running this file on unchanged code with SIGNER_GATE_GOLDEN_WRITE=1, then read row by row. Never regenerate it to
 * make a red run green; refused under CI.
 */
const GOLDEN_PATH = fileURLToPath(new URL('./signerGateImpliesManager6153.golden.txt', import.meta.url));
const GOLDEN_WRITE = process.env.SIGNER_GATE_GOLDEN_WRITE === '1';
const golden = () => readFileSync(GOLDEN_PATH, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
const written = new Map<string, string[]>();
afterAll(() => {
  if (!GOLDEN_WRITE) return;
  if (process.env.CI) throw new Error('SIGNER_GATE_GOLDEN_WRITE is refused under CI.');
  const header = [
    '# #6153 signer gate vs the old manager grade: state | memory | signer | gate | owner | grade. Generated by',
    '# signerGateImpliesManager6153.test.ts with SIGNER_GATE_GOLDEN_WRITE=1 on the code before the manager grade was removed.',
  ];
  writeFileSync(GOLDEN_PATH, [...header, ...STATES.flatMap((s) => written.get(s) ?? [])].join('\n') + '\n');
});

describe('#6153 the signer gate admits only managers where a boot-prompt owner exists (real rows, real gate, real completion)', () => {
  for (const state of STATES) {
    it(`state ${state}`, async () => {
      const w = await buildWorld(state);
      await applyState(w, state);
      const cells = await cellsOf(w, state);
      expect(claimViolations(cells), `${state}: a cell where the gate admits but the old grade was writer-only`).toEqual([]);
      if (GOLDEN_WRITE) { written.set(state, cells.map(fmt)); return; }
      expect(cells.map(fmt)).toEqual(golden().filter((l) => l.startsWith(`${state} | `)));
    }, 240_000);
  }
});

/**
 * Drift: two shapes NO door produces (see the notes), made by raw writes. They are the only cells where (a) is yes and
 * (b) is no, which is why they are labelled and kept apart from the claim.
 */
describe('#6153 drift cells (raw writes; no door produces them)', () => {
  it('DRIFT 1: two Agents name one organization system memory, the LOWEST id in another organization', async () => {
    // Doors looked for: createAgent (systemMemoryRef promotion) and updateAgent's first attach both refuse a memory a
    // LIVE Agent already names ("already the system memory of another agent") and require the memory's own tenant
    // (assertSystemMemoryOwner); a system memory cannot be transferred (memoryTransfer: UNSUPPORTED_MEMORY_CLASS);
    // deleteAgent soft-deletes the system memory with the Agent, and no door restores a memory or an Agent; the account
    // merge moves Agents and memories of one user together. So no door leaves a second Agent in another tenant.
    const w = await buildWorld('drift1');
    const org2 = (await db.organization.create({ data: { id: generateId(), name: `${w.tag}-o2`, urn: `${w.tag}-o2` } })).id;
    const current = await db.agent.findUniqueOrThrow({ where: { id: w.orgAgentId } });
    // A LOWER id than the organization's own Agent (a zero time prefix sorts below every minted UUIDv7).
    const lowId = `00000000-0000-7000-8000-${generateId().replace(/-/g, '').slice(-12)}`;
    expect(lowId < current.id).toBe(true);
    await db.agent.create({ data: { id: lowId, name: 'Elsewhere', urn: `${w.tag}-o2:agent`, organizationId: org2, systemMemoryId: w.memories.orgAgentSystem } });
    const admin = w.users.orgAdmin;
    expect(await gateAdmits(admin, w.memories.orgAgentSystem)).toBe(true);
    const old = await oldManagerGrade(admin, w.memories.orgAgentSystem);
    expect(old).toEqual({ owner: { kind: 'AGENT', id: lowId }, manager: false });
    expect(await signReal(w.nodes.orgAgentSystem, admin)).toEqual({ ok: true, stampOwnerKind: null, stampOwnerId: null });
    // #6153: the signature counts (it did not before: its stamp carried no manager grade).
    expect(await revisionSignatureCounts(db, w.nodes.orgAgentSystem, 1)).toBe(true);
  }, 60_000);

  it("DRIFT 2: a person's system memory whose owner is not its Agent's owner", async () => {
    // Doors looked for: createAgent / updateAgent's first attach (assertSystemMemoryOwner: same user); the account merge
    // (mergeOwnerNamespacedUrns moves memories.owner_user_id and agents.owner_user_id of the source together); memory
    // transfer refuses class system. No door re-owns one side only.
    const w = await buildWorld('drift2');
    const other = (await db.user.create({ data: { handle: `${w.tag}-other` } })).id;
    await db.agent.update({ where: { id: w.personAgentId }, data: { ownerUserId: other } });
    const P = w.users.person;
    expect(await gateAdmits(P, w.memories.personAgentSystem)).toBe(true); // the memory's owner writes it
    expect(await oldManagerGrade(P, w.memories.personAgentSystem)).toEqual({ owner: { kind: 'AGENT', id: w.personAgentId }, manager: false });
    expect(await signReal(w.nodes.personAgentSystem, P)).toEqual({ ok: true, stampOwnerKind: null, stampOwnerId: null });
    // #6153: the memory's owner may write it, and that is what the signature now means: it counts.
    expect(await revisionSignatureCounts(db, w.nodes.personAgentSystem, 1)).toBe(true);
  }, 60_000);
});

/**
 * The count for a signature. Before #6153 each row was [case, compiled-boot-prompt, include]; since #6153 there is one
 * predicate, asked as the boot-prompt serve asks it (the lazy walk) and as an include asks it (the single ask), so each
 * row is [case, counts]: the diff of this table is the list of answers the ruling changed.
 */
describe('#6153 count pins (one rule)', () => {
  /** A stamp-less row seeded over a completed request: the pre-stamp shape. */
  async function seedPreStamp(nodeId: string, signerId: string): Promise<void> {
    const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const approvalHash = computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content });
    const requestId = newSigningRequestId();
    const key = softPasskey();
    const passkeyId = await insertSoftPasskey(db, signerId, key, { label: 'Seeded key', rpId: RP });
    await db.signingRequest.create({ data: {
      id: requestId, nodeId, revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3,
      requesterUserId: signerId, expiresAt: new Date(Date.now() + 3600_000), state: 'open',
    } });
    const a = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash, requestId }), origin: ORIGIN, rpId: RP });
    await db.nodeSignature.create({ data: {
      id: generateId(), nodeId, signingRequestId: requestId, signerId, passkeyCredentialId: passkeyId,
      revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3, rpId: RP,
      authenticatorData: new Uint8Array(a.authenticatorData), clientDataJson: new Uint8Array(a.clientDataJson), signature: new Uint8Array(a.signature),
    } });
    await db.$executeRaw`UPDATE signing_requests SET state = 'completed' WHERE id = ${requestId}`;
  }
  /** As the boot-prompt serve asks it (the lazy walk), and as an include asks it (the single ask): one predicate since #6153. */
  const answers = async (nodeId: string): Promise<[boolean]> => {
    const rev = (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).revSeq;
    const serve = await lazyRevisionSignatureCounts(db, nodeId)(rev);
    expect(await revisionSignatureCounts(db, nodeId, rev), 'the walk and the single ask agree').toBe(serve);
    return [serve];
  };

  it('the answers', async () => {
    const rows: Array<[string, boolean]> = [];
    const w = await buildWorld('counts');

    // 1. A manager (the org ADMIN) signs in the organization Agent's system memory.
    expect(await signReal(w.nodes.orgAgentSystem, w.users.orgAdmin)).toMatchObject({ ok: true, stampOwnerKind: null });
    rows.push(['manager-signed in a system memory', ...(await answers(w.nodes.orgAgentSystem))]);

    // 2. A writer (the org CONTRIBUTOR) signs in an ordinary (knowledge) memory: no boot-prompt owner there.
    expect(await signReal(w.nodes.knowledge, w.users.orgContributor)).toMatchObject({ ok: true, stampOwnerKind: null });
    rows.push(['signed in an ordinary memory', ...(await answers(w.nodes.knowledge))]);

    // 3. A manager signs in the person Agent's system memory, then the memory's Agent is replaced by a raw write: the
    //    old Agent lets go of it and a new Agent of the same person names it.
    expect(await signReal(w.nodes.personAgentSystem, w.users.person)).toMatchObject({ ok: true, stampOwnerKind: null });
    await db.agent.update({ where: { id: w.personAgentId }, data: { systemMemoryId: null } });
    await db.agent.create({ data: { id: generateId(), name: 'Replacement', urn: `${w.tag}-p:replacement`, ownerUserId: w.users.person, systemMemoryId: w.memories.personAgentSystem } });
    rows.push(['signed, then the memory\'s Agent replaced by raw write', ...(await answers(w.nodes.personAgentSystem))]);

    // 4. A pre-stamp row (all stamp columns NULL) over a completed request, by the org ADMIN, in the org App's install memory.
    await seedPreStamp(w.nodes.orgAppInstall, w.users.orgAdmin);
    rows.push(['pre-stamp row', ...(await answers(w.nodes.orgAppInstall))]);

    // 5. A manager signs in the person App's install memory; the node moves to the knowledge memory, then back.
    expect(await signReal(w.nodes.personAppInstall, w.users.person)).toMatchObject({ ok: true, stampOwnerKind: null });
    await db.node.update({ where: { id: w.nodes.personAppInstall }, data: { memoryId: w.memories.knowledge } });
    rows.push(['moved to another memory', ...(await answers(w.nodes.personAppInstall))]);
    await db.node.update({ where: { id: w.nodes.personAppInstall }, data: { memoryId: w.memories.personAppInstall } });
    rows.push(['moved back', ...(await answers(w.nodes.personAppInstall))]);

    expect(rows).toEqual([
      ['manager-signed in a system memory', true],
      ['signed in an ordinary memory', true],
      ['signed, then the memory\'s Agent replaced by raw write', true],
      ['pre-stamp row', false],
      ['moved to another memory', false],
      ['moved back', true],
    ]);
  }, 120_000);
});

/**
 * #6153: a row the completion tagged over a manager grade BEFORE the change (owner columns set) still verifies and
 * counts. Made here the only way such a row can be made now: the stamp computed with the registry's own key over the
 * owner fields, as the old completion did.
 */
describe('#6153 rows made before the change', () => {
  it('an old row that carries a manager grade still verifies and counts; its owner fields stay bound by the tag', async () => {
    const w = await buildWorld('oldrow');
    const nodeId = w.nodes.orgAgentSystem;
    const signerId = w.users.orgAdmin;
    const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const approvalHash = computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content });
    const requestId = newSigningRequestId();
    const key = softPasskey();
    const passkeyId = await insertSoftPasskey(db, signerId, key, { label: 'Old key', rpId: RP });
    await db.signingRequest.create({ data: {
      id: requestId, nodeId, revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3,
      requesterUserId: signerId, expiresAt: new Date(Date.now() + 3600_000), state: 'open',
    } });
    const a = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash, requestId }), origin: ORIGIN, rpId: RP });
    const stampKey = await db.$transaction((tx) => mintStampSigningKey(tx));
    const owner = { ownerKind: 'AGENT' as const, ownerId: w.orgAgentId };
    const input = {
      keyId: stampKey.id, nodeId, signingRequestId: requestId, signerId, credentialId: key.credentialId,
      revision: n.revSeq, approvalHash, memoryId: n.memoryId, ...owner,
    };
    const rowId = generateId();
    await db.nodeSignature.create({ data: {
      id: rowId, nodeId, signingRequestId: requestId, signerId, passkeyCredentialId: passkeyId,
      revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3, rpId: RP,
      authenticatorData: new Uint8Array(a.authenticatorData), clientDataJson: new Uint8Array(a.clientDataJson), signature: new Uint8Array(a.signature),
      ceremonyStamp: new Uint8Array(computeStampTag(stampKey.key, input)), stampKeyId: stampKey.id, stampMemoryId: n.memoryId,
      stampOwnerKind: owner.ownerKind, stampOwnerId: owner.ownerId,
    } });
    await db.$executeRaw`UPDATE signing_requests SET state = 'completed' WHERE id = ${requestId}`;
    expect(await revisionSignatureCounts(db, nodeId, n.revSeq)).toBe(true);
    expect(await lazyRevisionSignatureCounts(db, nodeId)(n.revSeq)).toBe(true);
    // The tag still binds the owner it was made over: rewritten in place (triggers off), the row stops counting.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRaw`UPDATE node_signatures SET stamp_owner_id = ${w.personAgentId} WHERE id = ${rowId}`;
    });
    expect(await revisionSignatureCounts(db, nodeId, n.revSeq)).toBe(false);
  }, 60_000);
});

/**
 * #6153 mutant finding: the completed-request leg had no pin of its own. Every row a test could make with a stamp
 * came from the real completion, whose request is completed, and every seeded row without one already failed on the
 * stamp. Here a row carries a VALID stamp (made with the registry's own key, as the completion makes it) over a request
 * the ceremony never completed: the stamp leg passes and only the completed-request leg refuses it.
 */
describe('#6153 a valid stamp over a request that was not completed', () => {
  it('does not count while the request is open or after it is withdrawn; the same row shape over a completed request counts', async () => {
    const w = await buildWorld('reqleg');
    const signerId = w.users.orgContributor;
    const nodeId = w.nodes.knowledge;
    const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const approvalHash = computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content });
    /** A stamped row over a fresh open request; returns the request id. */
    const stampedRow = async (): Promise<string> => {
      const requestId = newSigningRequestId();
      const key = softPasskey();
      const passkeyId = await insertSoftPasskey(db, signerId, key, { label: 'Leg key', rpId: RP });
      await db.signingRequest.create({ data: {
        id: requestId, nodeId, revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3,
        requesterUserId: signerId, expiresAt: new Date(Date.now() + 3600_000), state: 'open',
      } });
      const a = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash, requestId }), origin: ORIGIN, rpId: RP });
      const stampKey = await db.$transaction((tx) => mintStampSigningKey(tx));
      const tag = computeStampTag(stampKey.key, {
        keyId: stampKey.id, nodeId, signingRequestId: requestId, signerId, credentialId: key.credentialId,
        revision: n.revSeq, approvalHash, memoryId: n.memoryId, ownerKind: null, ownerId: null,
      });
      await db.nodeSignature.create({ data: {
        id: generateId(), nodeId, signingRequestId: requestId, signerId, passkeyCredentialId: passkeyId,
        revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3, rpId: RP,
        authenticatorData: new Uint8Array(a.authenticatorData), clientDataJson: new Uint8Array(a.clientDataJson), signature: new Uint8Array(a.signature),
        ceremonyStamp: new Uint8Array(tag), stampKeyId: stampKey.id, stampMemoryId: n.memoryId,
      } });
      return requestId;
    };
    const open = await stampedRow();
    expect(await revisionSignatureCounts(db, nodeId, n.revSeq), 'request left open').toBe(false);
    await db.$executeRaw`UPDATE signing_requests SET state = 'withdrawn' WHERE id = ${open}`;
    expect(await revisionSignatureCounts(db, nodeId, n.revSeq), 'request withdrawn').toBe(false);
    const done = await stampedRow();
    await db.$executeRaw`UPDATE signing_requests SET state = 'completed' WHERE id = ${done}`;
    expect(await revisionSignatureCounts(db, nodeId, n.revSeq), 'control: request completed').toBe(true);
  }, 60_000);
});

/**
 * #6153: the signer check is judged under the memory's authority locks. In an Agent's system memory the completion now
 * asks `writeAuthorityLocks.first` (the Agent, its organization and the signer, then the signer's member row FOR SHARE)
 * as its first statement, before the node row and the signer check, so a demotion of the signing ADMIN that is in flight makes the completion WAIT, and the
 * completion then decides on the demotion. Observed with `pg_blocking_pids`, never judged by timing.
 *
 * The demotion is staged on a raw connection with the statements `updateOrgMember` runs (`withAuthorizedTx`: the
 * org, actor and target anchors shared, the org and user rows FOR SHARE, then the member row's UPDATE) and held open.
 */
describe('#6153 the signer check waits for a demotion that holds its locks', () => {
  let gate: Client;
  let observer: Client;
  let gatePid: number;
  beforeEach(async () => {
    gate = new Client({ connectionString: process.env.DATABASE_URL });
    observer = new Client({ connectionString: process.env.DATABASE_URL });
    await gate.connect();
    await observer.connect();
    await gate.query(`SET statement_timeout = '30s'`);
    await observer.query(`SET statement_timeout = '10s'`);
    gatePid = await backendPid(gate);
  });
  afterEach(async () => {
    await gate.query('ROLLBACK').catch(() => undefined);
    await gate.end().catch(() => undefined);
    await observer.end().catch(() => undefined);
  });

  /** A request on the node and the signer's assertion over it, ready to complete. */
  async function prepared(nodeId: string, signerId: string) {
    const memoryId = (await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { memoryId: true } })).memoryId;
    const key = softPasskey();
    await insertSoftPasskey(db, signerId, key, { label: 'Lock key', rpId: RP });
    const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
      memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
    }));
    const assertion = key.assert({
      payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash: req.approvalHash, requestId: req.id }),
      origin: ORIGIN, rpId: RP,
    });
    /** The real completion with the real signer check; resolves 'signed' or the refusal code. */
    return () => db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
      memoryId, signerId, credentialId: key.credentialId, assertion, mayWrite: realMayWrite(tx),
    }), { timeout: 30_000, maxWait: 10_000 }).then(() => 'signed', (e) => {
      if (e instanceof SigningRefusal) return e.code;
      throw e;
    });
  }

  it('the completion waits for the demotion, then is refused; one started after the demotion committed is refused', async () => {
    const w = await buildWorld('lock');
    const nodeId = w.nodes.orgAgentSystem;
    const signer = w.users.orgAdmin;
    const complete = await prepared(nodeId, signer);
    const completeLater = await prepared(nodeId, signer);

    // The demotion, held open (updateOrgMember by the org OWNER, demoting the ADMIN to READER).
    await gate.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    for (const [kind, id] of [['org', w.orgId], ['user', w.users.orgOwner], ['user', signer]] as const) {
      await gate.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1), hashtext($2))`, [`authorization:${kind}`, id]);
    }
    await gate.query(`SELECT id FROM organizations WHERE id = $1 FOR SHARE`, [w.orgId]);
    await gate.query(`SELECT id FROM users WHERE id = ANY($1) FOR SHARE`, [[w.users.orgOwner, signer]]);
    await gate.query(`UPDATE org_members SET role = 'READER' WHERE organization_id = $1 AND user_id = $2`, [w.orgId, signer]);

    const dl = deadline(15_000);
    const outcome = complete();
    let settled = false;
    void outcome.then(() => { settled = true; }, () => { settled = true; });
    // Bounded poll: a backend blocked by the demotion's connection, or the completion settling first (no wait).
    let waited = false;
    while (!settled && !waited && dl.left() > 0) {
      await observer.query('SELECT pg_stat_clear_snapshot()');
      const r = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`, [gatePid]);
      if (r.rows.length > 0) waited = true;
      else await new Promise((res) => setTimeout(res, 25));
    }
    expect(waited, 'the completion waits on the demotion\'s locks before it judges the signer').toBe(true);
    await gate.query('COMMIT');
    expect(await within(dl, 'the completion', outcome)).toBe('SIGNER_NOT_ELIGIBLE');
    expect(await completeLater()).toBe('SIGNER_NOT_ELIGIBLE');
    expect(await db.nodeSignature.count({ where: { nodeId } })).toBe(0);
  }, 60_000);

  /**
   * The ORDER: authority before the node row (the authority protocol's order, the one every node write door keeps). The
   * gate holds the request's node row; the completion is observed waiting on it, and at that moment it already holds
   * the Agent's authority anchor (shared) and the signer's member row lock. A completion that locked the node first
   * would be waiting here with neither.
   */
  it('the authority locks are taken before the node row', async () => {
    const w = await buildWorld('order');
    const nodeId = w.nodes.orgAgentSystem;
    const signer = w.users.orgAdmin;
    const complete = await prepared(nodeId, signer);
    const memoryId = (await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { memoryId: true } })).memoryId;
    const agent = await db.agent.findFirstOrThrow({ where: { systemMemoryId: memoryId }, select: { id: true } });

    await gate.query('BEGIN');
    await gate.query(`SELECT id FROM nodes WHERE id = $1 FOR UPDATE`, [nodeId]);

    const dl = deadline(15_000);
    const outcome = complete();
    let settled = false;
    void outcome.then(() => { settled = true; }, () => { settled = true; });
    let blockedPid: number | null = null;
    while (!settled && blockedPid === null && dl.left() > 0) {
      await observer.query('SELECT pg_stat_clear_snapshot()');
      const r = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`, [gatePid]);
      if (r.rows.length > 0) blockedPid = Number(r.rows[0]!.pid);
      else await new Promise((res) => setTimeout(res, 25));
    }
    expect(blockedPid, 'the completion waits on the node row the gate holds').not.toBeNull();
    const held = await observer.query<{ anchor: string; member: string }>(
      `SELECT
         (SELECT count(*) FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted AND mode = 'ShareLock'
            AND classid = hashtext($2)::oid AND objid = hashtext($3)::oid)::text AS anchor,
         (SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
           WHERE l.pid = $1 AND l.granted AND c.relname = 'org_members' AND l.mode = 'RowShareLock')::text AS member`,
      [blockedPid, 'authorization:agent', agent.id]);
    await gate.query('ROLLBACK');
    expect(await within(dl, 'the completion', outcome)).toBe('signed');
    expect(held.rows[0], 'held while waiting on the node row: the Agent anchor and the member row lock').toEqual({ anchor: '1', member: '1' });
  }, 60_000);
});
