/**
 * #9725: an API key's `lastUsedAt` is stamped only when the stored time is null or older than KEY_USE_STAMP_WINDOW_MS,
 * by a conditional write, for both key kinds. Requests inside the window write nothing, so concurrent requests with one
 * key stop queuing on one row lock. Who authenticates, the order of the checks and the busy-fault conversion are
 * untouched (pinned in auth.test.ts); this file pins only the stamp.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { randomBytes } from 'crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { APP_KEY_PREFIX, hashAppKey, hashUserApiKey, USER_API_KEY_PREFIX, KEY_USE_STAMP_WINDOW_MS } from './auth.js';
import { credentialContextOf, credentialContextWithStatusOf } from '../test/credentialContext.js';

const req = (key: string) => ({ headers: { authorization: `Bearer ${key}` } }) as unknown as Request;
const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 50)); };

interface Kind {
  name: string;
  make: () => Promise<{ raw: string; id: string }>;
  read: (id: string) => Promise<Date | null>;
  set: (id: string, at: Date | null) => Promise<void>;
  /** The model's delegate, to count the writes a request makes. */
  model: 'userApiKey' | 'appKey';
}

const kinds: Kind[] = [
  {
    name: 'user API key',
    model: 'userApiKey',
    make: async () => {
      const user = await db.user.create({ data: { id: `u9725-${randomBytes(3).toString('hex')}`, roles: ['READER'] } });
      const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
      const row = await db.userApiKey.create({ data: { userId: user.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), label: 't', createdBy: user.id, issuedVia: 'portal', oauthScopes: [] } });
      return { raw, id: row.id };
    },
    read: async (id) => (await db.userApiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt,
    set: async (id, at) => { await db.userApiKey.update({ where: { id }, data: { lastUsedAt: at } }); },
  },
  {
    name: 'App key',
    model: 'appKey',
    make: async () => {
      const org = await db.organization.create({ data: { id: 'org-9725', name: 'org-9725', urn: 'org-9725' } });
      const app = await db.app.create({ data: { id: 'app-9725', organizationId: org.id, name: 'A', urn: 'org-9725:a' } });
      const raw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
      const row = await db.appKey.create({ data: { id: 'key-9725', appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(0, 12) + '...' } });
      return { raw, id: row.id };
    },
    read: async (id) => (await db.appKey.findUniqueOrThrow({ where: { id } })).lastUsedAt,
    set: async (id, at) => { await db.appKey.update({ where: { id }, data: { lastUsedAt: at } }); },
  },
];

/** The client with `onOp` run before each operation on the model; it sees the operation's name. */
function observed(model: Kind['model'], onOp: (operation: string) => Promise<void> | void): typeof db {
  const hook = { async $allOperations({ operation, args, query }: { operation: string; args: unknown; query: (a: unknown) => Promise<unknown> }) {
    await onOp(operation);
    return query(args);
  } };
  return db.$extends({ query: { [model]: hook } as never }) as unknown as typeof db;
}

beforeEach(async () => { await cleanDb(db); });

it('the window is a constant of at most 60 seconds', () => {
  expect(KEY_USE_STAMP_WINDOW_MS).toBeGreaterThan(0);
  expect(KEY_USE_STAMP_WINDOW_MS).toBeLessThanOrEqual(60_000);
});

describe.each(kinds)('#9725 $name', (k) => {
  it('a null lastUsedAt is stamped at once', async () => {
    const { raw, id } = await k.make();
    await credentialContextOf(req(raw), db);
    await settle();
    expect(await k.read(id)).not.toBeNull();
  });

  it('a request inside the window writes nothing: the displayed value is unchanged', async () => {
    const { raw, id } = await k.make();
    const recent = new Date(Date.now() - 1_000);
    await k.set(id, recent);
    const ctx = await credentialContextWithStatusOf(req(raw), db);
    await settle();
    expect(ctx.credentialStatus).toBe('authenticated');
    expect((await k.read(id))?.getTime()).toBe(recent.getTime());
  });

  it('a request inside the window issues no write statement at all', async () => {
    const { raw, id } = await k.make();
    await k.set(id, new Date(Date.now() - 1_000));
    let writes = 0;
    const counting = observed(k.model, (op) => { if (op.startsWith('update') || op === 'upsert') writes += 1; });
    await credentialContextOf(req(raw), counting);
    await settle();
    expect(writes).toBe(0);
  });

  it('a request past the window writes a newer time', async () => {
    const { raw, id } = await k.make();
    const old = new Date(Date.now() - KEY_USE_STAMP_WINDOW_MS - 5_000);
    await k.set(id, old);
    await credentialContextOf(req(raw), db);
    await settle();
    expect((await k.read(id))!.getTime()).toBeGreaterThan(old.getTime() + KEY_USE_STAMP_WINDOW_MS);
  });

  it('the write is conditional: a stale read cannot rewrite a time another request just stamped', async () => {
    const { raw, id } = await k.make();
    const old = new Date(Date.now() - KEY_USE_STAMP_WINDOW_MS - 5_000);
    await k.set(id, old);
    const fresh = new Date(Date.now() - 500);
    // This request loads the stale row, then another request stamps it before this one's write runs.
    const racing = observed(k.model, async (op) => { if (op.startsWith('update')) await k.set(id, fresh); });
    await credentialContextOf(req(raw), racing);
    await settle();
    expect((await k.read(id))?.getTime()).toBe(fresh.getTime());
  });

  it('a revoked key still refuses and is not stamped', async () => {
    const { raw, id } = await k.make();
    if (k.model === 'userApiKey') await db.userApiKey.update({ where: { id }, data: { revokedAt: new Date() } });
    else await db.appKey.update({ where: { id }, data: { revokedAt: new Date() } });
    const ctx = await credentialContextOf(req(raw), db);
    await settle();
    expect(ctx).toEqual({ workerCredential: null });
    expect(await k.read(id)).toBeNull();
  });
});
