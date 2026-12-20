/**
 * #7109 slice 1: `Query.channel` asks the set-limited question ("may this caller read THIS memory?",
 * `accessibleMemoryIdsAmong`) instead of building the caller's whole readable set. The decisions are unchanged
 * (hrn:node:hadronmemory.com:specs:cor:acl:010:01), and no kind of caller gets an "all" arm
 * (hrn:node:hadronmemory.com:specs:cor:acl:120:01). The full decision table of the set form is column `gS` of
 * `composition/test/accessGateDecisions6153.test.ts`.
 */
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { resolveAuthContext } from '../../../lib/requestSessionBinding.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

const ids: Record<string, string> = {};
let rawKey = '';

/** Every `memory` query made through `ctx.db`, as its `where` clause. */
function recording(): { client: Context['db']; wheres: Array<Record<string, unknown> | undefined> } {
  const wheres: Array<Record<string, unknown> | undefined> = [];
  const client = db.$extends({
    query: {
      memory: {
        $allOperations({ args, query }) {
          wheres.push((args as { where?: Record<string, unknown> }).where);
          return query(args);
        },
      },
    },
  }) as unknown as Context['db'];
  return { client, wheres };
}

const userCtx = (name: string, client: Context['db'] = db): Context =>
  ({ db: client, userId: ids[name], roles: name === 'admin' ? ['ADMIN'] : ['READER'] }) as Context;

async function keyCtx(): Promise<Context> {
  const auth = await resolveAuthContext(
    { headers: { authorization: `Bearer ${rawKey}` }, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
    db,
  );
  return { db, ...auth } as unknown as Context;
}

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o7109', urn: 'o7109' } });
  for (const [name, role] of [['member', 'CONTRIBUTOR'], ['outsider', null], ['admin', null]] as const) {
    const user = await db.user.create({ data: { handle: `u7109-${name}`, email: `u7109-${name}@example.test`, roles: name === 'admin' ? ['ADMIN'] : ['READER'] } });
    ids[name] = user.id;
    if (role) await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role } });
  }
  for (const [name, visibility] of [['held', 'ORGANIZATION'], ['public', 'PUBLIC'], ['other', 'ORGANIZATION']] as const) {
    const memory = await db.memory.create({
      data: { id: generateId(), name, urn: `o7109:${name}`, class: 'knowledge', visibility, organizationId: org.id },
    });
    ids[name] = memory.id;
  }
  for (const name of ['held', 'public'] as const) {
    const channel = await M.createChannel(null, { input: { memoryRef: ids[name], loc: 'chats:team', name: 'Team' } }, userCtx('member'));
    ids[`${name}Channel`] = channel.id;
  }
  const app = await db.app.create({ data: { id: generateId(), name: 'a7109', urn: 'o7109:a7109', organizationId: org.id } });
  rawKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(rawKey), keyPreview: rawKey.slice(-4) } });
  const own = await db.memory.create({
    data: { id: generateId(), name: 'own', urn: 'o7109:own', class: 'app', appId: app.id, organizationId: org.id },
  });
  const ownChannel = await M.createChannel(null, { input: { memoryRef: own.id, loc: 'chats:team', name: 'Team' } }, userCtx('admin'));
  ids.ownChannel = ownChannel.id;
});

afterAll(async () => {
  await cleanDb(db);
});

const read = async (ctx: Context, channel: string) => (await Q.channel(null, { ref: ids[channel] }, ctx))?.id ?? null;

describe('#7109 a channel read answers as before', () => {
  it('a member and a platform admin read it; an outsider does not', async () => {
    expect(await read(userCtx('member'), 'heldChannel')).toBe(ids.heldChannel);
    expect(await read(userCtx('admin'), 'heldChannel')).toBe(ids.heldChannel);
    expect(await read(userCtx('outsider'), 'heldChannel')).toBeNull();
  });

  // The control for the refusals below: the key is live and reads what its App holds.
  it('a pure App key reads a Channel held in its own App memory', async () => {
    expect(await read(await keyCtx(), 'ownChannel')).toBe(ids.ownChannel);
  });

  it('a pure App key stays refused a Channel held in a PUBLIC knowledge memory (cor:acl:010:01 allows it: its own slice)', async () => {
    expect(await read(await keyCtx(), 'publicChannel')).toBeNull();
    expect(await read(await keyCtx(), 'heldChannel')).toBeNull();
  });
});

describe('#7109 a channel read asks the database only about the memory it holds', () => {
  it.each(['member', 'outsider', 'admin'])('%s: every memory query names its ids', async (name) => {
    const { client, wheres } = recording();
    await read(userCtx(name, client), 'heldChannel');
    expect(wheres.length).toBeGreaterThan(0);
    expect(wheres.filter((where) => where?.id === undefined)).toEqual([]);
  });
});
