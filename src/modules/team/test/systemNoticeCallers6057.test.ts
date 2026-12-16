/**
 * hadron-server#6057: the platform posts no worker-availability notices in the team chat. Every removed post (the
 * dark-worker line, the host repair notices, the host sweep summary and the stall probe) went through
 * `postSystemNotice`, and the repair notices went out after the host's report had been answered. A runtime test that
 * reads the chat right after the call cannot see a post that is still pending (blind review of #6524). This guard
 * reads the source instead, so it does not depend on timing: `postSystemNotice` may be called only by the notices
 * that #6057 keeps.
 *
 * Each allowlist entry must still match, so the list cannot go stale.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');

function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) return walk(rel);
    return rel.endsWith('.ts') && !rel.endsWith('.test.ts') ? [rel] : [];
  });
}

/** The notices #6057 keeps, each with its reason. */
const ALLOWED: Record<string, string> = {
  'src/modules/team/api/graphql/schema/resolvers.wake.ts': 'the wake-budget notice (kept by the #6057 re-gate)',
  'src/modules/team/api/graphql/schema/resolvers.agentTickerSubscription.ts': 'the ticker-subscription notice (kept by the #6057 re-gate)',
  'src/modules/team/lib/accountLogin/accountLogin.ts': 'the login expiry warning (#6309, cor:agt:140:06 Proposed: the only notice that mentions anyone, through the door\'s resolved-id argument)',
};

describe('#6057: only the kept notices call postSystemNotice', () => {
  it('no other file under src/ calls it', () => {
    const callers = walk('src')
      .filter((file) => /(?<!function )\bpostSystemNotice\s*\(/.test(readFileSync(join(ROOT, file), 'utf8')))
      .sort();
    expect(callers).toEqual(Object.keys(ALLOWED).sort());
  });
});
