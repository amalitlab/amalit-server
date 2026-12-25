/** The selection/item tag tie #8231 added to the selection invariants file (comment, function and trigger). */
export const TAG_TIE_BLOCK = /-- #8231 \(BLIND P2-1\)[\s\S]*?EXECUTE FUNCTION hadron_grant_item_tag_matches_selection\(\);\n\n/;

/** The tie block as it stands in a file, or '' when absent. */
export function tagTieBlock(source: string): string {
  return source.match(TAG_TIE_BLOCK)?.[0].trimEnd() ?? '';
}

/**
 * #8231 widened six signing CHECKs in `prisma/*signing-invariants.sql` with the `amalit-*` tags. The older migrations that carry
 * those files keep the text they shipped with, so their parity tests compare them with the file as it stood before #8231:
 * this reverses exactly the widening (and nothing else), so any other drift in the file still fails the older test.
 */
export function pre8231SigningSql(source: string): string {
  return source
    .replace(TAG_TIE_BLOCK, '')
    .replaceAll("(payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1'))", "(payload_version = 'hadron-grant-signature-v1')")
    .replaceAll(",'amalit-grant-signature-v1','amalit-grant-selection-signature-v1'", '')
    .replaceAll(",'amalit-grant-selection-signature-v1'", '')
    .replaceAll(",'amalit-signature-v3'", '');
}

/** The six CHECK blocks (DROP + ADD, each through its closing `);`) of a signing invariants file, by constraint name. */
export function checkBlocks(source: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/ALTER TABLE (\w+) DROP CONSTRAINT IF EXISTS (chk_\w+);\nALTER TABLE \1 ADD CONSTRAINT \2 CHECK \(\n[\s\S]*?\n\);\n/g)) {
    if (names.includes(m[2])) out.push(m[0]);
  }
  return out;
}
