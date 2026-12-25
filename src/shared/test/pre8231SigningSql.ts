/** The selection/item tag tie #8231 added to the selection invariants file (comment, function and trigger). */
export const TAG_TIE_BLOCK = /-- #8231 \(BLIND P2-1\)[\s\S]*?EXECUTE FUNCTION hadron_grant_item_tag_matches_selection\(\);\n\n/;

/** The tie block as it stands in a file, or '' when absent. */
export function tagTieBlock(source: string): string {
  return source.match(TAG_TIE_BLOCK)?.[0].trimEnd() ?? '';
}

/** A `payload_version IN ('a','b',...)` list: the only place #8231 added an `amalit-*` tag (#8498 P3-3). */
const PAYLOAD_VERSION_LIST = /payload_version IN \(((?:'[a-z0-9-]+',?)+)\)/g;

/**
 * #8231 widened six signing CHECKs in `prisma/*signing-invariants.sql` with the `amalit-*` tags. The older migrations that carry
 * those files keep the text they shipped with, so their parity tests compare them with the file as it stood before #8231:
 * this reverses exactly the widening (and nothing else), so any other drift in the file still fails the older test.
 *
 * Each replacement is anchored to a `payload_version IN (...)` list, so an `amalit-*` string anywhere else in a file is left
 * alone (and then fails the parity test), and the caller says how many lists the file holds (`lists`): a different count, or an
 * `amalit-` still left after the rewrite, throws here instead of letting a stale comparison pass.
 */
export function pre8231SigningSql(source: string, lists: number): string {
  let seen = 0;
  const out = source.replace(TAG_TIE_BLOCK, '').replace(PAYLOAD_VERSION_LIST, (_m, body: string) => {
    seen += 1;
    const kept = body.split(',').filter((tag) => !tag.startsWith("'amalit-"));
    // The one-grant pair was a single equality before #8231 (`selection_id IS NULL` side of the tie).
    return kept.length === 1 && kept[0] === "'hadron-grant-signature-v1'"
      ? `payload_version = ${kept[0]}`
      : `payload_version IN (${kept.join(',')})`;
  });
  if (seen !== lists) throw new Error(`pre8231SigningSql: expected ${lists} payload_version lists, found ${seen}`);
  if (out.includes('amalit-')) throw new Error('pre8231SigningSql: an amalit- tag is left outside a payload_version list');
  return out;
}

/** The six CHECK blocks (DROP + ADD, each through its closing `);`) of a signing invariants file, by constraint name. */
export function checkBlocks(source: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/ALTER TABLE (\w+) DROP CONSTRAINT IF EXISTS (chk_\w+);\nALTER TABLE \1 ADD CONSTRAINT \2 CHECK \(\n[\s\S]*?\n\);\n/g)) {
    if (names.includes(m[2])) out.push(m[0]);
  }
  return out;
}
