/**
 * #7034 (cor:urn:030:02: an old address is judged "under exactly the same predicates" as the current one; cor:acl:140:02 Proposed:
 * the branch admits the nodes inside it on a point read): MCP `hadron_get_node` serves a moved node whose CURRENT loc is inside a
 * `memory.read` branch grant by its OLD address, whatever the old address's own memory is (gone, unreadable, read whole, read by
 * branch). Outside the branch, or with the grant revoked or expired, the answer is byte-identical to a missing node's. A node
 * served this way carries nothing from outside the branch, exactly as by its current address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, rig } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 180_000 });

const get = (urn: string) => createTestableMcpServer(keyAuth()).callToolText('hadron_get_node', { urn });
const mk = (memoryId: string, loc: string, content = 'plain') =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `n-${loc}`, content } as never });
const link = (memoryId: string, sourceId: string, targetId: string, loc: string) =>
  db.edge.create({ data: { id: generateId(), memoryId, sourceId, targetId, name: 'relates_to', loc } as never });
const grantRow = (over: Record<string, unknown>, values: Record<string, unknown>) =>
  insertGrantUnguarded({ appId: rig.app.id, userId: rig.alice } as World, {
    user_id: null, grantee_app_id: rig.app.id, issuer_user_id: rig.alice, action: 'memory.read', action_values: values,
    activated_at: raw(`${DB_NOW} - interval '2 hours'`), verification_kind: 'PASSKEY', verified_by: rig.alice, ...over,
  } as never);

type OldMemory = 'gone' | 'deleted' | 'unreadable' | 'read whole' | 'read by branch';
const OLD: OldMemory[] = ['gone', 'deleted', 'unreadable', 'read whole', 'read by branch'];

/** The old address of a moved node: an alias of `<old memory urn>:was-here`, the old memory being `old`. Answers the old and a never-existing address. */
async function oldAddress(old: OldMemory, nodeId: string) {
  let oldMemoryUrn = `gone7034-${generateId().slice(-6)}:kb`;
  if (old !== 'gone') {
    const m = await alicesMemory();
    oldMemoryUrn = m.urn;
    if (old === 'deleted') await db.memory.update({ where: { id: m.id }, data: { deletedAt: new Date() } });
    if (old === 'read whole') await activeGrant({ memory: m.id });
    if (old === 'read by branch') await activeGrant({ memory: m.id, branch: 'elsewhere' });
  }
  await db.urnAlias.create({ data: { id: generateId(), urn: `${oldMemoryUrn}:was-here`, entityType: 'NODE' as const, entityId: nodeId, reason: 'RENAME' as const } });
  return { oldUrn: `hrn:node:${oldMemoryUrn}:was-here`, missingUrn: `hrn:node:${oldMemoryUrn}:never-existed`, oldMemoryUrn };
}

/** The moved node `docs:api` of memory X, with a parent, a child, an edge out to and a link in from nodes outside the branch. */
async function world(old: OldMemory, setupGrant: (xId: string) => Promise<unknown>) {
  const x = await alicesMemory();
  const docs = await mk(x.id, 'docs');
  const moved = await mk(x.id, 'docs:api', 'moved marker7034');
  await mk(x.id, 'docs:api:child');
  const secret = await mk(x.id, 'other:secret', 'SECRET7034 outside');
  const other = await mk(x.id, 'other');
  await link(x.id, moved.id, secret.id, 'e1');
  await link(x.id, other.id, moved.id, 'e2');
  await link(x.id, docs.id, moved.id, 'e3');
  await setupGrant(x.id);
  const old_ = await oldAddress(old, moved.id);
  return {
    ...old_,
    xId: x.id,
    currentUrn: `hrn:node:${x.urn}:docs:api`,
    movedId: moved.id,
    outsideNames: [secret.id, other.id, 'n-other:secret', 'SECRET7034'],
  };
}
const inBranch = (xId: string) => activeGrant({ memory: xId, branch: 'docs' });
const clean = (text: string, urn: string) => text.replaceAll(urn, 'REF');

beforeEach(() => seedBranchRig('mv7034'));

