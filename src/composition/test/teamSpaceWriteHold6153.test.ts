/**
 * #6153 (SECURITY's P3 on #6358): pins for the `hold` the write gate asks of `personOwnedAppIdMembers.isMember`.
 *
 * `canWriteToMemory` (`core/mcp/access-control.ts`, the person-owned branch) asks the register whether the caller is a
 * member of the person-owned App whose team space it writes, with `hold: true`. `platform`'s filler
 * (`platform/lib/auth/memoryAccessRules.ts`) passes `{ hold }` to `isUserOwnedTeamSpaceMember`
 * (`platform/lib/auth/appParticipation.ts`), which re-reads the App and member rows `FOR SHARE OF a, m` and, on a
 * transaction client, keeps them locked until that transaction ends (Riana P2, #1786). What it guards: a member removed
 * from a person-owned App (or the App uninstalled) while a write into its team space is being decided. With the hold,
 * the removal either committed before the decision (the write is refused) or waits for the write's commit.
 *
 * - The two-connection pins: connection A decides the write through `canWriteToMemory` on its own transaction client
 *   (as a write door does) and stays open; connection B deletes the member row, or uninstalls the App, and must still be
 *   pending after a short wait; once A commits, B finishes. A control shows the read gate, which asks with no `hold`,
 *   does not hold B.
 * - The statement pins: through a client that records each raw statement, the filler issues the `FOR SHARE` re-read
 *   when asked with `hold: true` and none when asked without, and the write gate issues it where the read gate does not.
 *   (No module is mocked: what the filler hands `isUserOwnedTeamSpaceMember` is seen in the statement it runs.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory } from '../../modules/core/mcp/access-control.js';
import { platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';

const tag = `tswh6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
const auth = (userId: string): AuthContext => ({ userId, roles: ['READER'] }) as AuthContext;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * How long B is given to finish while A is open. A hold keeps B pending for as long as A stays open, so the held cases
 * wait a short time (a pending B there is the hold, however slow the machine); the control, which expects B to finish
 * while A is open, waits up to a long bound and stops as soon as B is done, so a slow machine cannot fail it.
 */
const HELD_WAIT_MS = 400;
const FREE_WAIT_MS = 15_000;

async function personOwnedApp(name: string): Promise<{ app: string; space: string }> {
  const app = await db.app.create({ data: { id: generateId(), ownerUserId: w.owner!, name: `${tag}-${name}`, urn: `${tag}:${name}` } });
  await db.appMember.create({ data: { appId: app.id, userId: w.owner!, role: 'owner' } });
  await db.appMember.create({ data: { appId: app.id, userId: w.member!, role: 'member' } });
  const space = await db.memory.create({ data: { id: generateId(), class: 'app', appId: app.id, ownerUserId: w.owner!, name: `${name} space`, urn: `${tag}:${name}-space` } });
  return { app: app.id, space: space.id };
}

/**
 * A decides with `decide` on its own transaction and stays open while B runs `change` on another connection; then A
 * commits. Answers A's decision, whether B was still pending after `waitMs` (or B's end, if sooner), and what B finished
 * with after A's commit.
 */
async function raced(
  decide: (tx: PrismaClient) => Promise<boolean>,
  change: (other: PrismaClient) => Promise<number>,
  waitMs = HELD_WAIT_MS,
): Promise<{ decided: boolean; pendingWhileOpen: boolean; changed: number }> {
  let settled = false;
  const { decided, pendingWhileOpen, b } = await db.$transaction(async (tx) => {
    const answer = await decide(tx as unknown as PrismaClient);
    const b = db.$transaction(async (other) => change(other as unknown as PrismaClient), { timeout: 60_000 })
      .finally(() => { settled = true; });
    await Promise.race([b.then(() => undefined, () => undefined), sleep(waitMs)]);
    // Read while A is still open: after A's commit B is free to finish.
    return { decided: answer, pendingWhileOpen: !settled, b };
  }, { timeout: 60_000 });
  const changed = await b;
  return { decided, pendingWhileOpen, changed };
}

