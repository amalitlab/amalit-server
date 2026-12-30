/**
 * #9012 (QAJA = refuse, Holger 2026-12-27; cor:dmo:150:04): a RUN never adds a live include tag to an existing
 * page (#9104: the page's own tags may stay or move). A run's text is model text, and a tag in it is spliced at every read; a person's page that carries one is a page
 * the model can steer. So a write that a run makes into a node that already exists is judged here, inside the writer's
 * transaction, on the LOCKED row:
 *
 *  - a page that is not literal takes no tag the run adds (`'no-more'`): the text the write leaves holds no live tag
 *    the stored text did not hold, no more often than it held it. A replace and an append are judged alike, so the
 *    page's own tags never cause a refusal and a replace may keep or move them (#9104, QAJF = yes). Same tag means same
 *    target and settings (`includeTagKey`): another `rev`, `approved` or `signed` is a new tag. A tag the page shows
 *    only in Markdown code is not one it holds;
 *  - a run cannot make a page literal (a literal type, or the run stamp): that would switch the page's includes off;
 *  - a run cannot turn a literal node non-literal while its text holds a live tag (write a tag into a `record`, then
 *    retype it to `info`).
 *
 * "Literal" is judged from the STORED node (`isIncludeLiteralNode`), never from the call's own arguments. A node the run
 * created itself is stamped and literal, so a tag in it is accepted (QYZ = A). A tag in code is not live
 * (`parseIncludeTags`, cor:dmo:150:02), and a malformed tag is left to the writer's own `INVALID_INCLUDE`.
 *
 * A node a run CREATES is judged on the row as written (`assertRunCreateIncludePolicy`, #9109): the run doors stamp it, so it is
 * literal and takes any tag as text; one that is not literal takes no live tag, since every tag in it is one the run added.
 *
 * `core` knows no runs: the run paths pass `includeTagPolicy` and nothing else sets it.
 */
import { GraphQLError } from 'graphql';
import { IncludeSyntaxError, maskCode, parseIncludeTags } from './parseIncludeTags.js';
import { includeTagKey } from './writeIncludes.js';
import { isIncludeLiteralNode } from './spliceIncludes.js';

export const RUN_INCLUDE_TAG_REFUSED = 'RUN_INCLUDE_TAG_REFUSED';

/**
 * How a write's text is judged: no live tag the stored text did not hold (#9104: a replace too; `'none'` is gone). One value
 * today; the write sites still pass it, because its presence is what makes a write a run's (`includeTagPolicy`, #9012).
 */
export type IncludeTagPolicy = 'no-more';

/**
 * #9287: the policy every run door passes (`amalit_create_node`, `amalit_update_node`, the headless output write). One constant, so
 * the doors and the output pre-check below name the same thing.
 */
export const RUN_INCLUDE_TAG_POLICY: IncludeTagPolicy = 'no-more';

/**
 * #9287 (#9109): whether a write with this policy judges its own include tags, which is what `WriteDestination.includesJudged`
 * claims. The one answer for the write core's grant destination and for the output door's pre-check (`appRunDeps.ts`): the
 * pre-check says "judged" only through this, from the policy its own write passes, so the two cannot drift apart.
 */
export function includesJudgedBy(policy: IncludeTagPolicy | undefined): boolean {
  return policy !== undefined;
}

/** #9104: what a refused run is told to do, in the refusal and in amalit_update_node's description. */
const KEEP_OWN_TAGS = "keep the page's own tags as they are, and leave out only the ones you added.";

interface NodeState { nodeType?: string | null; data?: unknown; content?: string | null }

/** The live tags of `text`, or null when it holds a malformed one (the writer's own INVALID_INCLUDE refuses that). */
function liveTags(text: string | null | undefined): ReturnType<typeof parseIncludeTags> | null {
  if (!text || !text.includes('{{>')) return [];
  try {
    return parseIncludeTags(text);
  } catch {
    return null;
  }
}

/**
 * #9203 item 6 (BLIND F1): where the malformed tag of `text` starts, as a 1-based position in UTF-16 units, or null when the parser did
 * not name one. The parser throws at the first malformed tag it reaches outside code; its `raw` is searched in the code-masked text, so an
 * earlier well-formed tag, a fenced copy or a tag in code is never the one named. A position only, never the text.
 */
