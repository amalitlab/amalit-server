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

/**
 * #8528 added `secret_deleted_at` to `prisma/grant-signing-invariants.sql` in four places (the request insert guard, the signature guard,
 * and the stale trigger's two ROW lists and its UPDATE OF list). The older migration that carries the file keeps the text it shipped with,
 * so its parity test compares it with the file as it stood before #8528: this reverses exactly those additions, each anchored to its
 * context and counted (a different count throws), so any other drift in the file still fails the older test.
 */
export function pre8528GrantSigningSql(source: string): string {
  const steps: Array<[from: string, to: string, count: number]> = [
    [' AND g.holder_departed_at IS NULL AND g.secret_deleted_at IS NULL\n      FOR SHARE;', ' AND g.holder_departed_at IS NULL\n      FOR SHARE;', 1],
    [' OR g.holder_departed_at IS NOT NULL OR g.secret_deleted_at IS NOT NULL THEN', ' OR g.holder_departed_at IS NOT NULL THEN', 1],
    ['NEW.holder_departed_at, NEW.secret_deleted_at, NEW.activated_at', 'NEW.holder_departed_at, NEW.activated_at', 1],
    ['OLD.holder_departed_at, OLD.secret_deleted_at, OLD.activated_at', 'OLD.holder_departed_at, OLD.activated_at', 1],
    ['UPDATE OF version, revoked_at, holder_departed_at, secret_deleted_at, activated_at', 'UPDATE OF version, revoked_at, holder_departed_at, activated_at', 1],
  ];
  let out = source;
  for (const [from, to, count] of steps) {
    const found = out.split(from).length - 1;
    if (found !== count) throw new Error(`pre8528GrantSigningSql: expected ${count} of ${JSON.stringify(from)}, found ${found}`);
    out = out.replace(from, to);
  }
  if (out.includes('secret_deleted_at')) throw new Error('pre8528GrantSigningSql: secret_deleted_at is left in the file');
  return out;
}

/**
 * amalit-server#8365 widened the two CHECKs of `prisma/grant-signing-invariants.sql` with the v2 one-grant tag (four
 * `payload_version` lists) and added the attempt-nonce rule to the signature CHECK (three lines). The older migrations that carry
 * the file or its CHECK blocks keep the text they shipped with: this reverses exactly those additions, counted (a different count
 * throws), so any other drift still fails the older parity tests. Apply it before `pre8231SigningSql` and `pre8528GrantSigningSql`.
 */
export function pre8365GrantSigningSql(source: string): string {
  const steps: Array<[from: string, to: string, count: number]> = [
    [",'amalit-grant-signature-v2')", ')', 4],
    [`  -- #8365 (cor:acl:140:09 v2): a v2 record keeps its attempt's nonce, the signing ceremony's id; no other record has one.
  AND ((attempt_nonce IS NOT NULL) = (payload_version = 'amalit-grant-signature-v2'))
  AND (attempt_nonce IS NULL OR attempt_nonce ~ '^[A-Za-z0-9_-]{43}$')
`, '', 1],
  ];
  let out = source;
  for (const [from, to, count] of steps) {
    const found = out.split(from).length - 1;
    if (found !== count) throw new Error(`pre8365GrantSigningSql: expected ${count} of ${JSON.stringify(from.slice(0, 60))}, found ${found}`);
    out = out.split(from).join(to);
  }
  if (out.includes('attempt_nonce') || out.includes('grant-signature-v2')) throw new Error('pre8365GrantSigningSql: a v2 addition is left in the file');
  return out;
}
