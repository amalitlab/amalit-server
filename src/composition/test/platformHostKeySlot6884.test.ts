/**
 * hadron-server#6884, part B (#6153, slice 20): `platform`'s session write gate and `updateApp` ask about host keys
 * through `platform`'s slot `hostKeys` (`platform/needs.ts`, "`hostKeys`"), and `platform` no longer imports
 * `team`'s `hostKey.ts`.
 *
 * What must not change is what these tests hold (cor:agt:070:04, cor:agt:070:07):
 *
 * - **a key that holds or ever held `host:operate` writes no session**, and the question is `team`'s own function;
 * - **nobody answering is never "not a host key"**: with the slot empty the gate throws, it does not admit;
 * - **a refused call of a host key is one use row**, written apart from the caller's transaction (it survives the
 *   caller's rollback), and a record that fails never changes the answer;
 * - **one call is one row**, also when a recorded call runs inside another: the mark that stops the second recording
 *   is the one in `team`'s file, because the slot hands over `team`'s function itself.
 *
 * The doors themselves are held where they were: `team/lib/hostOperations/sessionWriteGate1934.test.ts` (both
 * surfaces of the session write gate, #1934 and #1969) and the `updateApp` pins of #5817 run through the slot.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { providePlatformNeeds } from '../hooks.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import * as calls from '../../modules/platform/lib/hostKeyNeeds.js';
import { appPrincipalMayWriteSession, appPrincipalSessionWriteAllowed } from '../../modules/platform/lib/sessionOwnership.js';
import * as hostKey from '../../modules/team/lib/hostOperations/hostKey.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';

describe("platform's slot hostKeys (hadron-server#6884)", () => {
  it("the composition fills it under team's name with team's own three functions, frozen", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(platformNeeds.unfilled()).toContain('platform.hostKeys');
      providePlatformNeeds();
      expect(platformNeeds.unfilled()).toEqual([]);
      expect(platformNeeds.providers().hostKeys).toEqual(['team']);
      const record = await platformNeeds.use('hostKeys')();
      expect(Object.keys(record).sort()).toEqual(['keyEverHeldHostOperate', 'recordHostKeyUseApart', 'recordedKeyCall']);
      expect(record.keyEverHeldHostOperate === hostKey.keyEverHeldHostOperate, "keyEverHeldHostOperate is team's function").toBe(true);
      expect(record.recordHostKeyUseApart === hostKey.recordHostKeyUseApart, "recordHostKeyUseApart is team's function").toBe(true);
      expect(record.recordedKeyCall === hostKey.recordedKeyCall, "recordedKeyCall is team's function").toBe(true);
      expect(Object.isFrozen(record)).toBe(true);
    } finally {
      restore();
    }
  });

  it('an empty slot refuses and stops the server from starting', () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(() => platformNeeds.use('hostKeys')).toThrow(NeedsUnfilledError);
      expect(unfilledRequiredNeeds()).toContain('platform.hostKeys');
      expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
    } finally {
      restore();
    }
  });

  it('every call hands its arguments on as the same objects, once, and returns what the slot answered', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      const root = { db: 'the root client' };
      const key = { appKeyId: 'key', appId: 'app' };
      const detail = { refusedCode: 'FORBIDDEN' };
      const fn = async () => 'the answer';
      const countOf = () => 1;
      const TABLE: Record<keyof typeof calls, unknown[]> = {
        keyEverHeldHostOperate: [root, 'key'],
        recordHostKeyUseApart: [root, key, 'session', detail],
        recordedKeyCall: [root, key, 'app_write', fn, countOf],
      };
      const seen: Array<{ member: string; args: unknown[] }> = [];
      const answers = new Map<string, { answerOf: string }>();
      const record = new Proxy({}, {
        get: (_t, member: string) => (member === 'then' ? undefined : (...args: unknown[]) => {
          seen.push({ member, args });
          const answer = { answerOf: member };
          answers.set(member, answer);
          return answer;
        }),
      });
      platformNeeds.provide('hostKeys', 'team', (async () => record) as never);
      expect(Object.keys(calls).sort()).toEqual(Object.keys(TABLE).sort());
      for (const [name, args] of Object.entries(TABLE)) {
        seen.length = 0;
        const out = await (calls as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args);
        expect(seen, name).toHaveLength(1);
        expect(seen[0]!.member, name).toBe(name);
        expect(seen[0]!.args, name).toHaveLength(args.length);
        seen[0]!.args.forEach((a, i) => expect(a === args[i], `${name}, argument ${i + 1} is the same object`).toBe(true));
        expect(out === answers.get(name), `${name} returns the slot's answer`).toBe(true);
      }
    } finally {
      restore();
    }
  });
});

describe('the session write gate and the use record, through the slot (cor:agt:070:04, cor:agt:070:07)', () => {
  let app: { id: string };
  let hostKeyRow: { id: string };
  let formerHostKey: { id: string };
  let plainKey: { id: string };
  /** A user-less, unlaunched session of the App: the one kind an App key may write (rule 3), unless it is a host key. */
  const session = () => ({ appId: app.id, userId: null, launchOperationId: null });
  const principal = (k: { id: string }) => ({ appId: app.id, appKeyId: k.id });
  const uses = () => db.hostKeyUse.findMany({ orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] });
  const shape = (u: { appKeyId: string; appId: string; hostId: string; action: string; count: number | null; refusedCode: string | null }) =>
    [u.appKeyId, u.appId, u.hostId, u.action, u.count, u.refusedCode];

  async function mkKey(label: string) {
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    return db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
  }

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    const org = await db.organization.create({ data: { name: 'HostKeys6884', urn: `hostkeys6884-${n}.example` }, select: { id: true, urn: true } });
    const granter = await db.user.create({ data: { githubId: 68_840_000 + n, githubUsername: `hk6884-${n}`, roles: ['READER'] }, select: { id: true } });
    app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
    hostKeyRow = await mkKey('host');
    formerHostKey = await mkKey('former host');
    plainKey = await mkKey('plain');
    await db.appKeyScope.create({ data: { id: generateId(), appKeyId: hostKeyRow.id, scope: 'host:operate', hostId: 'orca1', grantedByUserId: granter.id } });
    await db.appKeyScope.create({
      data: { id: generateId(), appKeyId: formerHostKey.id, scope: 'host:operate', hostId: 'orca2', grantedByUserId: granter.id, revokedAt: new Date(), revokedByUserId: granter.id },
    });
  });

  it('a host key, live or revoked, writes no session, and each refusal is one use row under its own host; a plain key is admitted and records nothing', async () => {
    expect(await appPrincipalSessionWriteAllowed(db, principal(hostKeyRow), session())).toBe(false);
    expect(await appPrincipalSessionWriteAllowed(db, principal(formerHostKey), session())).toBe(false);
    expect(await appPrincipalSessionWriteAllowed(db, principal(plainKey), session())).toBe(true);
    expect((await uses()).map(shape)).toEqual([
      [hostKeyRow.id, app.id, 'orca1', 'session', null, 'FORBIDDEN'],
      [formerHostKey.id, app.id, 'orca2', 'session', null, 'FORBIDDEN'],
    ]);
  });

  it("the use row is written apart from the caller's transaction: the caller's rollback keeps it", async () => {
    const before = await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { name: true } });
    await expect(db.$transaction(async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { name: 'renamed in a call that rolls back' } });
      // The gate is handed the ROOT client, as its callers hand it.
      expect(await appPrincipalSessionWriteAllowed(db, principal(hostKeyRow), session())).toBe(false);
      throw new Error('the refused call rolls back');
    })).rejects.toThrow('the refused call rolls back');
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { name: true } })).name).toBe(before.name);
    expect((await uses()).map(shape)).toEqual([[hostKeyRow.id, app.id, 'orca1', 'session', null, 'FORBIDDEN']]);
  });

  it('a record that fails never changes the answer: the refusal stands and nothing is written', async () => {
    const create = vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('record down'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await appPrincipalSessionWriteAllowed(db, principal(hostKeyRow), session())).toBe(false);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      quiet.mockRestore();
    }
    expect(await uses()).toEqual([]);
  });

  it('with the slot empty the gate throws for a key: it never answers "not a host key"', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      // The plain key too: without an answer nobody knows that it is plain.
      await expect(appPrincipalMayWriteSession(db, principal(hostKeyRow), session())).rejects.toBeInstanceOf(NeedsUnfilledError);
      await expect(appPrincipalMayWriteSession(db, principal(plainKey), session())).rejects.toBeInstanceOf(NeedsUnfilledError);
      await expect(appPrincipalSessionWriteAllowed(db, principal(hostKeyRow), session())).rejects.toBeInstanceOf(NeedsUnfilledError);
      // Rules 1 and 3 refuse before rule 2 asks, as before: no answer is needed to refuse.
      expect(await appPrincipalMayWriteSession(db, principal(hostKeyRow), { ...session(), launchOperationId: 'op' })).toBe(false);
      expect(await appPrincipalMayWriteSession(db, principal(hostKeyRow), { ...session(), userId: 'a-person' })).toBe(false);
      // A call to be recorded does not run at all.
      let ran = false;
      await expect(calls.recordedKeyCall(db, principal(hostKeyRow), 'app_write', async () => { ran = true; }, null)).rejects.toBeInstanceOf(NeedsUnfilledError);
      expect(ran).toBe(false);
    } finally {
      restore();
    }
    expect(await uses()).toEqual([]);
  });

  it("a recorded call is ONE use row, also inside another recorded call, and the caller gets the call's own error back", async () => {
    const refusal = new GraphQLError('Forbidden.', { extensions: { code: 'FORBIDDEN' } });
    const refused = async (): Promise<never> => { throw refusal; };
    // The use record is append-only (no row is ever deleted), so each step reads the rows it added.
    const added = async (from: number) => (await uses()).slice(from).map(shape);
    await expect(calls.recordedKeyCall(db, principal(hostKeyRow), 'app_write', refused, null)).rejects.toBe(refusal);
    expect(await added(0)).toEqual([[hostKeyRow.id, app.id, 'orca1', 'app_write', null, 'FORBIDDEN']]);

    // Nested: the inner recording sees team's own mark and writes nothing, so the call is still one row.
    await expect(
      calls.recordedKeyCall(db, principal(hostKeyRow), 'app_write', () => calls.recordedKeyCall(db, principal(hostKeyRow), 'app_write', refused, null), null),
    ).rejects.toBe(refusal);
    expect(await added(1)).toEqual([[hostKeyRow.id, app.id, 'orca1', 'app_write', null, 'FORBIDDEN']]);

    // The same mark as the one core's slot `recordedCall` uses: a door recorded by team's function directly, calling
    // one recorded through platform's slot, is one row too, under the outer door's action.
    await expect(
      hostKey.recordedKeyCall(db, principal(hostKeyRow), 'read', () => calls.recordedKeyCall(db, principal(hostKeyRow), 'app_write', refused, null), null),
    ).rejects.toBe(refusal);
    expect(await added(2)).toEqual([[hostKeyRow.id, app.id, 'orca1', 'read', null, 'FORBIDDEN']]);

    // A plain key's refused call records nothing: it is not a host key.
    await expect(calls.recordedKeyCall(db, principal(plainKey), 'app_write', refused, null)).rejects.toBe(refusal);
    expect(await added(3)).toEqual([]);
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== 'generated' && entry !== 'node_modules') out.push(...sourceFiles(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

describe('where host keys are asked about, and with what', () => {
  const src = join(import.meta.dirname, '..', '..');
  const OWNERSHIP = 'modules/platform/lib/sessionOwnership.ts';
  const APP = 'modules/platform/api/graphql/schema/resolvers.mutation.app.ts';
  const CALLS = 'modules/platform/lib/hostKeyNeeds.ts';
  /** hadron-server#6890: `proj`'s task doors record a host key's read and task write through this slot too. */
  const TASK_DOORS = 'modules/proj/api/graphql/schema/resolvers.agentTask.ts';
  const text = (name: string) => readFileSync(join(src, ...name.split('/')), 'utf8');
  const count = (source: string, call: string) => source.split(call).length - 1;

  it("the slot is read in platform's calls file and nowhere else; six files import the calls", () => {
    const readers: string[] = [];
    const importers: string[] = [];
    for (const file of sourceFiles(src)) {
      const body = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      if (/use\(['"]hostKeys['"]\)/.test(body)) readers.push(name);
      if (/from ['"][^'"]*\/hostKeyNeeds\.js['"]|import\(['"][^'"]*\/hostKeyNeeds\.js['"]\)/.test(body)) importers.push(name);
    }
    expect(readers).toEqual([CALLS]);
    // hadron-server#6888 (slice 24): `proj`'s alarm doors record the App's own key's `teamHealth` read through the calls.
    // hadron-server#6891 (slice 27): so do the roster family's refused key read and the defect-link door's
    // refused key write (`linkDefectToPullRequest` in `resolvers.prProtocol.ts`).
    expect(importers.sort()).toEqual([
      APP, OWNERSHIP, 'modules/proj/api/graphql/schema/resolvers.agentTaskAlarms.ts', 'modules/proj/api/graphql/schema/resolvers.agentTaskMatching.ts',
      'modules/proj/api/graphql/schema/resolvers.prProtocol.ts', TASK_DOORS,
    ].sort());
  });

  it('rule 2 of the session write gate stays where it is, and the three calls keep their arguments', () => {
    const ownership = text(OWNERSHIP);
    // The rule, in its place between rule 3's refusal and the admission, awaited.
    expect(count(ownership, [
      '  if (session.userId) return false;',
      '  if (principal.appKeyId && (await keyEverHeldHostOperate(db, principal.appKeyId))) return false;',
      '  return true;',
    ].join('\n'))).toBe(1);
    expect((ownership.match(/\bkeyEverHeldHostOperate\(/g) ?? []).length).toBe(1);
    expect(ownership).not.toMatch(/(?<!await )keyEverHeldHostOperate\(db/);
    // The record of a refusal, on the root client, with the fixed code.
    expect(count(ownership, [
      "    await recordHostKeyUseApart(db, { appKeyId: principal.appKeyId, appId: principal.appId }, 'session', {",
      "      refusedCode: 'FORBIDDEN',",
      '    });',
    ].join('\n'))).toBe(1);
    expect((ownership.match(/\brecordHostKeyUseApart\(/g) ?? []).length).toBe(1);
    // `updateApp`: an App key's whole call, recorded from the outer client.
    const appFile = text(APP);
    expect(count(appFile, "await recordedKeyCall(ctx.db as PrismaClient, key, 'app_write', () => requireUpdateAppTarget(ctx, ref), null)")).toBe(1);
    expect((appFile.match(/\brecordedKeyCall\(/g) ?? []).length).toBe(1);
  });
});
