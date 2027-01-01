/**
 * amalit-server#9559: `startChat` stamps the caller's id as `added_by` on the Channel members it opens with the chat
 * (`openChatChannel`). Erasure holds the person's `users` row FOR UPDATE, rewrites every stamp naming them to the marker,
 * drops their memberships, soft-deletes the row and commits; a start that wrote its stamp after that sweep would keep an
 * erased id. Each case holds the row as an erasure does, starts the chat, proves the start waits behind the holder, runs
 * the sweep and the soft delete, commits, and shows the start refused and no member row or stamp naming the person.
 *
 * A pin, not a fix: `startChat` runs under `withAuthorizedTx`, which takes the caller's user anchor (advisory, shared) and
 * then the `users` row FOR SHARE before the memory row, and refuses a caller soft-deleted meanwhile (FORBIDDEN) before any
 * write. Erasure takes the same anchor exclusive, then the row FOR UPDATE: the same order. A mutant that drops the user
 * anchor (`authorizedTx.ts` rowAnchors and the subject anchor in `chatAuthorityAnchors`) still waits here (the subscription
 * insert's foreign-key KEY SHARE on the row), but then commits the stamp after the sweep: the outcome check fails.
 * Gate: https://github.com/amalitlab/amalit-server/issues/9559 (Xan, re-gated T1, chat #217360).
 */
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { CHANNEL_MEMBER_ERASED_MARKER } from '../../../lib/channelMemberPerson.js';

const M = resolvers.Mutation as any;
let agentId: string, appId: string, target: { id: string };
let holder: Client;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;

async function expectWaiter(write: Promise<unknown>): Promise<void> {
  const { rows: [me] } = await holder.query('SELECT pg_backend_pid() AS pid');
  const probe = new Client({ connectionString: process.env.DATABASE_URL });
  await probe.connect();
  try {
    for (let i = 0; i < 100; i++) {
      const { rows } = await probe.query('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [me.pid]);
      if (rows.length) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await probe.end();
  }
  write.catch(() => undefined);
  throw new Error('the start did not wait behind the erasure: it does not take the caller users row');
}

async function eraseAndCommit(userId: string): Promise<void> {
  for (const stamp of ['added_by', 'removed_by', 'paused_by']) {
    await holder.query(`UPDATE channel_members SET ${stamp} = $2 WHERE ${stamp} = $1`, [userId, CHANNEL_MEMBER_ERASED_MARKER]);
  }
  await holder.query('DELETE FROM channel_members WHERE user_id = $1', [userId]);
  await holder.query('UPDATE users SET deleted_at = now() WHERE id = $1', [userId]);
  await holder.query('COMMIT');
}

const namingTarget = async () => db.channelMember.count({
  where: { OR: [{ userId: target.id }, { addedBy: target.id }, { removedBy: target.id }, { pausedBy: target.id }] },
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'StartErase9559', urn: 'start-erase-9559.example' } });
  const admin = await db.user.create({ data: { githubId: 95591, githubUsername: 'se9559-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  target = await db.user.create({ data: { githubId: 95592, githubUsername: 'se9559-target', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: target.id, role: 'CONTRIBUTOR' } });
  const adminCtx = { workerCredential: null, db, roles: ['ADMIN'], userId: admin.id } as Context;
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Erase race', visibility: 'ORGANIZATION' }, adminCtx);
  agentId = agent.id;
  const memoryId = agent.systemMemoryId!;
  const { app } = await createDbAppWithKey(db, 'se9559-app', org.id);
  appId = app.id;
  await createDbAppAgent(db, app.id, agent.id);
  for (const [loc, data] of [['config', {}], ['conversations', {}], ['conversations:main', { stageOrder: ['one'] }], ['conversations:main:one', {}]] as const) {
    await db.node.upsert({ where: { loc_memoryId: { loc, memoryId } }, update: { data }, create: { memoryId, loc, name: loc.split(':').pop()!, nodeType: 'system', data } });
  }
  await serveEveryAgent(db);
  holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
});

afterEach(async () => {
  await holder.query('ROLLBACK').catch(() => undefined);
  await holder.end();
});

describe('#9559 startChat stamps no id that an erasure in flight has swept', { timeout: 30_000 }, () => {
  it('control: an unraced start stamps the starter as added_by', async () => {
    await M.startChat({}, { agentRef: agentId, conversationName: 'main', appRef: appId }, ctx(target.id));
    expect(await db.channelMember.count({ where: { userId: target.id, addedBy: target.id } })).toBe(1);
  });

  it('the starter is erased first: the start is refused and no member row or stamp names them', async () => {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
    const pending = M.startChat({}, { agentRef: agentId, conversationName: 'main', appRef: appId }, ctx(target.id));
    const settled = pending.then(() => 'ok', (e: unknown) => e);
    await expectWaiter(pending);
    await eraseAndCommit(target.id);
    const outcome = await settled;
    expect(outcome).toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await namingTarget()).toBe(0);
  });
});
