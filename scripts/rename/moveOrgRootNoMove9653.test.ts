/**
 * amalit-server#9653 (cor:urn:030:01): the org-root move script has no move to make and refuses to run. #8274 built it to
 * move `hadronmemory.com` to `us.amalit.ai`; Holger replaced that with a rename with aliases (#9654), and the root stays
 * `hadronmemory.com` until then. Its direction must never come from the parser's read rule: `FORMER_ORG_ROOTS` now reads
 * `us.amalit.ai` as `hadronmemory.com`, and a move built from that map would quietly run the other way (Victor, the spec
 * read on #9653; the change manager made it a condition). The plan, the apply and the CLI refuse before they read the
 * database. (The tests of the move itself, `moveOrgRoot8229.test.ts`, went with the move; #9654 has them in history.)
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { MOVES, NoMoveError, applyMove, planMove, refuseWithoutMove } from './moveOrgRoot.js';

/** A database that must not be read: the refusal comes first. */
const untouchedDb = new Proxy({}, { get: () => { throw new Error('the database was read'); } }) as never;

describe('#9653 move-org-root has no move to make', () => {
  it('MOVES is empty, and the helper refuses with NoMoveError', () => {
    expect(MOVES).toEqual([]);
    expect(() => refuseWithoutMove()).toThrow(NoMoveError);
    expect(() => refuseWithoutMove()).toThrow(/no move to make.*#9653/);
  });

  it('the plan and the apply refuse before they read the database', async () => {
    await expect(planMove(untouchedDb)).rejects.toBeInstanceOf(NoMoveError);
    await expect(applyMove(untouchedDb, { counts: {}, digest: 'x' }, { mode: 'apply' })).rejects.toBeInstanceOf(NoMoveError);
    await expect(applyMove(untouchedDb, { counts: {}, digest: 'x' }, { mode: 'resume' })).rejects.toBeInstanceOf(NoMoveError);
  });

  // Victor's second build point: a map swap must not turn the move around unnoticed. The moves are the script's own list.
  it('never takes its direction from the read rule', () => {
    const source = readFileSync(join(__dirname, 'moveOrgRoot.ts'), 'utf8');
    // The initializer: from the `=` after the type annotation (which holds a `;` of its own) to the statement's `;` at the line's end (#9926).
    const initializer = /export const MOVES\b[^=]*=([\s\S]*?);[ \t]*$/m.exec(source)?.[1];
    expect(initializer).toMatch(/\S/);
    expect(initializer).not.toMatch(/FORMER_ORG_ROOTS|rootReadAs|inCurrentForm/);
  });

  it.each([[[]], [['--apply', '--expect', 'plan.json']], [['--resume', '--expect', 'plan.json']]])(
    'the CLI exits 5 with the reason for %j, and writes nothing to stdout',
    async (args) => {
      const tsx = join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx');
      const run = promisify(execFile)(tsx, [join(__dirname, 'move-org-root.ts'), ...args], { env: process.env });
      const err = await run.then(() => null, (e: { code?: number; stdout?: string; stderr?: string }) => e);
      expect(err?.code).toBe(5);
      expect(err?.stdout).toBe('');
      expect(err?.stderr).toMatch(/no move to make/);
    },
    60_000,
  );
});
