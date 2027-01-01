/**
 * amalit-server#8274 BLIND N1 (78a86899): `withoutMailAddresses` runs on every field of every node the move reads, in the dry
 * run and the apply. A match may start only at the beginning of a run: unanchored, a long run with no `@` is retried from
 * every position (quadratic; 9 s at 100k characters), enough to stall the apply inside the move window.
 */
import { describe, expect, it } from 'vitest';
import { rewriteNode, withoutMailAddresses } from './moveOrgRoot.js';
import { FORMER_ORG_ROOTS } from '../../src/shared/lib/urnScheme.js';

/** The matcher follows the read rule (#9653: the script that calls it refuses to run), so the roots come from its map. */
const OLD = [...FORMER_ORG_ROOTS.keys()][0]!;
const NEW = FORMER_ORG_ROOTS.get(OLD)!;

describe('#8229 withoutMailAddresses', () => {
  it.each([
    ['mail bob@hadronmemory.com now', 'mail  now'],
    ['<a@b.c>', '<>'],
    ['x a@b@c y', 'x @c y'],
    ['foo,bar@baz.com;q', 'foo,;q'],
    ['hrn:node:hadronmemory.com:dev:x', 'hrn:node:hadronmemory.com:dev:x'],
  ])('takes the addresses out of %j', (input, expected) => {
    expect(withoutMailAddresses(input)).toBe(expected);
  });

  it('is linear on a long run with no @ (200k characters well under a second)', () => {
    const long = 'x'.repeat(200_000);
    const start = performance.now();
    expect(withoutMailAddresses(long)).toBe(long);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('#8229 rewriteNode with NULL tags (#8274 QA F3)', () => {
  const row = (tags: string[] | null) => ({
    id: 'n1', memory_id: 'm1', loc: 'notes:x', node_type: 'note', rev_seq: 1, approved_rev_no: null, name: 'X', abstract: null,
    content: `See ${OLD}:dev here.`, description: null, tags, properties: null, data: null, abstract_origin_hash: null,
  });

  it('reads NULL tags as NULL: the content is rewritten, the tags stay NULL, and nothing throws', () => {
    const r = rewriteNode(row(null) as never, new Set(['dev']), new Set());
    expect(r?.set.tags).toBeNull();
    expect(r?.set.content).toBe(`See ${NEW}:dev here.`);
    expect(r?.residue).toBe(false);
  });

  it('still rewrites tags that are present', () => {
    expect(rewriteNode(row([`${OLD}:dev`]) as never, new Set(['dev']), new Set())?.set.tags).toEqual([`${NEW}:dev`]);
  });
});
