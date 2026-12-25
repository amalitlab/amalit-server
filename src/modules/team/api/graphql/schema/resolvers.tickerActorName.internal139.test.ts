/**
 * hadron-internal#139 — Ticker.owner and TickerSubscription.createdBy follow cor:acl:070:01 for a person's name: visible to
 * the person, a platform admin and a co-member; null (no handle in its place, no error) for anyone else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildASTSchema, parse, assertObjectType, isNonNullType, getNamedType } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { tickerFieldResolvers } from './resolvers.ticker.js';
import { teamChatMutations } from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { renderTicker } from '../../../mcp/tickerTools.js';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context => ({ workerCredential: null, db, userId, roles });
const T = tickerFieldResolvers as any;
let n = 0;
let owner: { id: string; handle: string };
let coMember: { id: string };
let stranger: { id: string };
let platformAdmin: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, extra: Record<string, unknown> = {}) =>
    db.user.create({ data: { githubId: 810_000_000 + n * 100 + ++seq, githubUsername: `t139-${tag}-${n}`, roles: ['READER'], ...extra } });
  owner = (await user('owner', { handle: `owner-${n}`, name: 'Olga Owner' })) as never;
  coMember = await user('co');
  stranger = await user('stranger');
  platformAdmin = await user('padmin', { roles: ['ADMIN'] });
  const org = await db.organization.create({ data: { name: 'T139', urn: `t139-${n}.example` } });
  const other = await db.organization.create({ data: { name: 'T139 other', urn: `t139o-${n}.example` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: owner.id, role: 'READER' },
    { organizationId: org.id, userId: coMember.id, role: 'READER' },
    { organizationId: other.id, userId: stranger.id, role: 'READER' },
  ] });
});

afterEach(() => { vi.restoreAllMocks(); });

const owned = () => ({ ownerWorkerId: null, ownerUserId: owner.id });
const subscribed = () => ({ createdByWorkerId: null, createdBy: owner.id });

describe('hadron-internal#139: the ticker actor surfaces', () => {
  it('a stranger reads Ticker.owner with id, handle and urn, a null name, and no error', async () => {
    const o = await T.Ticker.owner(owned(), {}, ctx(stranger.id));
    expect(o).toMatchObject({ id: owner.id, handle: owner.handle, name: null });
    expect(o.urn).toContain(owner.handle);
  });

  it('a stranger reads TickerSubscription.createdBy the same way', async () => {
    const c = await T.TickerSubscription.createdBy(subscribed(), {}, ctx(stranger.id));
    expect(c).toMatchObject({ id: owner.id, handle: owner.handle, name: null });
  });

  it('an unauthenticated caller gets a null name', async () => {
    expect((await T.Ticker.owner(owned(), {}, ctx(undefined, [])))?.name).toBeNull();
  });

  it('the person, a co-member and a platform admin still see the name', async () => {
    for (const viewer of [ctx(owner.id), ctx(coMember.id), ctx(platformAdmin.id, ['ADMIN'])]) {
      expect((await T.Ticker.owner(owned(), {}, viewer))?.name).toBe('Olga Owner');
      expect((await T.TickerSubscription.createdBy(subscribed(), {}, viewer))?.name).toBe('Olga Owner');
    }
  });

  it('a reader who may see the name of a person whose name is unset gets the handle', async () => {
    const unnamed = await db.user.create({ data: { githubId: 819_000_000 + n, githubUsername: `t139-unnamed-${n}`, handle: `unnamed-${n}`, roles: ['READER'] } });
    const o = await T.Ticker.owner({ ownerWorkerId: null, ownerUserId: unnamed.id }, {}, ctx(unnamed.id));
    expect(o).toMatchObject({ id: unnamed.id, name: `unnamed-${n}`, handle: `unnamed-${n}` });
    expect((await T.Ticker.owner({ ownerWorkerId: null, ownerUserId: unnamed.id }, {}, ctx(stranger.id)))?.name).toBeNull();
  });

  it('the MCP ticker list line names the owner by URN for a stranger, never as null, and by name for a co-member', async () => {
    // createTicker announces to the team chat; the spy is restored in afterEach.
    vi.spyOn(teamChatMutations, 'createTeamChatMessage').mockResolvedValue({} as never);
    const orgRow = await db.organization.findFirstOrThrow({ where: { urn: `t139-${n}.example` } });
    // createTicker needs a manager of the App's organization.
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgRow.id, userId: owner.id } }, data: { role: 'ADMIN' } });
    const app = await db.app.create({ data: { organizationId: orgRow.id, name: 'T', urn: `${orgRow.urn}:t` } });
    const made = await (resolvers.Mutation as any).createTicker({}, { appRef: app.id, input: { name: 'Owned', cadenceSeconds: 600 } }, ctx(owner.id));
    const row = await db.ticker.findUniqueOrThrow({ where: { id: made.id } });
    const asStranger = await renderTicker(row as never, ctx(stranger.id));
    expect(asStranger).toMatch(new RegExp(`owner hrn:user:${escapeRegExp(owner.handle)}\\b`));
    expect(asStranger).not.toMatch(/owner null/);
    expect(asStranger).not.toContain('Olga Owner');
    expect(await renderTicker(row as never, ctx(coMember.id))).toMatch(/owner Olga Owner\b/);
  });

  it('every comment, question and task-side actor field is typed CommentActorRef, whose name is nullable (a null is never an error)', () => {
    const schema = buildASTSchema(typeof typeDefs === 'string' ? parse(typeDefs) : typeDefs);
    expect(isNonNullType(assertObjectType(schema.getType('CommentActorRef')).getFields().name!.type)).toBe(false);
    const typed: string[] = [];
    for (const type of Object.values(schema.getTypeMap())) {
      if (!/^(Comment|Question|AgentTask|Task)/.test(type.name) || type.name.startsWith('__')) continue;
      let fields;
      try { fields = assertObjectType(type).getFields(); } catch { continue; }
      for (const [fieldName, f] of Object.entries(fields)) {
        const named = getNamedType(f.type).name;
        // Every actor reference in these types is a CommentActorRef (nullable name); none is ActorRef or another ref type.
        if (/ActorRef$/.test(named) && named !== 'CommentActorRef') typed.push(`${type.name}.${fieldName}: ${named}`);
      }
    }
    expect(typed).toEqual([]);
  });

  it('the two fields have their own type with a nullable name; ActorRef.name stays non-null', () => {
    const schema = buildASTSchema(typeof typeDefs === 'string' ? parse(typeDefs) : typeDefs);
    expect(isNonNullType(assertObjectType(schema.getType('TickerActorRef')).getFields().name!.type)).toBe(false);
    expect(isNonNullType(assertObjectType(schema.getType('ActorRef')).getFields().name!.type)).toBe(true);
    expect(String(assertObjectType(schema.getType('Ticker')).getFields().owner!.type)).toBe('TickerActorRef');
    expect(String(assertObjectType(schema.getType('TickerSubscription')).getFields().createdBy!.type)).toBe('TickerActorRef');
  });
});
