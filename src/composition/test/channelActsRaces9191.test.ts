/**
 * amalit-server#9191 PR A (tests only; follow-ups of #9185, #8892 C7a): race and pin tests for a memory's Channels under its own acts.
 *
 * 1. Post vs delete (F4). `deleteMemory` takes the memory structure key, the memory row FOR UPDATE, then each Channel's `<loc>:messages`
 *    path lock; a post takes the memory row FOR SHARE, then the same path lock. A post held in flight makes the delete WAIT behind it
 *    (the message lands before the tombstone); a delete held in flight makes the post wait behind it and then be refused (nothing is
 *    written after the tombstone). Neither deadlocks. Both holds are proven by pid (`waitForLockWaitersBlockedBy`), never a sleep.
 * 4. A second Channel created in the target, at a source row's address, between the merge's preflight and a page is refused by that
 *    page's `assertBatchMutable(..., { protectedReach: 'rows' })`, and the row does not move.
 * 4b. (#9432) The second relocate gate (`relocateInTx`, after the address and row locks) and the fold gate. A Channel that appears in the
 *    SOURCE at a moving row's address after the page's first gate is refused by the second gate; a Channel that appears at a folding row's
 *    address is refused by the fold gate; a Channel BELOW a folding row is not (reach `rows`, never an ancestor). The window is opened from test
 *    code only: a `$transaction` spy (before the fold's transaction) and a wrapper on the page's transaction (before its node row locks).
 * 8. A merge never rehomes an App's default Channel: an app-class memory is refused as source and as target (UNSUPPORTED_MEMORY_CLASS),
 *    and `App.defaultChannelId` and the Channel's memory are unchanged.
 * 9. After `cloneMemory`, the next post into the copied Channel gets `lastSeq + 1`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { appendChatMessage } from '../../modules/platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../modules/core/lib/nodeCrypto.js';
import { deleteMemoryInTx } from '../../modules/core/api/graphql/schema/memoryDelete.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let src: { id: string; urn: string };
let tgt: { id: string; urn: string };

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message);
  }
}

const mkNode = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, ...extra } });

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/** A message posted the way the Channel operation posts one; `inBody` runs inside the post's transaction, holding its locks. */
async function post(memoryId: string, rootId: string, loc: string, inBody?: (tx: Tx) => Promise<void>) {
  return appendChatMessage(db, { id: rootId, memoryId, loc }, await getMemoryEncryptionInfo(db, memoryId), async ({ tx, seq, msgNum }) => {
    if (inBody) await inBody(tx as Tx);
    return tx.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq } });
  }, { asChannel: true });
}

async function channelIn(memoryId: string, loc = 'chats:team') {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin.id });
  await post(memoryId, channel.chatRootNodeId, loc);
  await db.channelMember.create({ data: { channelId: channel.id, userId: admin.id } });
  return channel;
}

const knowledge = (organizationId: string, slug: string) =>
  db.memory.create({ data: { id: generateId(), organizationId, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' } });

/** A gate a test opens: `open()` releases whoever awaits `until`. */
function gate() {
  let open!: () => void;
  const until = new Promise<void>((r) => { open = r; });
  return { open, until };
}

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'r9191', urn: `r9191-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 919101, githubUsername: `r9191-admin-${t}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  src = await knowledge(org.id, 'src');
  tgt = await knowledge(org.id, 'tgt');
});

describe('#9191 item 1: a post and a delete of the same memory', () => {
  it('a post in flight makes the delete wait behind it; the message lands before the tombstone and nothing deadlocks', async () => {
    const ch = await channelIn(src.id);
    const held = gate();
    const inFlight = gate();
    let postPid = 0;
    const posted = post(src.id, ch.chatRootNodeId, 'chats:team', async (tx) => {
      postPid = await backendPid(tx);
      inFlight.open();
      await held.until;
    });
    await inFlight.until;
    const deleting = M.deleteMemory({}, { ref: src.id }, as(admin.id));
    // The delete is parked behind THIS post: its memory-row FOR UPDATE conflicts with the post's FOR SHARE.
    await waitForLockWaitersBlockedBy(db, postPid);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
    held.open();
    const landed = await posted;
    expect(await deleting).toBe(true);
    expect(landed.seq).toBe(2);
    // The message is there, and the Channel and the memory are tombstoned after it.
    const msg = await db.node.findFirstOrThrow({ where: { memoryId: src.id, nodeType: 'chat-message', seq: 2 } });
    const memory = await db.memory.findUniqueOrThrow({ where: { id: src.id } });
    expect(memory.deletedAt).not.toBeNull();
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).deletedAt).not.toBeNull();
    expect(msg.createdAt.getTime()).toBeLessThanOrEqual(memory.deletedAt!.getTime());
  }, 30_000);
  it('a delete in flight makes the post wait behind it; the post is then refused and writes nothing after the tombstone', async () => {
    const ch = await channelIn(src.id);
    const held = gate();
    const inFlight = gate();
    let deletePid = 0;
    // The delete holds the structure key and the memory row FOR UPDATE; `authorize` runs under them, so parking there is "in flight".
    const deleting = db.$transaction(async (tx) => deleteMemoryInTx(tx, as(admin.id), src.id, async () => {
      deletePid = await backendPid(tx);
      inFlight.open();
      await held.until;
    }), { timeout: 30_000 });
    await inFlight.until;
    const before = await db.node.count({ where: { memoryId: src.id, nodeType: 'chat-message' } });
    // The real post door: it authorizes outside the lock, then rechecks the Channel live under it (a delete that wins is seen there).
    const posting = codeOf(M.createChannelMessage({}, { channelRef: ch.id, body: 'late' }, as(admin.id)));
    await waitForLockWaitersBlockedBy(db, deletePid);
    held.open();
    expect(await deleting).toBe(true);
    const outcome = await posting;
    // Whichever way the refusal is worded, the post did not land after the tombstone.
    expect(outcome).toBe('CHANNEL_NOT_FOUND');
    expect(await db.node.count({ where: { memoryId: src.id, nodeType: 'chat-message' } })).toBe(before);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).not.toBeNull();
  }, 30_000);
});

