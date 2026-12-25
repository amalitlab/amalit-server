/**
 * #6794: `resolveNodeRef` reads its context memory's own URNs and former URNs on a short-loc miss. A caller resolving many refs
 * against one memory reads them once (`readContextMemoryFacts`) and passes them as `contextFacts`. The answer is the one the
 * reads would give, and facts that name another memory are not used.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { NodeNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { readContextMemoryFacts, resolveNodeRef } from './nodeRef.js';

let a: { id: string; urn: string };
let b: { id: string; urn: string };
let inA: { id: string };
let inB: { id: string };

let orgId: string;
const memory = (name: string) => db.memory.create({ data: { id: generateId(), urn: `facts6794.example:${name}`, name, class: 'knowledge', organizationId: orgId }, select: { id: true, urn: true } });
const node = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc }, select: { id: true } });
const outcome = async (p: Promise<{ id: string }>) => { try { return (await p).id; } catch (e) { return e instanceof NodeNotFoundError ? 'NOT_FOUND' : (e as Error).name; } };

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Facts Org', urn: 'facts6794.example' } })).id;
  a = await memory('a');
  b = await memory('b');
  inA = await node(a.id, 'live:loc');
  inB = await node(b.id, 'other:loc');
  // A former name of a node in `a`, and one of `b`.
  await db.urnAlias.create({ data: { urn: `${a.urn}:old-name`, entityType: 'NODE', entityId: inA.id, reason: 'RENAME' } });
  await db.urnAlias.create({ data: { urn: `${b.urn}:old-b`, entityType: 'NODE', entityId: inB.id, reason: 'RENAME' } });
});

describe('#6794 contextFacts', () => {
  it('reads the memory once: its URNs and its former URNs', async () => {
    await db.urnAlias.create({ data: { urn: 'former.example:a', entityType: 'MEMORY', entityId: a.id, reason: 'RENAME' } });
    const facts = await readContextMemoryFacts(db, a.id);
    expect(facts.memoryId).toBe(a.id);
    expect(facts.memory?.urn).toBe(a.urn);
    expect(facts.oldPrefixes).toEqual(['former.example:a']);
    expect((await readContextMemoryFacts(db, generateId())).memory).toBeNull();
  });

  it('gives the answer the reads give: a live loc, a former name, a miss', async () => {
    const facts = await readContextMemoryFacts(db, a.id);
    for (const ref of ['live:loc', 'old-name', 'nothing-here']) {
      expect(await outcome(resolveNodeRef(db, ref, a.id, { contextFacts: facts }))).toBe(await outcome(resolveNodeRef(db, ref, a.id)));
    }
    expect(await outcome(resolveNodeRef(db, 'old-name', a.id, { contextFacts: facts }))).toBe(inA.id);
    expect(await outcome(resolveNodeRef(db, 'nothing-here', a.id, { contextFacts: facts }))).toBe('NOT_FOUND');
  });

  it('facts that name another memory are not used', async () => {
    const factsOfB = await readContextMemoryFacts(db, b.id);
    // Resolved against `a`, the facts of `b` would look `old-name` up under b's URN and miss it: only the guard on the memory the
    // facts name makes this resolve.
    expect(await outcome(resolveNodeRef(db, 'old-name', a.id, { contextFacts: factsOfB }))).toBe(inA.id);
    expect(await outcome(resolveNodeRef(db, 'old-b', a.id, { contextFacts: factsOfB }))).toBe('NOT_FOUND');
  });

  it('follows a name under a former URN of the memory, and one under its legacy URN', async () => {
    await db.urnAlias.create({ data: { urn: 'former.example:a', entityType: 'MEMORY', entityId: a.id, reason: 'RENAME' } });
    await db.urnAlias.create({ data: { urn: 'former.example:a:under-former', entityType: 'NODE', entityId: inA.id, reason: 'RENAME' } });
    await db.memory.update({ where: { id: a.id }, data: { legacyUrn: 'legacy.example:a' } });
    await db.urnAlias.create({ data: { urn: 'legacy.example:a:under-legacy', entityType: 'NODE', entityId: inA.id, reason: 'RENAME' } });
    const facts = await readContextMemoryFacts(db, a.id);
    expect(facts.memory?.legacyUrn).toBe('legacy.example:a');
    for (const ref of ['under-former', 'under-legacy']) {
      expect(await outcome(resolveNodeRef(db, ref, a.id, { contextFacts: facts }))).toBe(inA.id);
      expect(await outcome(resolveNodeRef(db, ref, a.id))).toBe(inA.id);
    }
  });

  it('a deleted context memory is not found, with the facts as without', async () => {
    await db.memory.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    const facts = await readContextMemoryFacts(db, a.id);
    expect(await outcome(resolveNodeRef(db, 'old-name', a.id, { contextFacts: facts }))).toBe('NOT_FOUND');
    expect(await outcome(resolveNodeRef(db, 'old-name', a.id))).toBe('NOT_FOUND');
  });
});
