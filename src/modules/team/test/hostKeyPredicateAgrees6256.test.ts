/**
 * #6256: `core` holds a copy of `team`'s "has this App key ever held host:operate" predicate, because `core` can import
 * neither `platform` (which owns `app_key_scopes`) nor `team` (where the one definition lives). This pin is the copy's
 * guard: it fails if the two disagree on a key that never held the scope, one that holds it and one whose grant was
 * revoked (scope rows are revoked, never deleted).
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { joinHostForKey } from './agentTeamHost.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { keyEverHeldHostOperate as teamPredicate } from '../lib/hostOperations/hostKey.js';
import { keyEverHeldHostOperate as corePredicate } from '../../core/api/graphql/schema/signingKeyUse5815.js';

const M = resolvers.Mutation as any;

let appId: string;
let manager: Context;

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
  manager = { db, userId: user.id, roles: ['READER'] } as Context;
});

describe('#6256: the core copy of the host-key predicate agrees with the one definition in team', () => {
  it('never held, live and revoked host:operate: both answer the same', async () => {
    const never = await mkKey('plain');
    const live = await mkKey('live');
    const revoked = await mkKey('revoked');
    for (const k of [live, revoked]) {
      await joinHostForKey(db, k.id, `h-${k.id.slice(-6)}`);
      await M.grantAppKeyScope({}, { id: k.id, scope: 'host:operate', hostId: `h-${k.id.slice(-6)}` }, manager);
    }
    await M.revokeAppKeyScope({}, { id: revoked.id, scope: 'host:operate' }, manager);
    const answers = async (id: string) => [await teamPredicate(db, id), await corePredicate(db as never, id)];
    expect(await answers(never.id)).toEqual([false, false]);
    expect(await answers(live.id)).toEqual([true, true]);
    expect(await answers(revoked.id)).toEqual([true, true]);
  });
});
