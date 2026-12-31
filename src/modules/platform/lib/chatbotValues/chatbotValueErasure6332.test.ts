/**
 * amalit-server#6332 Slice A2: erasing a person removes every chatbot value about them (`auth`'s slot
 * `erasePersonChatbotValues`, the slot ruling of issue comment 8195079814), through the real account deletion
 * (`deleteUserAccount`) on a real database.
 *
 * Fixture: one organization with App A and App B, neither owned by Ana, so both survive her erasure. Ana has values in
 * both Apps, shared and unshared; Ben has values beside hers. Each case fails when the slot's call is taken out of the
 * deletion.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { authNeeds } from '../../../auth/needs.js';
import { deleteUserAccount } from '../../../auth/controller/operations/deleteUser.js';

let ana = '';
let ben = '';
let appA = '';
let appB = '';

/** A value about `userId`, narrowed to the whole App. */
async function value(appId: string, userId: string, key: string, shared: boolean) {
  await db.chatbotValue.create({ data: { appId, scope: 'APP', userId, key, shared, value: { v: key }, writtenByKind: 'APP_KEY' } });
}

const valuesOf = (userId: string) => db.chatbotValue.findMany({ where: { userId }, select: { appId: true, key: true, shared: true }, orderBy: { key: 'asc' } });

/** Put `wrap(real)` in the place of a slot's filler for one call of `run`, then put the real one back. */
async function withSlot<S extends 'erasePersonChatbotValues' | 'endPersonGrants'>(
  slot: S,
  wrap: (real: (...args: never[]) => Promise<unknown>) => (...args: never[]) => Promise<unknown>,
  run: () => Promise<void>,
): Promise<void> {
  const real = authNeeds.use(slot) as unknown as (...args: never[]) => Promise<unknown>;
  authNeeds.provide(slot, 'platform', wrap(real) as never);
  try { await run(); } finally { authNeeds.provide(slot, 'platform', real as never); }
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cve6332', urn: `cve6332-${Date.now()}.com` } });
  appA = (await db.app.create({ data: { organizationId: org.id, name: 'cve-a', urn: `${org.urn}:cve-a` } })).id;
  appB = (await db.app.create({ data: { organizationId: org.id, name: 'cve-b', urn: `${org.urn}:cve-b` } })).id;
  ana = (await db.user.create({ data: { id: generateId(), handle: 'ana-cve6332', roles: ['READER'] } })).id;
  ben = (await db.user.create({ data: { id: generateId(), handle: 'ben-cve6332', roles: ['READER'] } })).id;
  for (const appId of [appA, appB]) for (const userId of [ana, ben]) await db.appMember.create({ data: { appId, userId, role: 'member' } });
  await value(appA, ana, 'diet', false);
  await value(appA, ana, 'nickname', true);
  await value(appB, ana, 'timezone', true);
  await value(appA, ben, 'diet', false);
  await value(appB, ben, 'nickname', true);
});

describe('#6332 A2: erasing a person removes the chatbot values about them', () => {
  it('removes the person\'s values, shared and unshared, in both Apps', async () => {
    expect(await valuesOf(ana)).toHaveLength(3);
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect(await valuesOf(ana)).toEqual([]);
    // Both Apps survive: the values went by the slot, not with an App.
    expect(await db.app.count({ where: { id: { in: [appA, appB] } } })).toBe(2);
  });

  it('leaves another person\'s values alone', async () => {
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect(await valuesOf(ben)).toEqual([
      { appId: appA, key: 'diet', shared: false },
      { appId: appB, key: 'nickname', shared: true },
    ]);
  });

  it('a deletion that fails after the slot ran leaves every value, and the person', async () => {
    let removedInTx = -1;
    await withSlot('erasePersonChatbotValues', (real) => async (...args) => {
      const answer = await real(...args) as { removed: number };
      removedInTx = answer.removed;
      return answer;
    }, () => withSlot('endPersonGrants', () => async () => { throw new Error('later step failed'); }, async () => {
      await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).rejects.toThrow('later step failed');
    }));
    // The slot did delete them inside the transaction, and the rollback brought them back.
    expect(removedInTx).toBe(3);
    expect(await valuesOf(ana)).toHaveLength(3);
    expect(await valuesOf(ben)).toHaveLength(2);
    expect((await db.user.findUniqueOrThrow({ where: { id: ana } })).deletedAt).toBeNull();
  });

  it('answers a count and nothing else', async () => {
    const answers: unknown[] = [];
    await withSlot('erasePersonChatbotValues', (real) => async (...args) => {
      const answer = await real(...args);
      answers.push(answer);
      return answer;
    }, () => deleteUserAccount(db, { targetUserId: ana, actorUserId: ana }));
    expect(answers).toEqual([{ removed: 3 }]);
    expect(Object.keys(answers[0] as object)).toEqual(['removed']);
  });
});
