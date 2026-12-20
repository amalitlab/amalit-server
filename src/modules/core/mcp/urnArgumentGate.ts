/**
 * #7459 (cor:api:140:01; ruling #5225): a NUL byte or a lone UTF-16 surrogate in a URN argument cannot be part of a URN, and
 * Postgres cannot store either, so a lookup by it failed as an untyped INTERNAL_SERVER_ERROR. It is a malformed reference:
 * refused with the typed URN_NOT_QUALIFIED answer before the tool reads anything, naming the argument and quoting nothing the
 * caller sent. One check, at the tool boundary (`withToolErrorBoundary`), so every tool and every URN argument gets it,
 * whether or not its handler parses the value first. #4096 and #4106 did the same for caller TEXT, at each write entry.
 */
import { findUnstorableText } from '../../../shared/lib/unstorableTextInput.js';

/**
 * The arguments that carry a reference to an entity (a URN, or an ID-shape key in its place): by the name every tool declares
 * them under. Free text (`query`, `content`, `name`) keeps its own refusal where it is written. The list is held to the tools'
 * own schemas by `mcpUrnArgumentGate7459.test.ts`: a registered argument whose description speaks of a URN has to match here
 * or be named there as not a reference, so a new tool cannot slip past it unseen.
 */
const URN_ARGUMENT = /^(?:urn|urns|ref|refs|node|app|org|memory|agent|scope|parent|parentRel|reportsTo|worker|owner|attendee|channel|assignee|assigneeId|taskId|grant|source|monitorFor|blockedBy|current|removeEdges)$|(?:Urn|Urns|Ref|Refs)$/;
/**
 * Objects whose own fields are URN arguments (`install.app`, `addEdges[].targetUrn`, `instruction.ref`, and the question tools'
 * `blocks`, `sources`, `specsTouched`, `specsMustChange`, whose items are `{ node }` references).
 *
 * A bare name such as `node`, `source`, `current` or `channel` is judged wherever it is declared: a future argument of that name
 * that takes free text would answer this refusal for a NUL; name it differently, or take it out of the list on purpose.
 */
const URN_CONTAINERS = new Set(['install', 'edges', 'addEdges', 'instruction', 'input', 'blocks', 'sources', 'specsTouched', 'specsMustChange']);
/** What an argument name may look like and still be named in the refusal: it comes from the caller in a nested object. */
const NAMEABLE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** Containers nest at most this deep; deeper is left to the tool, which refuses an `args` nested too deep on its own. */
const MAX_DEPTH = 4;

/** Whether `name` is judged as a URN argument. */
export function isUrnArgumentName(name: string): boolean {
  return URN_ARGUMENT.test(name) || URN_CONTAINERS.has(name);
}

/** The name of the first URN argument that holds a NUL or an unpaired surrogate, or null. Only names are read back. */
export function malformedUrnArgument(args: unknown, depth = 0): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (URN_ARGUMENT.test(key)) {
      const texts = Array.isArray(value) ? value : [value];
      if (texts.some((t) => typeof t === 'string' && findUnstorableText({ [key]: t }) !== null)) return NAMEABLE.test(key) ? key : 'a URN argument';
    }
    if ((URN_CONTAINERS.has(key) || URN_ARGUMENT.test(key)) && depth < MAX_DEPTH) {
      for (const item of Array.isArray(value) ? value : [value]) {
        const inner = malformedUrnArgument(item, depth + 1);
        if (inner !== null) return `${NAMEABLE.test(key) ? key : 'a URN argument'}.${inner}`;
      }
    }
  }
  return null;
}

/** The text of the refusal: the argument's name and the rule, never the value. */
export function malformedUrnRefusalText(argument: string): string {
  return `The ref is not a fully qualified URN: \`${argument}\` holds a NUL byte or an unpaired UTF-16 surrogate, which no URN can contain. Nothing was read or written.`;
}
