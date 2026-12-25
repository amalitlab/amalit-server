import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { waitForLockWaiters } from '../../../../../shared/test/lockWait.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// #6557: a same-owner apply is refused before `withAuthorizedTx` takes any row lock. Taking the organization and memory FOR SHARE and
// then upgrading the organization to FOR UPDATE closed a lock cycle with a slug rename (organization SHARE, then memory UPDATE).

let admin: { id: string };
let org: { id: string; urn: string };
let memory: { id: string; urn: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const transfer = (input: Record<string, unknown>) =>
  resolvers.Mutation.transferMemoryOwnership(null, input as never, ctx(admin.id));

/** Hold `lock` for the body, as a competing writer would; the body runs while the row is locked. */
async function whileLocked(table: 'organizations' | 'memories', id: string, body: () => Promise<void>): Promise<void> {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const locked = new Promise<void>((resolve) => { held = resolve; });
  const holder = db.$transaction(async (tx) => {
    if (table === 'organizations') await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${id} FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    held();
    await gate;
  }, { timeout: 20_000 });
  await locked;
  try { await body(); } finally { release(); await holder; }
}

/** Settle within `ms`, or report that the call is still waiting (on a lock). */
const settles = (p: Promise<unknown>, ms: number) =>
  Promise.race([
    p.then(() => 'resolved', (e: { extensions?: { code?: string } }) => `rejected:${e.extensions?.code ?? 'other'}`),
    new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), ms)),
  ]);

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { id: generateId(), githubId: 655701, githubUsername: 'same-owner-admin', handle: 'same-owner-admin', roles: ['READER'] } });
  org = await db.organization.create({ data: { id: generateId(), name: 'Same Owner Org', urn: 'same-owner-org' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'same-owner-org:notes', name: 'Notes', class: 'knowledge', visibility: 'ORGANIZATION' } });
});

describe('#6557 same-owner transfer refusal', () => {
  it('is refused with MEMORY_TRANSFER_SAME_OWNER before any row lock, while a rename holds the memory row', async () => {
    await whileLocked('memories', memory.id, async () => {
      expect(await settles(transfer({ memoryRef: memory.id, orgRef: org.id }), 3_000)).toBe('rejected:MEMORY_TRANSFER_SAME_OWNER');
    });
  });

  it('is refused before any row lock, while the organization row is held FOR UPDATE', async () => {
    await whileLocked('organizations', org.id, async () => {
      expect(await settles(transfer({ memoryRef: memory.id, orgRef: org.id }), 3_000)).toBe('rejected:MEMORY_TRANSFER_SAME_OWNER');
    });
  });

  it('a slug rename that takes the organization SHARE then the memory UPDATE ends without 40P01 beside a same-owner apply', async () => {
    // The rename's order (updateMemory): organization FOR SHARE, then memory FOR UPDATE. On main the transfer holds both rows SHARE
    // and then asks to upgrade the organization, so the two wait on each other and Postgres kills one with 40P01.
    let renameError: unknown = null;
    let transferResult = 'none';
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${org.id} FOR SHARE`;
      const move = transfer({ memoryRef: memory.id, orgRef: org.id }).then(
        () => { transferResult = 'resolved'; },
        (e: { extensions?: { code?: string }; message?: string }) => { transferResult = e.extensions?.code ?? e.message ?? 'other'; },
      );
      // On main the transfer is now waiting to upgrade the organization row; with the fix it has already been refused.
      await Promise.race([waitForLockWaiters(db, 1, 1_500).catch(() => undefined), move]);
      try {
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memory.id} FOR UPDATE`;
        await tx.$executeRaw`UPDATE memories SET urn = ${'same-owner-org:renamed'} WHERE id = ${memory.id}`;
      } catch (e) { renameError = e; throw e; }
      await move;
    }, { timeout: 20_000 }).catch((e) => { renameError ??= e; });
    expect(String((renameError as { message?: string } | null)?.message ?? '')).not.toMatch(/40P01|deadlock/i);
    expect(transferResult).toBe('MEMORY_TRANSFER_SAME_OWNER');
  });

  it('refuses a same-owner apply to a user before any row lock (the user-owner arm)', async () => {
    await db.memory.update({ where: { id: memory.id }, data: { organizationId: null, ownerUserId: admin.id, userId: null, class: 'knowledge', visibility: 'PUBLIC', urn: 'same-owner-admin:notes' } });
    await whileLocked('memories', memory.id, async () => {
      expect(await settles(transfer({ memoryRef: memory.id, userRef: admin.id }), 3_000)).toBe('rejected:MEMORY_TRANSFER_SAME_OWNER');
    });
  });

  it('still refuses a caller who may not see the memory as before, without the same-owner code', async () => {
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 655702, githubUsername: 'same-owner-out', handle: 'same-owner-out', roles: ['READER'] } });
    const err = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: memory.id, orgRef: org.id } as never, ctx(outsider.id)).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain('SAME_OWNER');
  });

  it('leaves dryRun as it was: the same-owner blocker, no refusal', async () => {
    const preview = await transfer({ memoryRef: memory.id, orgRef: org.id, dryRun: true }) as { canApply: boolean; blockers: { code: string }[] };
    expect(preview.canApply).toBe(false);
    expect(preview.blockers.map((b) => b.code)).toEqual(['MEMORY_TRANSFER_SAME_OWNER']);
  });
});
