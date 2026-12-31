/**
 * amalit-server#8929 (S9) — no request to the registry carries a whole identity id, other than suspend and unsuspend. The registry
 * learns which accounts this server holds from nothing it is sent here: a sign-up, a rename, a push, a pull and the jobs name no id in
 * a URL or a body. (`/v1/identities/suspended` takes a prefix, S8a: not here.)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { resolveGoogleUser } from '../../auth/auth/google.js';
import { pullFeed } from '../lib/pullFeed.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { startDirectoryLoop } from '../jobs/feedJobs.js';
import { identityOf, joinFake, leaveFake, setCursor, startPushApp, userWithIdentity, type JoinedFake } from './registryFixture.js';

let ctx: JoinedFake;
const bodies: string[] = [];
beforeEach(async () => {
  bodies.length = 0;
  ctx = await joinFake();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string') bodies.push(init.body);
    return inner(input, init);
  }) as typeof fetch;
});
afterEach(() => { leaveFake(); });

it('a sign-up, a push, a gap pull and the jobs send no whole identity id in any URL or body', async () => {
  const held = identityOf(1);
  const stranger = identityOf(2);
  await userWithIdentity(held, 'nwi');
  await setCursor(0);
  await refreshDirectory(db);
  // a sign-up claims a name (its identity id comes back; it is never sent)
  const made = await resolveGoogleUser({ sub: 'g-nwi', email: 'g-nwi@example.test', emailVerified: true, name: 'Nia', picture: null, authTime: null });
  const mintedId = (await db.user.findUniqueOrThrow({ where: { id: made.id } })).identityId!;
  // a push with a gap: three changes, the server gets only the last
  ctx.fake.blockIdentity(held, 'suspended');
  ctx.fake.blockIdentity(stranger, 'suspended');
  ctx.fake.blockIdentity(mintedId, 'suspended');
  const app = await startPushApp();
  try {
    expect((await app.post({ changes: ctx.fake.pendingPush('eu').slice(-1) })).status).toBe(204);
  } finally { await app.close(); }
  await pullFeed(db);
  const stop = startDirectoryLoop(db);
  await new Promise((r) => setTimeout(r, 50));
  stop();

  const known = [held, stranger, mintedId];
  expect(ctx.requests.length).toBeGreaterThan(5);
  for (const id of known) {
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    for (const request of ctx.requests) expect(request, 'a URL').not.toContain(id);
    for (const body of bodies) expect(body, 'a body').not.toContain(id);
  }
});