describe('#9191 item 4: a Channel that appears in the target between the merge preflight and a page', () => {
  /** Runs the merge, creating a Channel in the target at `loc` once the preflight is done (when the first page opens its transaction). */
  async function mergeWithChannelAppearing(loc: string) {
    const transaction = db.$transaction.bind(db);
    let created = false;
    let busy = false;
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async (...a: unknown[]) => {
      if (!created && !busy) {
        busy = true;
        try { await ensureChannelWithRoot(db, { memoryId: tgt.id, loc, name: loc.split(':').pop()!, createdBy: admin.id }); } finally { busy = false; }
        created = true;
      }
      return (transaction as (...x: unknown[]) => unknown)(...a);
    }) as never);
    try {
      const code = await codeOf(M.mergeMemories({}, { input: { source: src.id, target: tgt.id, deleteSourceMem: true } }, as(admin.id)));
      return { code, created };
    } finally { spy.mockRestore(); }
  }

  it('a second Channel created in the target at a source row\'s address is refused by the page, and the row stays', async () => {
    await mkNode(src.id, 'zone'); // a source row AT the address the target Channel will take
    await mkNode(src.id, 'plain');
    const { code, created } = await mergeWithChannelAppearing('zone');
    expect(created).toBe(true);
    expect(code).toBe('LOC_PROTECTED');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'zone', deletedAt: null } })).toBe(1);
    expect(await db.channel.count({ where: { memoryId: tgt.id, loc: 'zone', deletedAt: null } })).toBe(1); // the Channel really appeared
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
  }, 30_000);
});