function malformedTagPosition(text: string | null | undefined): number | null {
  try {
    parseIncludeTags(text ?? '');
  } catch (e) {
    if (e instanceof IncludeSyntaxError) {
      const at = maskCode(text ?? '').indexOf(e.raw);
      return at < 0 ? null : at + 1;
    }
  }
  return null;
}

function refusal(message: string, tag?: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: RUN_INCLUDE_TAG_REFUSED, ...(tag ? { tag } : {}) } });
}

export function isRunIncludeTagRefusal(e: unknown): e is GraphQLError {
  return e instanceof GraphQLError && e.extensions?.code === RUN_INCLUDE_TAG_REFUSED;
}

/** Throws the refusal; returns nothing. `next` is the node as the write would leave it (unchanged fields filled from `prior`). */
export function assertRunIncludePolicy(_policy: IncludeTagPolicy, prior: NodeState, next: NodeState, contentWritten: boolean): void {
  const priorLiteral = isIncludeLiteralNode(prior);
  const nextLiteral = isIncludeLiteralNode(next);
  const nextTags = liveTags(next.content);
  // #9105: a write whose stored result is literal skips the writer's include checks, INVALID_INCLUDE among them, so the two
  // literal flips are judged BEFORE the malformed-text early return below. Malformed text counts as holding a tag when a
  // literal node becomes a page: its tags would go live at the next read.
  if (!priorLiteral && nextLiteral) {
    throw refusal("A run can't make an existing page literal: its include tags would stop resolving.");
  }
  if (priorLiteral) {
    if (!nextLiteral) {
      if (nextTags === null) {
        // #9203 item 6: a malformed tag has no raw text to name, so say where it starts (a position, never the text).
        const at = malformedTagPosition(next.content);
        throw refusal(`A run can't change this node's type so that the malformed include tag in its text${at === null ? '' : ` (from character ${at})`} becomes live.`);
      }
      if (nextTags.length > 0) throw refusal("A run can't change this node's type so that the include tags in its text become live.", nextTags[0]?.raw);
    }
    return; // a literal target takes a tag as text (QYZ = A)
  }
  if (nextTags === null) return; // malformed in a page that stays a page: INVALID_INCLUDE comes from the writer, as it always did
  if (!contentWritten) return; // the text is as it was; only a literal flip (above) matters
  const had = new Map<string, number>();
  for (const t of liveTags(prior.content) ?? []) had.set(includeTagKey(t), (had.get(includeTagKey(t)) ?? 0) + 1);
  for (const t of nextTags) {
    const key = includeTagKey(t);
    const left = had.get(key) ?? 0;
    if (left === 0) throw refusal(`A run can't add an include tag the page did not already hold: ${KEEP_OWN_TAGS}`, t.raw);
    had.set(key, left - 1);
  }
}

/**
 * #9109: a node the run CREATED, judged after it is written, on the stored row (`writtenLiteral`, from `storedRowIsLiteral`).
 * A literal one takes its tags as text (#9105); in any other, each live tag is one the run added to a page, and a malformed one
 * counts as a tag, since nothing else would judge it there.
 *
 * #9287: no run door reaches the refusal today; it is defensive. Every run door that creates a node stamps it (`data.appRunId`; in
 * `amalit_create_node` set after the model's own fields, so no argument overrides it), which makes the stored row literal, and a
 * revived tombstone is stamped the same way (#9040). `amalit_update_node` creates nothing; `amalit_store_file` creates and stamps
 * but passes no policy (its text is the tool's own), so it never asks. The refusal is the net for a door that stops stamping, or a
 * caller that passes `includeTagPolicy` without the run's data. The create-wiring test builds that caller by hand (grantRunIncludeTags9109.test.ts).
 */
export function assertRunCreateIncludePolicy(writtenLiteral: boolean, content: string | null | undefined): void {
  if (writtenLiteral) return;
  const tags = liveTags(content);
  if (tags === null || tags.length > 0) {
    throw refusal("A run can't write include tags into a page it creates that is not literal: write the text without them.", tags?.[0]?.raw);
  }
}
