import { generateDataKey } from '../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey } from '../../core/lib/nodeCrypto.js';
import { makeKeyVerifier } from '../../core/lib/memoryUnlock.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';



import { previewMemberSplitGroup, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

// #9130 row 8 (QAKP "creating", cor:cht:010:02): when an old memory is split, a share stays only on the memory of the
// App that created the old one. Every other App's new memory starts unshared. A group with a share no longer refuses.
let owner: string, ben: string, org: { id: string; urn: string }, agentId: string, source: string, a: string, b: string, chatRoot: string;
let proofs: any[];
const NEXT_YEAR = new Date(Date.now() + 365 * 86_400_000);
const LAST_YEAR = new Date(Date.now() - 365 * 86_400_000);

async function user() {
  return (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
}
async function share(memoryId: string, granteeId: string, role: 'reader' | 'writer', endsAt: Date | null = null) {
  await db.memoryShare.create({ data: { memoryId, granteeId, grantorId: owner, role, endsAt, createdBy: owner } });
}

beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  owner = await user();
  ben = await user();
  org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ben, role: 'READER' } });
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } })).id;
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  a = await app('a');
  b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agentId } })).id;
  chatRoot = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'B message', createdBy: owner } });
  await db.node.create({ data: { memoryId: source, loc: 'note', name: 'note', content: 'A note', createdBy: owner } });
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: chatRoot, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});
// The plan paths of #9346's share carry rule that no test named (amalit-server#9349, items 1 to 5 and 8). Tests only: each pin
// fails on its own mutant of `appMemberSplitExecutor.ts` (the plan, "QAKP creating" / "QANW", cor:cht:010:02).
const decisionOf = async (appId: string, client: any = db) =>
  (await previewMemberSplitGroup(client, { ownerUserId: owner, proofs })).manifest.shares.find(s => s.appId === appId && s.granteeId === ben);
const holdingRow = (extra: object = {}) => db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId, ...extra } });
/** A second old memory of the same person, created in `creatingAppId`, with a note of its own. */
async function secondSource(creatingAppId: string, extra: object = {}) {
  const agent2 = (await db.agent.create({ data: { name: 'Agent2', urn: `${org.urn}:agent2`, organizationId: org.id, createdBy: owner } })).id;
  for (const appId of [a, b]) await db.appAgent.create({ data: { appId, agentId: agent2 } });
  const s2 = (await db.memory.create({ data: { name: 'legacy2', urn: `${org.urn}:legacy2`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: creatingAppId, userMemoryOfAgentId: agent2, ...extra } })).id;
  proofs.push({ sourceMemoryId: s2, provenance: { creatingApp: { appId: creatingAppId, evidenceRef: 'reviewed-source2' }, chats: [] } });
  return s2;
}

/** A client whose transactions answer `agent.findUniqueOrThrow` (read only by `memberHoldingTenant`) with a failure. */
function clientWhoseTenantCannotBeRead() {
  return {
    $transaction: (cb: (tx: any) => Promise<unknown>, opts?: unknown) =>
      (db as any).$transaction((tx: any) => cb(new Proxy(tx, {
        get(t, p) {
          const v = t[p];
          if (p === 'agent') return new Proxy(v, { get: (at, ap) => (ap === 'findUniqueOrThrow' ? async () => { throw new Error('tenant unreadable'); } : typeof at[ap] === 'function' ? at[ap].bind(at) : at[ap]) });
          return typeof v === 'function' ? v.bind(t) : v;
        },
      })), opts),
  };
}

describe('#9349 items 1 and 4: a tenant that cannot be read drops the share (TENANT_UNREADABLE), the preview does not throw', () => {
  it('the new memory\'s tenant cannot be read: the share is dropped with TENANT_UNREADABLE and the preview answers', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const client = clientWhoseTenantCannotBeRead();
    await expect(previewMemberSplitGroup(client as never, { ownerUserId: owner, proofs })).resolves.toBeDefined();
    expect(await decisionOf(a, client)).toMatchObject({ appId: a, outcome: 'dropped', reason: 'TENANT_UNREADABLE', role: null, endsAt: null });
  });

  it('with the tenant readable the same group keeps the share (the pin above is the stub, not the group)', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept' });
  });

  it('an existing App memory names the tenant itself: nothing is read, so an unreadable tenant does not matter there', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await holdingRow();
    expect(await decisionOf(a, clientWhoseTenantCannotBeRead())).toMatchObject({ outcome: 'kept' });
  });
});

describe('#9349 item 2: only the old memories with a node or the creating App pick the new memory\'s encryption', () => {
  it('an encrypted old memory that sends nothing to the creating App does not make its memory private', async () => {
    const key = generateDataKey();
    const s2 = await secondSource(b);
    const node = await db.node.create({ data: { memoryId: s2, loc: 'note2', name: 'note2', content: 'secret', createdBy: owner } });
    const fields = encryptNodeFieldsWithKey({ content: node.content, abstract: node.abstract, data: node.data }, key);
    await db.node.update({ where: { id: node.id }, data: { ...fields, data: fields.data as never } });
    await db.memory.update({ where: { id: s2 }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys: new Map([[s2, key]]) });
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'kept', reason: undefined });
  });

  it('an encrypted old memory created in the creating App does: that memory is private, so no share', async () => {
    const key = generateDataKey();
    const s2 = await secondSource(a);
    const node = await db.node.create({ data: { memoryId: s2, loc: 'note2', name: 'note2', content: 'secret', createdBy: owner } });
    const fields = encryptNodeFieldsWithKey({ content: node.content, abstract: node.abstract, data: node.data }, key);
    await db.node.update({ where: { id: node.id }, data: { ...fields, data: fields.data as never } });
    await db.memory.update({ where: { id: s2 }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys: new Map([[s2, key]]) });
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'dropped', reason: 'PRIVATE_MEMORY' });
  });
});

