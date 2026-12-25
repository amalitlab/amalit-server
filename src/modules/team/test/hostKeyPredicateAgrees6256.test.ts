/**
 * #6256: `core` holds a copy of `team`'s "has this App key ever held host:operate" predicate, because `core` can import
 * neither `platform` (which owns `app_key_scopes`) nor `team` (where the one definition lives). This pin is the copy's
 * guard: it fails if the two disagree on a key that never held the scope, one that holds it, one whose grant was
 * revoked (scope rows are revoked, never deleted) and one that holds only another scope (#6789).
 *
 * The scope rows are seeded directly, in the shape `grantAppKeyScope` / `revokeAppKeyScope` produce (`id`, `appKeyId`, `scope`,
 * `grantedByUserId`, a `hostId` for `host:operate` only; a revoked row adds `revokedAt` and `revokedByUserId`, as
 * `chk_app_key_scopes_shape` requires), so the pin does not run the resolvers through an any-typed call (#6789 F1).
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { keyEverHeldHostOperate as teamPredicate } from '../lib/hostOperations/hostKey.js';
import { keyEverHeldHostOperate as corePredicate } from '../../core/api/graphql/schema/signingKeyUse5815.js';

let appId: string;
let managerId: string;

async function mkKey(label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Agree', urn: `agree6256-${n}.example` }, select: { id: true, urn: true } });
  const user = await db.user.create({ data: { githubId: 95 * 1_000_000 + n, githubUsername: `agree-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  appId = app.id;
  managerId = user.id;
});

/** A scope row as `grantAppKeyScope` writes it (and, with `revoked`, as `revokeAppKeyScope` leaves it). */
async function seedScope(appKeyId: string, scope: 'host:operate' | 'attention:deliver' | 'grant:read', opts: { revoked?: boolean } = {}) {
  await db.appKeyScope.create({
    data: {
      id: generateId(),
      appKeyId,
      scope,
      grantedByUserId: managerId,
      hostId: scope === 'host:operate' ? `h-${appKeyId.slice(-6)}` : null,
      ...(opts.revoked ? { revokedAt: new Date(), revokedByUserId: managerId } : {}),
    },
  });
}

describe('#6256: the core copy of the host-key predicate agrees with the one definition in team', () => {
  it('never held, live and revoked host:operate, and only another scope: both answer the same', async () => {
    const never = await mkKey('plain');
    const live = await mkKey('live');
    const revoked = await mkKey('revoked');
    const otherScope = await mkKey('other-scope');
    await seedScope(live.id, 'host:operate');
    await seedScope(revoked.id, 'host:operate', { revoked: true });
    await seedScope(otherScope.id, 'attention:deliver'); // a scope, but not host:operate: not a host key (#6789 F2)
    const answers = async (id: string) => [await teamPredicate(db, id), await corePredicate(db, id)];
    expect(await answers(never.id)).toEqual([false, false]);
    expect(await answers(live.id)).toEqual([true, true]);
    expect(await answers(revoked.id)).toEqual([true, true]);
    expect(await answers(otherScope.id)).toEqual([false, false]);
  });
});
