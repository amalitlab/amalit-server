/**
 * hadron-server#6899, pull request 4: the erasure of a person on the memory-only server. Its registers hold only what `core`
 * fills and the memory-only answers (`src/composition/memoryOnly/answers.ts`); the erasure door is `auth`'s
 * (`deleteUserAccount`), as on the full server. Acceptance: erasure leaves no memory, share, membership or configuration
 * template of the person, and leaves another person's memory alone.
 *
 * Built on emptied registers, so it holds at whatever filler level the run started at (as `fillerLevel6897.test.ts` does).
 * A memory-only answer that did nothing for `erasePersonOwnedData` or `erasePersonMemberships` would report the person erased
 * and keep their memories, shares, memberships and templates: each expectation below fails on that mutant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { fillCoreForTests } from '../../modules/core/test/fill.js';
import { deleteUserAccount } from '../../modules/auth/controller/operations/deleteUser.js';
import { fillMemoryOnlyForTests, loadMemoryOnlyLists } from './fillMemoryOnly.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const registers = [authNeeds, coreNeeds, dbClientNeeds];
const restores: Array<() => void> = [];

let person: string;
let other: string;

beforeEach(async () => {
  await cleanDb(db);
  for (const register of registers) restores.push(register.clearForTests());
  fillCoreForTests();
  fillMemoryOnlyForTests();
  await loadMemoryOnlyLists();
  // The memory-only server fills every required slot of the three registers.
  expect(registers.flatMap((register) => register.unfilled())).toEqual([]);
  expect([...new Set(registers.flatMap((register) => Object.values(register.providers()).flat()))].sort()).toEqual(['core', 'memory-only']);

  person = (await db.user.create({ data: { handle: 'erase6899-person', roles: ['READER'] } })).id;
  other = (await db.user.create({ data: { handle: 'erase6899-other', roles: ['READER'] } })).id;
});

afterEach(() => { vi.restoreAllMocks(); while (restores.length > 0) restores.pop()!(); });

describe('#6899 PR 4: erasure on the memory-only server', () => {
  it('leaves no memory, share, membership or configuration template of the person, and the other person\'s memory', async () => {
    const own = await db.memory.create({ data: { class: 'private', userId: person, ownerUserId: person, name: 'Diary', urn: 'erase6899-person:diary' } });
    await db.node.create({ data: { memoryId: own.id, loc: 'entry', name: 'Entry', content: 'kept nowhere after erasure' } });
    const shared = await db.memory.create({ data: { class: 'private', userId: other, ownerUserId: other, name: 'Shared', urn: 'erase6899-other:shared' } });
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: person, grantorId: other, role: 'reader' } });
    await db.memoryMember.create({ data: { memoryId: shared.id, userId: person, role: 'reader' } });
    await db.memoryConfigTemplate.create({ data: { name: 'Mine', ownerUserId: person } });

    await deleteUserAccount(db, { targetUserId: person, actorUserId: person });

    expect(await db.memory.count({ where: { OR: [{ userId: person }, { ownerUserId: person }] } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: own.id } })).toBe(0);
    expect(await db.memoryShare.count({ where: { OR: [{ granteeId: person }, { grantorId: person }] } })).toBe(0);
    expect(await db.memoryMember.count({ where: { userId: person } })).toBe(0);
    expect(await db.memoryConfigTemplate.count({ where: { ownerUserId: person } })).toBe(0);
    expect(await db.memory.findUnique({ where: { id: shared.id }, select: { name: true } })).toEqual({ name: 'Shared' });
    expect((await db.user.findUnique({ where: { id: person }, select: { deletedAt: true } }))?.deletedAt).not.toBeNull();
  });

  it('runs the purge of the person\'s file objects after the commit, and a purge that rejects is logged, never unhandled (#8311)', async () => {
    const own = await db.memory.create({ data: { class: 'private', userId: person, ownerUserId: person, name: 'Files', urn: 'erase6899-person:files' } });
    const storageKey = `erase8311/${own.id}/file.txt`;
    await db.asset.create({ data: { memoryId: own.id, filename: 'file.txt', mimeType: 'text/plain', sizeBytes: 1, storageKey } });
    // The purge's own audit line is the one thing that can reject it (it catches every object delete): make it throw.
    const audited: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.includes('"eventType":"asset"')) { audited.push(line); throw new Error('audit sink down'); }
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });

    await expect(deleteUserAccount(db, { targetUserId: person, actorUserId: person })).resolves.not.toThrow();
    await vi.waitFor(() => expect(errors.filter((line) => line.includes('purge of the erased person'))).toHaveLength(1));

    // The purge ran for this object, the erasure stayed committed, and the log names the person but not the error text.
    expect(audited.some((line) => line.includes(storageKey) || line.includes('deleteUserAccount(' + person + ')'))).toBe(true);
    expect(await db.memory.count({ where: { id: own.id } })).toBe(0);
    expect((await db.user.findUnique({ where: { id: person }, select: { deletedAt: true } }))?.deletedAt).not.toBeNull();
    expect(errors.join('\n')).not.toContain('audit sink down');
  });
});
