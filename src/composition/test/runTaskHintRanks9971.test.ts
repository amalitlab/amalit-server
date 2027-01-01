/**
 * #9971 (#9440 LOCAL P3): `hintInCurrentForm` only RANKS. The hint it returns is compared as text against memories the caller can
 * already read (`rankByHint` over the readable candidates), so a wrong hint can narrow or empty that list and never add to it:
 * it never changes an accept into a refuse of another memory, and never reaches a memory outside the candidates.
 */
import { describe, expect, it } from 'vitest';
import { hintInCurrentForm } from '../mcp/runTools.js';
import { rankByHint } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { FORMER_ORG_ROOTS } from '../../shared/lib/urnScheme.js';

const OLD = [...FORMER_ORG_ROOTS.keys()][0]!;
const NEW = FORMER_ORG_ROOTS.get(OLD)!;
const mem = (id: string, name: string) => ({ id, name, urn: `${NEW}:${name}`, alias: null, loc: `${NEW}:${name}`, description: null });
const READABLE = [mem('1', 'alpha'), mem('2', 'beta'), mem('3', 'gamma')];
const UNREADABLE_URN = `${NEW}:secret`;

describe('#9971 hintInCurrentForm only ranks', () => {
  const hints = ['alpha', `${OLD}:alpha`, `  ${OLD}:beta\t`, UNREADABLE_URN, `${OLD}:secret`, 'zzz', '', '   ', `${OLD}:`, 'x'.repeat(5000), `${OLD}:alpha:${OLD}:beta`];

  it.each(hints)('%j ranks only within the readable candidates', (hint) => {
    const ranked = rankByHint(READABLE, hintInCurrentForm(hint));
    for (const m of ranked) expect(READABLE.map((r) => r.id)).toContain(m.id);
    expect(ranked.length).toBeLessThanOrEqual(READABLE.length);
  });

  it('a hint naming a memory the caller cannot read finds nothing, in either root form', () => {
    expect(rankByHint(READABLE, hintInCurrentForm(UNREADABLE_URN))).toEqual([]);
    expect(rankByHint(READABLE, hintInCurrentForm(`${OLD}:secret`))).toEqual([]);
  });

  it('a wrong hint and the same hint without its former root rank the same memories, so the mapping only restates the root', () => {
    expect(rankByHint(READABLE, hintInCurrentForm(`${OLD}:alpha`)).map((m) => m.id)).toEqual(rankByHint(READABLE, `${NEW}:alpha`).map((m) => m.id));
    expect(rankByHint(READABLE, hintInCurrentForm(`${OLD}:alpha`)).map((m) => m.id)).toEqual(['1']);
  });
});
