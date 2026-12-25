/**
 * The short-name rule, written down once (#6153): 1-64 lower-case letters, digits, '-' or '_', starting with a letter
 * or digit. It is the same shape as a URN loc segment without colons.
 *
 * Who judges a name by it: an AI configuration's name (`platform/lib/aiConfig.ts`, `validateAiConfigName`), a
 * memory-config template's name (`core`'s two template doors), a scope's name (`core/lib/scopes.ts`), and the rename a
 * user merge gives a colliding template (`auth`'s `collisionFreeTemplateName`, which trims to the length). Each of
 * them keeps its own refusal: this file answers only whether a name fits. It was three copies before; what each
 * place answered then is recorded in `src/composition/test/shortNameRule6153.golden.json`.
 */

/** The longest short name, in characters. */
export const SHORT_NAME_MAX = 64;

/** A name that fits, exactly as given: no trimming. */
export const SHORT_NAME_RE = new RegExp(`^[a-z0-9][a-z0-9_-]{0,${SHORT_NAME_MAX - 1}}$`);

/** The name without the white space around it when that fits the rule, else null. */
export function trimmedShortName(name: string): string | null {
  const trimmed = name.trim();
  return SHORT_NAME_RE.test(trimmed) ? trimmed : null;
}
