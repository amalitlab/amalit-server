/**
 * hadron-server#6057: the platform posts no worker-availability notices in the team chat. Every removed post (the
 * dark-worker line, the host repair notices, the host sweep summary and the stall probe) went through
 * `postSystemNotice`, and the repair notices went out after the host's report had been answered. A runtime test that
 * reads the chat right after the call cannot see a post that is still pending (blind review of #6524). This guard
 * reads the source instead, so it does not depend on timing: `postSystemNotice` may be named only by the notices
 * that #6057 keeps.
 *
 * #6548: the guard matches the bare NAME, not a call (`postSystemNotice(`), in every non-test source file under `src/`
 * except the definition file. A call through a renaming destructure (`const { postSystemNotice: post } = ...;
 * post(...)`) names it once, so the file is caught; a name in a comment or a string is caught too, which fails closed.
 * Each allowlisted file pins how many times it names the function, so it cannot add a call unseen.
 *
 * Each allowlist entry must still match, so the list cannot go stale.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');

/** Where `postSystemNotice` is defined: the only file that may name it without an allowlist entry. */
const DEFINITION = 'src/modules/platform/api/graphql/schema/resolvers.teamChat.ts';

/** Source files a running server can load. Test files are left out: they post nothing in production. */
const SOURCE = /\.(?:[cm]?ts|[cm]?js)$/;
const TEST = /\.test\.(?:[cm]?ts|[cm]?js)$/;

function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) return walk(rel);
    return SOURCE.test(rel) && !TEST.test(rel) ? [rel] : [];
  });
}

/** How many times a source text names `postSystemNotice`: a call, an import, an alias, a comment or a string. */
function namesOf(source: string): number {
  return source.match(/(?<!function )\bpostSystemNotice\s*\(/g)?.length ?? 0;
}

/**
 * The notices #6057 keeps, each with its reason and the number of times the file names the function (#6548): the
 * dynamic import's destructure, the call, and for the login warning one mention in its header comment.
 */
const ALLOWED: Record<string, { names: number; why: string }> = {
  'src/modules/team/api/graphql/schema/resolvers.wake.ts': { names: 2, why: 'the wake-budget notice (kept by the #6057 re-gate)' },
  'src/modules/team/api/graphql/schema/resolvers.agentTickerSubscription.ts': { names: 2, why: 'the ticker-subscription notice (kept by the #6057 re-gate)' },
  'src/modules/team/lib/accountLogin/accountLogin.ts': { names: 3, why: 'the login expiry warning (#6309, cor:agt:140:06 Proposed: the only notice that mentions anyone, through the door\'s resolved-id argument)' },
};

describe('#6057: only the kept notices name postSystemNotice', () => {
  const named = new Map(walk('src')
    .filter((file) => file !== DEFINITION)
    .map((file) => [file, namesOf(readFileSync(join(ROOT, file), 'utf8'))] as const)
    .filter(([, n]) => n > 0));

  it('no other file under src/ names it', () => {
    expect([...named.keys()].sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it('each kept notice names it exactly as often as its entry says (#6548: no extra call slips in)', () => {
    expect(Object.fromEntries([...named].sort())).toEqual(
      Object.fromEntries(Object.entries(ALLOWED).map(([file, { names }]) => [file, names]).sort()));
  });

  it('the definition file still defines it, so the exemption is not stale', () => {
    expect(readFileSync(join(ROOT, DEFINITION), 'utf8')).toMatch(/export async function postSystemNotice\b/);
  });
});

describe('#6548: the matcher catches what a call-only match missed', () => {
  it.each([
    ['a renaming destructure, called by its alias', "const { postSystemNotice: post } = await import('./x.js');\nawait post(db, appId, 'hi');", 1],
    ['a plain call', "await postSystemNotice(db, appId, 'hi');", 1],
    ['a mention in a comment (fails closed)', '// postSystemNotice is not called here', 1],
    ['a mention in a string (fails closed)', "const name = 'postSystemNotice';", 1],
    ['a second call in the same file', 'await postSystemNotice(a);\nawait postSystemNotice(b);', 2],
    ['a longer name is not this one', 'await postSystemNoticeLater(a); await myPostSystemNotice(b);', 0],
  ])('%s', (_label, source, expected) => {
    expect(namesOf(source)).toBe(expected);
  });
});
