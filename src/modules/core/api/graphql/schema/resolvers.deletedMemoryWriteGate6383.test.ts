/**
 * #6383 (cor:dmo:010:04, ruling 0195: "A soft-deleted memory takes no writes ... whoever the caller is"): the shared
 * write gate `requireMemoryWriteAccess` refuses a soft-deleted memory at the top of BOTH its paths, before any arm
 * returns, with `memoryWriteForbidden()` (Vera's answer on #6383, acceptance 2 as amended 2026-12-15): the answer the
 * App-keyed path gives a missing id, and the refusal every concealing door wrapper maps to its own not-found.
 *
 * Every case first shows the LIVE twin admitted, so a red cell is red because of `deletedAt` and nothing else.
 * Acceptance 3: a live memory holding a soft-deleted node is unaffected (the gate judges the memory, the node keeps
 * its recovery rules). The door-level answer is pinned in `resolvers.deletedMemoryWriteDoors6383.test.ts`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { isMemoryWriteRefusal, requireMemoryWriteAccess, type Context } from './resolvers.helpers.js';

const ctx = (c: Omit<Context, 'db'>): Context => ({ db, ...c });

/**
 * The gate's answer in a comparable shape: ADMITTED, or the error's class and code, plus the message of a GraphQL
 * refusal (a Prisma not-found message embeds the calling source frame, so only its class and code are kept).
 */
async function answer(c: Context, memoryId: string): Promise<unknown> {
  try {
    await requireMemoryWriteAccess(c, memoryId);
    return 'ADMITTED';
  } catch (e) {
    const err = e as { constructor: { name: string }; code?: unknown; extensions?: { code?: unknown }; message: string };
    const kind = err.constructor.name;
    return { kind, code: err.code ?? err.extensions?.code ?? null, ...(kind === 'GraphQLError' ? { message: err.message } : {}) };
  }
}

/** The App-keyed path's answer for a missing id: `memoryWriteForbidden()`. */
const FORBIDDEN = { kind: 'GraphQLError', code: 'FORBIDDEN', message: 'Forbidden: no write access to this memory' };

/** Live twin admitted; soft-deleted refused with memoryWriteForbidden(), whoever the caller is. */
async function expectDeletedRefused(c: Context, memoryId: string): Promise<void> {
  expect(await answer(c, memoryId), 'the live memory is admitted').toBe('ADMITTED');
  await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
  expect(await answer(c, memoryId), 'the soft-deleted memory is refused with memoryWriteForbidden()').toEqual(FORBIDDEN);
  const err = await requireMemoryWriteAccess(c, memoryId).catch((e: unknown) => e);
  expect(isMemoryWriteRefusal(err), 'it is the gate\'s own refusal, which the concealing wrappers recognise').toBe(true);
}

let orgId: string;
let ownerId: string;
let adminId: string;
let platformOwnerId: string;
let contributorId: string;
let appId: string;

const user = async (handle: string, roles: string[] = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `${handle}-${generateId()}`, roles: roles as never } })).id;

beforeEach(async () => {
  await cleanDb(db);
  const tag = `g6383-${generateId().slice(-8)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: tag, urn: tag } })).id;
  ownerId = await user('owner');
  adminId = await user('padmin', ['ADMIN']);
  platformOwnerId = await user('powner', ['OWNER']);
  contributorId = await user('contrib');
  await db.orgMember.create({ data: { organizationId: orgId, userId: contributorId, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'App', urn: `${tag}:app`, organizationId: orgId } })).id;
});

const memory = async (data: Record<string, unknown>) =>
  (await db.memory.create({ data: { id: generateId(), name: 'm', urn: `m6383:${generateId()}`, ...data } as never })).id;

describe('#6383 person (JWT) path: a soft-deleted memory refuses with memoryWriteForbidden()', () => {
  it('its owner, on a user-owned memory (the ownerUserId arm)', async () => {
    const id = await memory({ class: 'knowledge', ownerUserId: ownerId });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: ownerId, roles: ['READER'] }), id);
  });

  it('its owner, on a user-owned Agent system memory (the arm the signer check reaches)', async () => {
    const id = await memory({ class: 'system', ownerUserId: ownerId });
    await db.agent.create({ data: { id: generateId(), name: 'A', urn: `a6383:${generateId()}`, ownerUserId: ownerId, systemMemoryId: id } as never });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: ownerId, roles: ['READER'] }), id);
  });

  it('its owner, on a personal memory (the strict-owner arm)', async () => {
    const id = await memory({ class: 'personal', userId: ownerId, ownerUserId: ownerId });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: ownerId, roles: ['READER'] }), id);
  });

  it('a platform ADMIN, on an organization memory (the ADMIN/OWNER bypass)', async () => {
    const id = await memory({ class: 'knowledge', organizationId: orgId });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: adminId, roles: ['ADMIN'] }), id);
  });

  it('a platform OWNER, on an organization memory (the ADMIN/OWNER bypass)', async () => {
    const id = await memory({ class: 'knowledge', organizationId: orgId });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: platformOwnerId, roles: ['OWNER'] }), id);
  });

  it('an organization CONTRIBUTOR, on an organization knowledge memory', async () => {
    const id = await memory({ class: 'knowledge', organizationId: orgId });
    await expectDeletedRefused(ctx({ workerCredential: null, userId: contributorId, roles: ['READER'] }), id);
  });
});

describe('#6383 App-keyed path: a soft-deleted memory refuses with memoryWriteForbidden(), as a missing id', () => {
  it('a platform ADMIN under an App (the App-path ADMIN/OWNER shortcut)', async () => {
    const id = await memory({ class: 'knowledge', organizationId: orgId });
    await expectDeletedRefused(ctx({ workerCredential: null, appId, userId: adminId, roles: ['ADMIN'] }), id);
  });

  it('a platform OWNER under an App (the App-path ADMIN/OWNER shortcut)', async () => {
    const id = await memory({ class: 'knowledge', organizationId: orgId });
    await expectDeletedRefused(ctx({ workerCredential: null, appId, userId: platformOwnerId, roles: ['OWNER'] }), id);
  });

  it('an App key acting for the owner of a free-standing personal memory (canWriteToMemory, explicit reference)', async () => {
    const id = await memory({ class: 'personal', userId: ownerId, ownerUserId: ownerId });
    await expectDeletedRefused(ctx({ workerCredential: null, appId, userId: ownerId, roles: ['READER'] }), id);
  });

  it('an App key acting for the owner of a user-owned memory (canWriteToMemory, the ownerUserId arm)', async () => {
    const id = await memory({ class: 'knowledge', ownerUserId: ownerId });
    await expectDeletedRefused(ctx({ workerCredential: null, appId, userId: ownerId, roles: ['READER'] }), id);
  });
});

describe('#6383 the App-keyed answer for a soft-deleted memory is its answer for a missing id', () => {
  it('a missing id under an App answers memoryWriteForbidden()', async () => {
    expect(await answer(ctx({ workerCredential: null, appId, userId: adminId, roles: ['ADMIN'] }), generateId())).toEqual(FORBIDDEN);
  });
});

describe('#6383 acceptance 3: a live memory holding a soft-deleted node is unaffected', () => {
  it('the owner still passes the gate of a live memory whose node is soft-deleted', async () => {
    const id = await memory({ class: 'knowledge', ownerUserId: ownerId });
    await db.node.create({ data: { id: generateId(), memoryId: id, loc: 'gone', name: 'gone', content: 'x', deletedAt: new Date() } as never });
    expect(await answer(ctx({ workerCredential: null, userId: ownerId, roles: ['READER'] }), id)).toBe('ADMITTED');
  });
});