describe('#9349 item 2, an old memory with only a file that lands in the creating App through another old memory\'s note', () => {
  /** The file of `s2` (created in App b, no node of its own) is used by the shared old memory's note, which goes to App a: the file lands in a.
   *  The note reference is the fixture's way to route a file across Apps (a node of any old memory may use a file of another); the plan reads the file's App from it. */
  async function fileOfS2UsedByTheNote(s2: string) {
    const asset = await db.asset.create({ data: { memoryId: s2, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    const note = await db.node.findFirstOrThrow({ where: { memoryId: source, loc: 'note' } });
    await db.node.update({ where: { id: note.id }, data: { data: { asset: { id: asset.id } } } });
  }

  it('an encrypted file-only old memory of another App, shared beside the first: it is not among the memories that pick the new memory\'s encryption, so the share stays', async () => {
    const key = generateDataKey();
    const s2 = await secondSource(b);
    await fileOfS2UsedByTheNote(s2);
    await db.memory.update({ where: { id: s2 }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys: new Map([[s2, key]]) });
    expect(p.manifest.assets).toEqual([expect.objectContaining({ sourceMemoryId: s2, appId: a })]);
    expect(p.manifest.nodes.some(n => n.sourceMemoryId === s2)).toBe(false);
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'kept', reason: undefined });
  });

  // What this pins: a file contributor of another organization is refused (the landing check reads the organization of every old memory that lands).
  // The tenant PICK cannot be pinned for files: any source of another organization that lands there already makes the answer OTHER_ORGANIZATION, whichever Agent the plan reads.
  it('an old memory of another organization with only a file that lands in the creating App, shared beside the first: no share (OTHER_ORGANIZATION)', async () => {
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `o-${generateId()}.example` } });
    const s2 = await secondSource(b, { organizationId: org2.id });
    await fileOfS2UsedByTheNote(s2);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.assets).toEqual([expect.objectContaining({ sourceMemoryId: s2, appId: a })]);
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'dropped', reason: 'OTHER_ORGANIZATION' });
  });
});

describe('#9349 item 2, the creating App\'s own file-only old memory', () => {
  it('an encrypted old memory with only a file, created in the creating App and shared beside the first: the new memory is private, so no share', async () => {
    const key = generateDataKey();
    const s2 = await secondSource(a);
    await db.asset.create({ data: { memoryId: s2, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await db.memory.update({ where: { id: s2 }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys: new Map([[s2, key]]) });
    expect(p.manifest.assets).toEqual([expect.objectContaining({ sourceMemoryId: s2, appId: a })]);
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'dropped', reason: 'PRIVATE_MEMORY' });
  });
});

describe('#9349 item 3: an ended share already on an existing App memory does not block', () => {
  it('the existing App memory holds content and Ben\'s share on it ended: it is carried (narrowed to ended), not NOT_SHARED_BY_ALL', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await holdingRow();
    await db.node.create({ data: { memoryId: h.id, loc: 'already', name: 'already', content: 'content of the App memory', createdBy: owner } });
    await share(h.id, ben, 'reader', LAST_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', role: 'reader', endsAt: LAST_YEAR.toISOString() });
  });
});

describe('#9349 item 3, control', () => {
  it('the same existing App memory with a LIVE share of Ben: carried on the carried terms, the same way', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await holdingRow();
    await db.node.create({ data: { memoryId: h.id, loc: 'already', name: 'already', content: 'content of the App memory', createdBy: owner } });
    await share(h.id, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept', role: 'reader', endsAt: NEXT_YEAR.toISOString() });
  });
});

describe('#9349 item 5: a file alone that lands in an App counts as an old memory landing there', () => {
  it('an unshared old memory created in the creating App with only a file: no share (NOT_SHARED_BY_ALL)', async () => {
    const s2 = await secondSource(a);
    await db.asset.create({ data: { memoryId: s2, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.assets).toEqual([expect.objectContaining({ sourceMemoryId: s2, appId: a })]);
    expect(p.manifest.nodes.some(n => n.sourceMemoryId === s2)).toBe(false);
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' });
  });
});

describe('#9349 item 8: an unshared old memory whose only node for the creating App is soft-deleted', () => {
  it('leaves the share kept: a deleted node does not land, so that old memory does not need the share', async () => {
    const s2 = await secondSource(b);
    const gone = await db.node.create({ data: { memoryId: s2, loc: 'chat:gone', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner, deletedAt: new Date() } });
    proofs.find(p => p.sourceMemoryId === s2).provenance.chats = [{ rootNodeId: gone.id, appId: a, evidenceRef: 'reviewed-chat2' }];
    await db.node.create({ data: { memoryId: s2, loc: 'note2', name: 'note2', content: 'stays in b', createdBy: owner } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.nodes.some(n => n.sourceMemoryId === s2 && n.appId === a)).toBe(false);
    expect(p.manifest.shares.find(s => s.appId === a)).toMatchObject({ outcome: 'kept', sourceMemoryIds: [source] });
  });
});
