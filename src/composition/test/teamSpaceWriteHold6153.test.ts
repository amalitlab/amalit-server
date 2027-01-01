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
 *   (as a write door does) and stays open; connection B deletes the member row, or uninstalls the App. B first reports
 *   its backend, so the test knows B holds a connection and is at its statement; then, while A is open, Postgres itself
 *   is asked who blocks B (`pg_blocking_pids`), and the answer must name A's backend. A B that is merely slow is never
 *   blocked by A, so slowness cannot pass for the hold. Once A commits, B finishes. A control shows the read gate,
 *   which asks with no `hold`, never blocks B: B finishes while A is open.
 * - The statement pins: through a client that records each raw statement, the filler issues the `FOR SHARE` re-read
 *   when asked with `hold: true` and none when asked without, and the write gate issues it where the read gate does not.
 *   (No module is mocked: what the filler hands `isUserOwnedTeamSpaceMember` is seen in the statement it runs.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { isWaitingBehind } from '../../shared/test/lockWait.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory } from '../../modules/core/mcp/access-control.js';
import { platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';

const tag = `tswh6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
const auth = (userId: string): AuthContext => ({ userId, roles: ['READER'] }) as AuthContext;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * How long A stays open for B to either be blocked by A or finish, whichever comes first. The wait ends at the first of
 * the two, so the bound is only reached when B does neither; it is long so that a slow machine cannot fail a case, and
 * each case states a test timeout above it, so a case that reaches it fails on its assertion and not on the clock.
 */
const OPEN_WAIT_MS = 15_000;
const CASE_TIMEOUT_MS = OPEN_WAIT_MS + 15_000;
const backendPid = async (client: PrismaClient): Promise<number> =>
  (await client.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid;

async function personOwnedApp(name: string): Promise<{ app: string; space: string }> {
  const app = await db.app.create({ data: { id: generateId(), ownerUserId: w.owner!, name: `${tag}-${name}`, urn: `${tag}:${name}` } });
  await db.appMember.create({ data: { appId: app.id, userId: w.owner!, role: 'owner' } });
  await db.appMember.create({ data: { appId: app.id, userId: w.member!, role: 'member' } });
  const space = await db.memory.create({ data: { id: generateId(), class: 'app', appId: app.id, ownerUserId: w.owner!, name: `${name} space`, urn: `${tag}:${name}-space` } });
  return { app: app.id, space: space.id };
}

/**
 * A decides with `decide` on its own transaction and stays open while B runs `change` on another connection; then A
 * commits. B reports its backend before its statement. While A is open the test asks Postgres, on a third connection,
 * which backends block B, until that list names A's backend or B has finished. Answers A's decision, whether B was seen
 * blocked by A, whether B finished while A was open, and what B finished with after A's commit.
 */
async function raced(
  decide: (tx: PrismaClient) => Promise<boolean>,
  change: (other: PrismaClient) => Promise<number>,
): Promise<{ decided: boolean; blockedByA: boolean; finishedWhileOpen: boolean; changed: number }> {
  let settled = false;
  let reportB!: (pid: number) => void;
  const bAtItsStatement = new Promise<number>((r) => { reportB = r; });
  const { decided, blockedByA, finishedWhileOpen, b } = await db.$transaction(async (tx) => {
    const aPid = await backendPid(tx as unknown as PrismaClient);
    const answer = await decide(tx as unknown as PrismaClient);
    const b = db.$transaction(async (other) => {
      reportB(await backendPid(other as unknown as PrismaClient));
      return change(other as unknown as PrismaClient);
    }, { timeout: 60_000 }).finally(() => { settled = true; });
    // B's outcome is read after A's commit; until then a failure of B must not be an unhandled rejection.
    b.catch(() => undefined);
    const bPid = await bAtItsStatement;
    let blockedByA = false;
    for (const end = Date.now() + OPEN_WAIT_MS; !settled && Date.now() < end; await sleep(20)) {
      // #8117: B waits behind A directly or queued behind another waiter (the waits-for closure), not one hop.
      if (await isWaitingBehind(db, aPid, bPid)) { blockedByA = true; break; }
    }
    // Read while A is still open: after A's commit B is free to finish.
    return { decided: answer, blockedByA, finishedWhileOpen: settled, b };
  }, { timeout: 60_000 });
  const changed = await b;
  return { decided, blockedByA, finishedWhileOpen, changed };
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
    expect(r).toMatchObject({ blockedByA: true, finishedWhileOpen: false });
    expect(r.changed).toBe(1);
    // After the removal the member is refused, so the decision above was not a gate that admits anyone.
    expect(await canWriteToMemory(db, auth(w.member!), space)).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('uninstalling the App waits for the transaction that decided the write, then succeeds', async () => {
    const { app, space } = await personOwnedApp('uninstall');
    const r = await raced((tx) => canWriteToMemory(tx, auth(w.member!), space), uninstallApp(app));
    expect(r.decided).toBe(true);
    expect(r).toMatchObject({ blockedByA: true, finishedWhileOpen: false });
    expect(r.changed).toBe(1);
    expect(await canWriteToMemory(db, auth(w.member!), space)).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('control: the read gate, which asks with no hold, does not make the removal wait', async () => {
    const { app, space } = await personOwnedApp('read');
    const r = await raced((tx) => canReadMemory(tx, auth(w.member!), space), removeMember(app));
    expect(r.decided).toBe(true);
    expect(r).toMatchObject({ blockedByA: false, finishedWhileOpen: true });
    expect(r.changed).toBe(1);
  }, CASE_TIMEOUT_MS);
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