describe('#7034 hadron_get_node: a moved node inside a branch grant, by its old address', () => {
  it.each(OLD)('old address in a memory that is %s: served', async (old) => {
    const w = await world(old, inBranch);
    const text = await get(w.oldUrn);
    expect(text).toContain(`ID: ${w.movedId}`);
    expect(text).toContain('moved marker7034');
  });

  it.each(OLD)('old address in a memory that is %s: shows nothing from outside the branch, and what its current address shows', async (old) => {
    const w = await world(old, inBranch);
    const text = await get(w.oldUrn);
    // What it does show, so the negatives below cannot pass for the wrong reason: the node, its current address, and the branch note.
    expect(text).toContain('**n-docs:api**');
    expect(text).toContain(w.currentUrn);
    expect(text).toContain('Read through: a branch of this memory');
    for (const n of w.outsideNames) expect(text).not.toContain(n);
    expect(text).not.toContain('Related:');
    expect(text).not.toContain('Referenced by:');
    // The two addresses serve the same node, byte for byte: the answer names the node's current address either way.
    expect(text).toBe(await get(w.currentUrn));
  });

  it.each(OLD)('old address in a memory that is %s: outside the branch answers like a missing node', async (old) => {
    const w = await world(old, (xId) => activeGrant({ memory: xId, branch: 'other' }));
    const missing = await get(w.missingUrn);
    expect(missing).toMatch(/not found/i);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it.each(OLD)('old address in a memory that is %s: a revoked grant answers like a missing node', async (old) => {
    const w = await world(old, (xId) => grantRow({ revoked_at: raw(`${DB_NOW} - interval '1 hour'`), revoked_by: rig.alice }, { memory: xId, branch: 'docs' }));
    const missing = await get(w.missingUrn);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it.each(OLD)('old address in a memory that is %s: an expired grant answers like a missing node', async (old) => {
    const w = await world(old, (xId) => grantRow({ expires_at: raw(`${DB_NOW} - interval '1 hour'`) }, { memory: xId, branch: 'docs' }));
    const missing = await get(w.missingUrn);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it('a whole-memory grant still serves the full projection, edges included (control)', async () => {
    const w = await world('gone', (xId) => activeGrant({ memory: xId }));
    const text = await get(w.oldUrn);
    expect(text).toContain(`ID: ${w.movedId}`);
    expect(text).toContain('n-other:secret');
    // The labels the branch test denies are live: a whole read shows them.
    expect(text).toContain('Related:');
    expect(text).toContain('Referenced by:');
  });

  it.each(OLD)('old address in a memory that is %s: a sibling sharing only a string prefix with the branch answers like a missing node', async (old) => {
    const x = await alicesMemory();
    const moved = await mk(x.id, 'docs2');
    await activeGrant({ memory: x.id, branch: 'docs' });
    const a = await oldAddress(old, moved.id);
    const missing = await get(a.missingUrn);
    expect(missing).toMatch(/not found/i);
    expect(clean(await get(a.oldUrn), a.oldUrn)).toBe(clean(missing, a.missingUrn));
  });

  // #7686 item 1: the node's CURRENT memory is deleted. `memoryReadTargetRefusal` answers `deleted` for it, so the grant admits nothing.
  // Mutation check (#7686, #7731): the answer is held by three layers at once, so only the three removed TOGETHER turn these red
  // (all five cases): the alias lookup's live-memory filter (`nodeRef.ts` `memory: { deletedAt: null }`), `memoryReadTargetRefusal`'s skip
  // and the giver's own-read check (both `readGrant.ts`, in the `(b)` loop). Each alone, or the two grant layers together, still answers
  // missing, as Elena's four single mutants showed.
  it.each(OLD)('old address in a memory that is %s: the node\'s current memory is deleted: answers like a missing node', async (old) => {
    const w = await world(old, inBranch);
    await db.memory.update({ where: { id: w.xId }, data: { deletedAt: new Date() } });
    const missing = await get(w.missingUrn);
    expect(missing).toMatch(/not found/i);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  // Mutation check (#7686, #7731): raising `if (candidates.size > 1)` in `nodeRef.ts` (the old-address candidates) turns this red; the
  // `moved.length > 1` at `nodeRef.ts:353` and `matches.length > 1` in `legacyAlias.ts` are other doors and do not decide this one.
  // #7686 item 4 (#6509): the old address names two nodes, one the caller cannot read and one that is a branch-only moved node.
  // The caller reads one claimant, so the address refuses as ambiguous (not served, and nothing of the other claimant).
  it('an old address held by two nodes, one of them inside the caller\'s branch grant: refused as ambiguous', async () => {
    const w = await world('gone', inBranch);
    const foreignMemory = await alicesMemory(); // no grant: the key cannot read it
    const foreign = await mk(foreignMemory.id, 'docs', 'foreign marker7034');
    await db.urnAlias.create({ data: { id: generateId(), urn: w.oldUrn.replace('hrn:node:', ''), entityType: 'NODE' as const, entityId: foreign.id, reason: 'RENAME' as const } });
    // The door refuses with the ambiguity error, which names neither claimant's content.
    const refusal = await get(w.oldUrn).then(() => null, (e: Error) => e);
    expect(refusal?.message).toMatch(/AMBIGUOUS_LEGACY_URN/);
    expect(refusal?.message).not.toContain('foreign marker7034');
    expect(refusal?.message).not.toContain('moved marker7034');
  });
});
