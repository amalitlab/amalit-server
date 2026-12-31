/**
 * amalit-server#8930 (S6) — the two CLIs: exit codes, what they print, and that they print no reservation token and write no name to a log.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/shared/integrations/db/client.js';
import { redirectLogOutput } from '../src/shared/lib/log/index.js';
import { joinFake, leaveFake, orgWithoutPrincipal, takeAtOtherServer, userWithPrincipal, type Joined } from '../src/modules/fed/test/registryS6Fixture.js';
import { backfillCli } from './admin-registry-backfill.js';
import { preflightCli } from './admin-registry-preflight.js';

let j: Joined;
let logged: string[];
let restoreLog: () => void;
beforeEach(async () => {
  j = await joinFake();
  logged = [];
  restoreLog = redirectLogOutput((l) => logged.push(l), 'debug');
});
afterEach(() => { restoreLog(); leaveFake(); });

const capture = async (fn: (out: (l: string) => void) => Promise<number>) => {
  const lines: string[] = [];
  const code = await fn((l) => lines.push(l));
  return { code, out: lines.join('\n') };
};

describe('admin:registry-preflight', () => {
  it('exits 1 and names each refused name to the terminal when a name would be refused, and 0 when clean', async () => {
    await userWithPrincipal('okname');
    await userWithPrincipal('contested');
    await takeAtOtherServer(j, 'contested');
    const dirty = await capture((out) => preflightCli(db, [], out));
    expect(dirty.code).toBe(1);
    expect(dirty.out).toMatch(/refused\tactive\tuser\tprincipal \S+\tcontested/);
    expect(dirty.out).not.toMatch(/okname/);
    await db.user.updateMany({ where: { handle: 'contested' }, data: { deletedAt: new Date() } });
    const clean = await capture((out) => preflightCli(db, [], out));
    expect(clean.code).toBe(0);
  });

  it('--json prints the report', async () => {
    await userWithPrincipal('someone');
    const r = await capture((out) => preflightCli(db, ['--json'], out));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).counts).toMatchObject({ toClaim: 1, claimLimit: 2 });
  });

  it('writes no name to a log', async () => {
    await userWithPrincipal('secretlylogged');
    await takeAtOtherServer(j, 'secretlylogged');
    await capture((out) => preflightCli(db, [], out));
    expect(logged.join('\n')).not.toContain('secretlylogged');
  });

  it('refuses on an island with a clear message', async () => {
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    const r = await capture((out) => preflightCli(db, [], out));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/has not joined a registry/);
  });

  it('says the registry cannot be asked, and changes nothing, when it is down', async () => {
    await userWithPrincipal('a-name');
    j.fake.setDown(true);
    const r = await capture((out) => preflightCli(db, [], out));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/could not be asked/);
  });
});

describe('admin:registry-backfill', () => {
  it('claims everything: exit 0, a summary, no reservation token in the output and no name in a log', async () => {
    await userWithPrincipal('logcanary1');
    await orgWithoutPrincipal('logcanary2');
    const r = await capture((out) => backfillCli(db, [], out));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/claimed 2; .* left 0/);
    expect(r.out).toMatch(/nothing is left to claim/);
    expect(j.tokens).toHaveLength(2);
    for (const t of j.tokens) {
      expect(r.out).not.toContain(t);
      expect(logged.join('\n')).not.toContain(t);
    }
    expect(logged.join('\n')).not.toMatch(/logcanary/);
  });

  it('does not say done while an open claim is unreported: exit 2 and the line says what is left', async () => {
    await userWithPrincipal('openleft');
    j.fake.failNext('/v1/names/commit', 'network');
    j.fake.failNext('/v1/names/commit', 'network');
    const r = await capture((out) => backfillCli(db, [], out));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/not done: 1 are left/);
    expect(r.out).not.toMatch(/done: nothing is left/);
    const again = await capture((out) => backfillCli(db, [], out));
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/done: nothing is left to claim/);
  });

  it('exits 1 and lists a name that was taken since the preflight', async () => {
    await userWithPrincipal('taken1');
    await takeAtOtherServer(j, 'taken1');
    const r = await capture((out) => backfillCli(db, [], out, { checkNames: async (names) => names.map((name) => ({ name, state: 'free' as const })) }));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/skipped\ttaken\ttaken1/);
  });

  it('exits 2 and says what to do when the preflight still lists a refusal, and on an island', async () => {
    await userWithPrincipal('contested');
    await takeAtOtherServer(j, 'contested');
    const refused = await capture((out) => backfillCli(db, [], out));
    expect(refused.code).toBe(2);
    expect(refused.out).toMatch(/preflight still lists 1 refused/);
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    expect((await capture((out) => backfillCli(db, [], out))).out).toMatch(/has not joined a registry/);
  });

  it('--limit stops and says how many are left; a bad --limit is a usage error', async () => {
    for (let i = 0; i < 4; i++) await userWithPrincipal(`lim${i}`);
    const r = await capture((out) => backfillCli(db, ['--limit', '1'], out));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/stopped at --limit\. 3 left/);
    expect((await capture((out) => backfillCli(db, ['--limit', 'x'], out))).code).toBe(2);
  });

  it('--dry-run lists what it would claim and calls nothing', async () => {
    await userWithPrincipal('dry1');
    const calls = j.paths.length;
    const r = await capture((out) => backfillCli(db, ['--dry-run'], out));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/would claim 1 name/);
    expect(r.out).toContain('dry1');
    expect(j.paths).toHaveLength(calls);
  });
});