describe('#9191 item 8: a merge never rehomes an App\'s default Channel', () => {
  let appId: string;
  let appMem: { id: string };
  let defaultChannelId: string;
  beforeEach(async () => {
    appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'p', urn: `${org.urn}:p` } })).id;
    appMem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:appmem`, name: 'appmem', class: 'app', appId } });
    const { channel } = await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: appId });
    defaultChannelId = channel.id;
    await mkNode(src.id, 'plain');
    await mkNode(appMem.id, 'plain-app');
  });
  const unchanged = async () => {
    expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).defaultChannelId).toBe(defaultChannelId);
    expect((await db.channel.findUniqueOrThrow({ where: { id: defaultChannelId } })).memoryId).toBe(appMem.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: appMem.id } })).deletedAt).toBeNull();
  };
  const merge = (source: string, target: string) => M.mergeMemories({}, { input: { source, target, deleteSourceMem: true } }, as(admin.id));

  it('an app-class memory as the source is refused UNSUPPORTED_MEMORY_CLASS, and the default Channel stays', async () => {
    expect(await codeOf(merge(appMem.id, tgt.id))).toBe('UNSUPPORTED_MEMORY_CLASS');
    await unchanged();
  });

  it('an app-class memory as the target is refused UNSUPPORTED_MEMORY_CLASS, and the default Channel stays', async () => {
    expect(await codeOf(merge(src.id, appMem.id))).toBe('UNSUPPORTED_MEMORY_CLASS');
    await unchanged();
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })).toBe(1);
  });
});

describe('#9191 item 9: a clone keeps the sequence going', () => {
  it('after cloneMemory the next post into the copied Channel gets lastSeq + 1', async () => {
    const ch = await channelIn(src.id); // seq 1
    await post(src.id, ch.chatRootNodeId, 'chats:team'); // seq 2
    await post(src.id, ch.chatRootNodeId, 'chats:team'); // seq 3
    const copy = await M.cloneMemory({}, { ref: src.id, targetUrn: `hrn:mem:${org.urn}:copy` }, as(admin.id));
    const copied = await db.channel.findFirstOrThrow({ where: { memoryId: copy.id } });
    const highest = await db.node.aggregate({ where: { memoryId: copy.id, nodeType: 'chat-message' }, _max: { seq: true } });
    expect(copied.lastSeq).toBe(3);
    expect(highest._max.seq).toBe(3);
    expect((await post(copy.id, copied.chatRootNodeId, 'chats:team')).seq).toBe(copied.lastSeq + 1);
    expect((await db.channel.findUniqueOrThrow({ where: { id: copied.id } })).lastSeq).toBe(4);
    // The source keeps its own sequence.
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).lastSeq).toBe(3);
  });
});

describe('#9432 the second relocate gate and the fold gate of a merge page', () => {
  type Hook = (tx: Tx) => Promise<void>;
  /**
   * Runs the merge with `before` run once: with `at: 'transaction'` just before the first page opens its transaction; with
   * `at: 'rowLocks'` inside the first page's transaction, after its first gate and address locks and before its node row locks
   * (`SELECT id FROM nodes WHERE id = ... FOR UPDATE`), through a wrapper on the transaction client. `before` runs on its own connection.
   */
  async function mergeWith(at: 'transaction' | 'rowLocks', before: () => Promise<void>) {
    const transaction = db.$transaction.bind(db) as (...x: unknown[]) => Promise<unknown>;
    let fired = false;
    const fire = async () => { if (!fired) { fired = true; await before(); } };
    const wrap = (tx: Tx): Tx => new Proxy(tx as object, {
      get(target, prop) {
        if (prop === '$queryRaw') {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (!fired && Array.isArray(strings) && strings.join('?').includes('FROM nodes WHERE id') && strings.join('?').includes('FOR UPDATE')) await fire();
            return (target as Tx).$queryRaw(strings, ...values);
          };
        }
        const v = (target as Record<string | symbol, unknown>)[prop];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as Tx;
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async (fn: unknown, ...rest: unknown[]) => {
      if (at === 'transaction') await fire();
      return transaction(typeof fn === 'function' && at === 'rowLocks' ? (tx: Tx) => (fn as (t: Tx) => unknown)(wrap(tx)) : fn, ...rest);
    }) as never);
    try {
      const code = await codeOf(M.mergeMemories({}, { input: { source: src.id, target: tgt.id, deleteSourceMem: true } }, as(admin.id)));
      return { code, fired };
    } finally { spy.mockRestore(); }
  }
  /** A Channel row over an existing node: what a Channel created at that address would be, written without the address locks the page holds. */
  const channelOver = (memoryId: string, rootId: string, loc: string) =>
    db.channel.create({ data: { memoryId, loc, name: loc, chatRootNodeId: rootId, createdBy: admin.id } });

  it('a Channel that appears in the source at a moving row\'s address after the first gate is refused by the second gate, and the row stays', async () => {
    const zone = await mkNode(src.id, 'zone');
    await mkNode(src.id, 'plain');
    const { code, fired } = await mergeWith('rowLocks', async () => { await channelOver(src.id, zone.id, 'zone'); });
    expect(fired).toBe(true);
    expect(await db.channel.count({ where: { memoryId: src.id, loc: 'zone', deletedAt: null } })).toBe(1);
    expect(code).toBe('LOC_PROTECTED');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'zone', deletedAt: null } })).toBe(1);
    expect(await db.node.count({ where: { memoryId: tgt.id, loc: 'zone' } })).toBe(0);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
  }, 30_000);

  it('a Channel that appears in the target at a folding row\'s address is refused by the fold gate, and nothing folds', async () => {
    await mkNode(src.id, 'both', { content: 'from the source' });
    const at = await mkNode(tgt.id, 'both', { content: 'in the target' });
    const { code, fired } = await mergeWith('transaction', async () => { await channelOver(tgt.id, at.id, 'both'); });
    expect(fired).toBe(true);
    expect(await db.channel.count({ where: { memoryId: tgt.id, loc: 'both', deletedAt: null } })).toBe(1);
    expect(code).toBe('LOC_PROTECTED');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'both', deletedAt: null } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: at.id } })).content).toBe('in the target');
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
  }, 30_000);

  it('a Channel BELOW a folding row does not refuse the fold (reach rows, never an ancestor)', async () => {
    await mkNode(src.id, 'both', { content: 'from the source' });
    await mkNode(tgt.id, 'both', { content: 'in the target' });
    await channelIn(tgt.id, 'both:chat');
    const code = await codeOf(M.mergeMemories({}, { input: { source: src.id, target: tgt.id, deleteSourceMem: true } }, as(admin.id)));
    expect(code).toBe('OK');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'both', deletedAt: null } })).toBe(0);
    expect(await db.channel.count({ where: { memoryId: tgt.id, loc: 'both:chat', deletedAt: null } })).toBe(1);
  }, 30_000);
});