const removeMember = (appId: string) => (other: PrismaClient) =>
  other.$executeRaw`DELETE FROM app_members WHERE app_id = ${appId} AND user_id = ${w.member}`;
const uninstallApp = (appId: string) => (other: PrismaClient) =>
  other.$executeRaw`UPDATE apps SET uninstalled_at = now() WHERE id = ${appId}`;

/** A client that records the text of every raw query it is asked, and otherwise is `db`. */
function recordingClient(): { client: PrismaClient; statements: string[] } {
  const statements: string[] = [];
  const client = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === '$queryRaw') {
        return (strings: TemplateStringsArray, ...values: unknown[]) => {
          statements.push(strings.join('?'));
          return (target.$queryRaw as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(strings, ...values);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as PrismaClient;
  return { client, statements };
}
const forShare = (statements: string[]) => statements.filter((s) => /FOR SHARE/i.test(s) && /app_members/i.test(s));

beforeAll(async () => {
  for (const name of ['owner', 'member']) w[name] = (await db.user.create({ data: { handle: `${tag}-${name}` } })).id;
});

afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: `${tag}:` } } });
  await db.appMember.deleteMany({ where: { app: { urn: { startsWith: `${tag}:` } } } });
  await db.app.deleteMany({ where: { urn: { startsWith: `${tag}:` } } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

describe('the write gate holds the membership it decided on until the writer commits', () => {
  it('removing the member waits for the transaction that decided the write, then succeeds', async () => {
    const { app, space } = await personOwnedApp('remove');
    const r = await raced((tx) => canWriteToMemory(tx, auth(w.member!), space), removeMember(app));
    expect(r.decided).toBe(true);
    expect(r.pendingWhileOpen).toBe(true);
    expect(r.changed).toBe(1);
    // After the removal the member is refused, so the decision above was not a gate that admits anyone.
    expect(await canWriteToMemory(db, auth(w.member!), space)).toBe(false);
  });

  it('uninstalling the App waits for the transaction that decided the write, then succeeds', async () => {
    const { app, space } = await personOwnedApp('uninstall');
    const r = await raced((tx) => canWriteToMemory(tx, auth(w.member!), space), uninstallApp(app));
    expect(r.decided).toBe(true);
    expect(r.pendingWhileOpen).toBe(true);
    expect(r.changed).toBe(1);
    expect(await canWriteToMemory(db, auth(w.member!), space)).toBe(false);
  });

  it('control: the read gate, which asks with no hold, does not make the removal wait', async () => {
    const { app, space } = await personOwnedApp('read');
    const r = await raced((tx) => canReadMemory(tx, auth(w.member!), space), removeMember(app), FREE_WAIT_MS);
    expect(r.decided).toBe(true);
    expect(r.pendingWhileOpen).toBe(false);
    expect(r.changed).toBe(1);
  });
});

describe('the hold reaches the body', () => {
  it("platform's isMember runs the FOR SHARE re-read when asked with hold, and none without", async () => {
    const { space } = await personOwnedApp('filler');
    const row = await db.memory.findUniqueOrThrow({
      where: { id: space },
      select: { id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true },
    });
    const held = recordingClient();
    expect(await platformMemoryAccessRules.personOwnedAppIdMembers.isMember({ db: held.client, caller: auth(w.member!), row, hold: true })).toBe(true);
    expect(forShare(held.statements)).toHaveLength(1);
    const plain = recordingClient();
    expect(await platformMemoryAccessRules.personOwnedAppIdMembers.isMember({ db: plain.client, caller: auth(w.member!), row })).toBe(true);
    expect(forShare(plain.statements)).toHaveLength(0);
  });

  it('the write gate asks with the hold and the read gate without', async () => {
    const { space } = await personOwnedApp('gates');
    const write = recordingClient();
    expect(await canWriteToMemory(write.client, auth(w.member!), space)).toBe(true);
    expect(forShare(write.statements)).toHaveLength(1);
    const read = recordingClient();
    expect(await canReadMemory(read.client, auth(w.member!), space)).toBe(true);
    expect(forShare(read.statements)).toHaveLength(0);
  });
});
