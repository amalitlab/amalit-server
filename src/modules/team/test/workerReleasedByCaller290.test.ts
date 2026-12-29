/**
 * hadron-internal#290 (QAOS = no): whoever force-releases a Worker name and does not own its working memory may not take it
 * until another person has held it. The record (`workers.released_by_user_id`) is written by `releaseWorker` on the
 * non-holder path only, read from the locked worker row by `startSession`'s claim, cleared by every claim and moved by
 * `mergeUsers`. One path serves MCP and GraphQL (`amalit_start_session` delegates to `startSession`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { addInstallWorker } from '../../platform/test/installWorker.js';
import { serveAgentBootPrompt } from '../../platform/test/servedBootPrompt.js';
import { callerOwnsWorkerMemory } from '../../platform/lib/auth/workingMemoryReach.js';

const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;

let orgId: string;
let appId: string;
let workerId: string;
const who: Record<'owner' | 'admin' | 'holder' | 'member', string> = {} as never;

async function user(tag: string): Promise<string> {
  const n = Math.floor(Math.random() * 1_000_000_000);
  return (await db.user.create({ data: { id: generateId(), githubId: n, githubUsername: `w290-${tag}-${n}`, roles: ['READER'] } })).id;
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'w290-org', urn: `w290-org-${suffix}.com` } })).id;
  for (const tag of ['owner', 'admin', 'holder', 'member'] as const) who[tag] = await user(tag);
  const roles = { owner: 'OWNER', admin: 'ADMIN', holder: 'CONTRIBUTOR', member: 'CONTRIBUTOR' } as const;
  for (const [tag, role] of Object.entries(roles)) {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: who[tag as keyof typeof who], role } });
  }
  const mainAgent = (await M.createAgent({}, { orgRef: orgId, name: 'Main', personaRole: 'engineer' }, ctx(who.owner))).id;
  const otherAgent = (await M.createAgent({}, { orgRef: orgId, name: 'Other', personaRole: 'engineer' }, ctx(who.owner))).id;
  for (const a of [mainAgent, otherAgent]) await serveAgentBootPrompt(db, a, 'You are {{worker.name}}.');
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'W290 App', urn: `w290-org-${suffix}.com:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId: mainAgent } });
  await db.appAgent.create({ data: { appId, agentId: otherAgent } });
  for (const a of [mainAgent, otherAgent]) await addInstallWorker(db, appId, a);
  workerId = (await M.castWorker({}, { appRef: appId, agentRef: otherAgent, name: 'Ada' }, ctx(who.owner))).id;
  await db.worker.update({ where: { id: workerId }, data: { heldByUserId: who.holder, heldAt: new Date() } });
});

const release = (by: string) => M.releaseWorker({}, { workerRef: workerId }, ctx(by));
const start = (by: string) => M.startSession({}, { input: { id: generateId(), tool: 'vitest', workerRef: workerId, appRef: appId } }, ctx(by));
const row = () => db.worker.findUniqueOrThrow({ where: { id: workerId } });
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e?.extensions?.code ?? String(e));

describe('hadron-internal#290 a force-released name is not takeable by its releaser unless they own its memory', () => {
  it('an ADMIN who force-releases the name is refused it; the record names them', async () => {
    await release(who.admin);
    expect((await row()).releasedByUserId).toBe(who.admin);
    expect(await codeOf(start(who.admin))).toBe('WORKER_RELEASED_BY_CALLER');
    const after = await row();
    expect(after.heldByUserId).toBeNull();
    expect(after.releasedByUserId).toBe(who.admin);
  });

  it('another person may take it, and that claim clears the record, so the releaser may take it once the name is free again', async () => {
    await release(who.admin);
    const memberSession = await start(who.member);
    const held = await row();
    expect(held.heldByUserId).toBe(who.member);
    expect(held.releasedByUserId).toBeNull();
    // the member ends their session and lets the name go (their own release writes none), and the ADMIN, with no record
    // against them, takes it
    await M.endSession({}, { id: memberSession.id }, ctx(who.member));
    await release(who.member);
    expect((await row()).releasedByUserId).toBeNull();
    expect(await codeOf(start(who.admin))).toBe('ok');
  });

  it('the bar ends at once for a releaser who becomes the organization\'s OWNER', async () => {
    await release(who.admin);
    expect(await codeOf(start(who.admin))).toBe('WORKER_RELEASED_BY_CALLER');
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: who.admin }, data: { role: 'OWNER' } });
    expect(await codeOf(start(who.admin))).toBe('ok');
    expect((await row()).heldByUserId).toBe(who.admin);
  });

  it('the organization\'s OWNER, who owns its working memory, may release and take it; no record is written', async () => {
    await release(who.owner);
    expect((await row()).releasedByUserId).toBeNull();
    expect(await codeOf(start(who.owner))).toBe('ok');
    expect((await row()).heldByUserId).toBe(who.owner);
  });

  it('a holder\'s own release writes no record, and clears a stale one', async () => {
    await release(who.holder);
    expect((await row()).releasedByUserId).toBeNull();
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: who.holder, heldAt: new Date(), releasedByUserId: who.admin } });
    await release(who.holder);
    expect((await row()).releasedByUserId).toBeNull();
  });

  it('the start reads the name under the worker row\'s lock: a claim that commits while the releaser\'s start waits on the row is seen, so the start refuses as held and never takes the name', async () => {
    await release(who.admin);
    expect((await row()).releasedByUserId).toBe(who.admin);
    let started: Promise<string> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${workerId} FOR UPDATE`;
      // The ADMIN's start has read the name as unheld with the record against them, and waits on the lock this transaction holds.
      started = codeOf(start(who.admin));
      // Wait until the start is BLOCKED on the row lock (a lock wait in another backend), not for a fixed time.
      for (let i = 0; i < 100; i++) {
        const [{ waiting }] = await tx.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`;
        if (waiting > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Another person's claim commits first: it takes the name and clears the record.
      await tx.worker.update({ where: { id: workerId }, data: { heldByUserId: who.member, heldAt: new Date(), releasedByUserId: null } });
    });
    expect(await started).toBe('WORKER_HELD');
    expect((await row()).heldByUserId).toBe(who.member);
  }, 30_000);

  it('a release and the releaser\'s own start racing never leave the releaser holding the name', async () => {
    for (let i = 0; i < 8; i++) {
      await db.worker.update({ where: { id: workerId }, data: { heldByUserId: who.holder, heldAt: new Date(), releasedByUserId: null } });
      const [, started] = await Promise.all([codeOf(release(who.admin)), codeOf(start(who.admin))]);
      expect(['WORKER_HELD', 'WORKER_RELEASED_BY_CALLER', 'FORBIDDEN']).toContain(started);
      expect((await row()).heldByUserId).not.toBe(who.admin);
    }
  });

  it('releasing a name that is already unheld leaves the record as it was, whoever calls', async () => {
    await release(who.admin);
    expect((await row()).releasedByUserId).toBe(who.admin);
    await release(who.owner);
    expect((await row()).releasedByUserId).toBe(who.admin);
    await release(who.admin);
    expect((await row()).releasedByUserId).toBe(who.admin);
  });

  it('who owns a Worker\'s working memory: the owner of a user-owned App, the organization\'s OWNER, no ADMIN, no member', async () => {
    const orgApp = { ownerUserId: null, organizationId: orgId };
    expect(await callerOwnsWorkerMemory(db, { userId: who.owner }, orgApp)).toBe(true);
    expect(await callerOwnsWorkerMemory(db, { userId: who.admin }, orgApp)).toBe(false);
    expect(await callerOwnsWorkerMemory(db, { userId: who.member }, orgApp)).toBe(false);
    expect(await callerOwnsWorkerMemory(db, { userId: undefined }, orgApp)).toBe(false);
    const personApp = { ownerUserId: who.member, organizationId: null };
    expect(await callerOwnsWorkerMemory(db, { userId: who.member }, personApp)).toBe(true);
    expect(await callerOwnsWorkerMemory(db, { userId: who.owner }, personApp)).toBe(false);
    expect(await callerOwnsWorkerMemory(db, { userId: who.owner }, { ownerUserId: null, organizationId: null })).toBe(false);
  });

  it('the column is in no GraphQL type and no MCP tool output', async () => {
    const sdl = readFileSync(new URL('../../../composition/api/graphql/schema/typeDefs.ts', import.meta.url), 'utf8');
    expect(sdl).not.toMatch(/releasedBy(UserId)?\s*[:(]/);
    const { execSync } = await import('node:child_process');
    expect(execSync("grep -rln 'releasedByUserId\\|released_by_user_id' src/modules/platform/mcp src/composition/mcp || true", { encoding: 'utf8' }).trim()).toBe('');
  });
});
