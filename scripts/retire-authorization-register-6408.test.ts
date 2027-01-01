/**
 * #6408 (grants slice 4, cleared T3): the authorization register node is retired, so no tracked file may keep citing it. Two searches, the
 * ones the issue's acceptance names, over every tracked file outside the applied migrations (`prisma/migrations`, which are never edited):
 *  1. the phrase for what a production step needs: a grant, not a "register" one (the needles are built from pieces so this file does not
 *     contain them);
 *  2. the retired node itself: its URN and its name in words (both built from pieces below).
 * The attendee register of Spec 049 (channels, `register_entries`) is a different register and is not searched.
 * ALLOWED holds the one line that names the node as history (a rename script's record of what it renamed); nothing else may.
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const phrase = (...parts: string[]) => parts.join('');
const SEARCHES = {
  'the retired phrase for a production grant': phrase('register', ' ', 'grant'),
  'the retired node (its URN)': phrase('hadron-dev-team-shared:coordination:', 'authorizations'),
  'the retired node by name': phrase('authorizations', '[ -]', 'register'),
} as const;

/** File -> why a hit stays. History only: a record of a past rename, never an instruction. */
const ALLOWED: Readonly<Record<string, string>> = {
  'scripts/rename/rename-to-amalit.mjs': 'a comment recording which node the rename script once renamed',
};

function hits(pattern: string): string[] {
  try {
    const out = execFileSync('git', ['grep', '-i', '-l', '-E', pattern, '--', '.', ':!prisma/migrations'], { encoding: 'utf8' });
    return out.split('\n').filter(Boolean).sort();
  } catch (error) {
    // git grep exits 1 for "no match", which is the answer this test wants; anything else is a real failure.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

describe('#6408 no tracked file cites the retired authorization register', () => {
  for (const [what, pattern] of Object.entries(SEARCHES)) {
    it(`${what}: no hit outside prisma/migrations${Object.keys(ALLOWED).length ? ' (but the allowed history line)' : ''}`, () => {
      const stale = hits(pattern).filter((f) => !(f in ALLOWED));
      expect(stale, `files that still say it:\n${stale.join('\n')}`).toEqual([]);
    });
  }

  it('every allowed history line is still there, so the list cannot go stale', () => {
    const all = new Set(Object.values(SEARCHES).flatMap(hits));
    for (const file of Object.keys(ALLOWED)) expect(all.has(file), `${file} no longer needs its allowance`).toBe(true);
  });
});
