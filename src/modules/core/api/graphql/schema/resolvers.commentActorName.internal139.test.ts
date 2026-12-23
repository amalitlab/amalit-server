/**
 * hadron-internal#139 — a person's name on a comment actor follows cor:acl:070:01: visible to the person, a platform
 * admin and someone who shares an organization with them; null (never an error) for anyone else. Handle stays visible.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import type { Context } from './resolvers.helpers.js';
import { loadCommentActor } from './resolvers.comments.js';

let n = 0;
const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context => ({ workerCredential: null, db, userId, roles });
let author: { id: string; handle: string };
let coMember: { id: string };
let stranger: { id: string };
let platformAdmin: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, extra: Record<string, unknown> = {}) =>
    db.user.create({ data: { githubId: 800_000_000 + n * 100 + ++seq, githubUsername: `c139-${tag}-${n}`, roles: ['READER'], ...extra } });
  author = (await user('author', { handle: `author-${n}`, name: 'Ada Author' })) as never;
  coMember = await user('co');
  stranger = await user('stranger');
  platformAdmin = await user('padmin', { roles: ['ADMIN'] });
  const org = await db.organization.create({ data: { name: 'C139', urn: `c139-${n}.example` } });
  const other = await db.organization.create({ data: { name: 'C139 other', urn: `c139o-${n}.example` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: author.id, role: 'READER' },
    { organizationId: org.id, userId: coMember.id, role: 'READER' },
    { organizationId: other.id, userId: stranger.id, role: 'READER' },
  ] });
});

describe('hadron-internal#139: the user actor of a comment, question or task', () => {
  it('a stranger gets id and handle, a null name (no handle fallback) and no error', async () => {
    const ref = await loadCommentActor(ctx(stranger.id), 'user', author.id);
    expect(ref).toMatchObject({ id: author.id, handle: author.handle, name: null });
  });

  it('an unauthenticated caller gets a null name too', async () => {
    const ref = await loadCommentActor(ctx(undefined, []), 'user', author.id);
    expect(ref).toMatchObject({ id: author.id, handle: author.handle, name: null });
  });

  it('the person, a co-member and a platform admin still see the name', async () => {
    expect((await loadCommentActor(ctx(author.id), 'user', author.id))?.name).toBe('Ada Author');
    expect((await loadCommentActor(ctx(coMember.id), 'user', author.id))?.name).toBe('Ada Author');
    expect((await loadCommentActor(ctx(platformAdmin.id, ['ADMIN']), 'user', author.id))?.name).toBe('Ada Author');
  });
});
