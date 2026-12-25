/**
 * #7792 — updateApp on an App with no organization: a `urn` that names the slug the App already has is a no-op.
 * The portal sent the unchanged slug on every settings save, so saving a user-owned App always failed.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const REFUSAL = { code: 'BAD_USER_INPUT', message: 'Renaming via urn is not supported for user-owned Apps.' };

async function refusal(p: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as GraphQLError;
    return { code: err.extensions?.code, message: err.message };
  }
  throw new Error('expected a rejection');
}

let ownerId: string;
let appId: string;

const mkApp = (slug: string) =>
  db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Solo', urn: `solo7792:${slug}`, description: 'before' } });
const row = (id = appId) => db.app.findUniqueOrThrow({ where: { id } });
const update = (args: Record<string, unknown>, id = appId) => M.updateApp({}, { ref: id, ...args }, ctx(ownerId));

beforeEach(async () => {
  await cleanDb(db);
  ownerId = (await db.user.create({ data: { githubId: 7_792_001, githubUsername: `u7792-${generateId()}`, roles: ['READER'] } })).id;
  appId = (await mkApp('my-app')).id;
});

describe('#7792 updateApp with the unchanged slug on a user-owned App', () => {
  it.each([
    ['the slug itself', 'my-app'],
    ['a value that derives to it', 'My App'],
  ])('%s saves the other fields and leaves the URN alone', async (_label, urn) => {
    const out = await update({ urn, name: 'Renamed', description: 'after' });
    expect(out).toMatchObject({ name: 'Renamed', description: 'after' });
    expect(await row()).toMatchObject({ name: 'Renamed', description: 'after', urn: 'solo7792:my-app' });
    expect(await db.urnAlias.count({ where: { entityId: appId } })).toBe(0);
  });

  it('a slug stored in a form the derivation would change is still the App\'s own when sent unchanged', async () => {
    const legacy = await mkApp('Old_Style.');
    await update({ urn: 'Old_Style.', name: 'Renamed' }, legacy.id);
    expect(await row(legacy.id)).toMatchObject({ name: 'Renamed', urn: 'solo7792:Old_Style.' });
  });

  it('with no other field it writes nothing', async () => {
    const before = await row();
    const out = await update({ urn: 'my-app' });
    expect(out.id).toBe(appId);
    expect(await row()).toEqual(before);
  });

  it('an AI setting sent with it, and no column of the App, is still saved', async () => {
    await update({ urn: 'my-app', aiProvider: 'anthropic', aiModel: 'claude-sonnet-5-5', aiApiKey: 'sk-test-key' });
    expect(await db.aiServiceConfig.findFirst({ where: { appId } })).toMatchObject({ provider: 'anthropic' });
    expect(await row()).toMatchObject({ updatedBy: ownerId }); // the App records the change, as before
  });

  it.each([
    ['a different slug', 'other-app'],
    ['a full URN', 'hrn:app:solo7792:my-app'],
    ['the stored namespace:slug', 'solo7792:my-app'],
    ['a value with no slug in it', '!!!'],
    ['an empty string', ''],
    ['null', null],
  ])('%s keeps the refusal and writes nothing', async (_label, urn) => {
    const before = await row();
    expect(await refusal(update({ urn, name: 'Renamed' }))).toEqual(REFUSAL);
    expect(await row()).toEqual(before);
  });
});
