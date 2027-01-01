/**
 * amalit-server#6332 A3: the four reserved words of a template and a flow condition, `app.`, `task.`, `channel.` and
 * `user.` (hrn:node:hadronmemory.com:specs:cor:cht:010:02, "The words"). They read the chatbot's saved values, never a node
 * named `app`, `task`, `channel` or `user` and never a node's own data, and only through a view the caller hands in: a
 * chat's turn. Compiled or evaluated with no view (a node read, a run's render, MCP), they read empty.
 *
 * `core` learns the four names and the shape of the view, not the store: the values belong to `platform`
 * (`chatbotValues/`), which builds the reader for a turn. A bare `{{x}}` (and a condition's `memory.x`) keeps reading what
 * the script's authors wrote.
 *
 * The six forms a value is read under: `app.x`, `task.x`, `channel.x`, `user.x` (about the turn's person, in the whole
 * App), `task.user.x` and `channel.user.x`. `user` directly after `task.` or `channel.` names the person, never a key
 * (`app.user.x` does not exist, so it reads as the `app.` key `user`, which no value can have). What follows the key is
 * read inside the value (`user.weight.last`: a log's newest entry).
 */

/** The four reserved top-level names. */
export const VALUE_WORDS: ReadonlySet<string> = new Set(['app', 'task', 'channel', 'user']);

/** Where a value is read from: the four words and the two person forms under `task.` and `channel.`. */
export type ValueWord = 'app' | 'task' | 'channel' | 'user' | 'task.user' | 'channel.user';

/** One value a template or a condition names: its word and its key. */
export interface ValueWordRef {
  word: ValueWord;
  key: string;
}

/**
 * Reads the values a turn may give its prompt or its conditions, for the names given and nothing else. Answers the view by
 * word: `{ app: { <key>: value }, task: { …, user: { … } }, channel: { …, user: { … } }, user: { … } }`; a value the turn may
 * not read, or that does not exist, is absent.
 */
export type ValueWordsReader = (refs: readonly ValueWordRef[]) => Promise<ValueWordsView>;

export type ValueWordsView = Partial<Record<'app' | 'task' | 'channel' | 'user', Record<string, unknown>>>;

/** Whether a top-level template or condition name is one of the four words. */
export function isValueWord(name: string): boolean {
  return VALUE_WORDS.has(name);
}

/**
 * The ref a dotted path names, or null when it starts with no word or names no key (`user`, `channel.user`). `channel.user`
 * followed by a key is the person form; `app.user.x` is the `app.` key `user`.
 */
export function valueWordRefOf(path: string): ValueWordRef | null {
  const [first, second, third] = path.split('.');
  if (!isValueWord(first) || !second) return null;
  if ((first === 'task' || first === 'channel') && second === 'user') {
    return third ? { word: `${first}.user`, key: third } : null;
  }
  return { word: first as ValueWord, key: second };
}

/** A Mustache variable or section tag's name: `{{x}}`, `{{{x}}}`, `{{&x}}`, `{{#x}}`, `{{^x}}`, with spaces allowed. */
const TAG_NAME = /\{\{\{?[\s#^&]*([A-Za-z0-9_.-]+)\s*\}?\}\}/g; // one class for the gap: no quadratic backtracking

/** Every value a template names, each once, in the order first named. */
export function templateValueWordRefs(content: string): ValueWordRef[] {
  const refs = new Map<string, ValueWordRef>();
  for (const match of content.matchAll(TAG_NAME)) {
    const ref = valueWordRefOf(match[1]);
    if (ref) refs.set(`${ref.word}\u0000${ref.key}`, ref);
  }
  return [...refs.values()];
}

/**
 * The words a template names in any form: `{{user.x}}`, a section `{{#user}}`, the whole word `{{user}}`. What a word
 * hides of the authors' data is said only for these (`compileTemplate`).
 */
export function templateNamedValueWords(content: string): Set<string> {
  const words = new Set<string>();
  for (const match of content.matchAll(TAG_NAME)) {
    const first = match[1].split('.')[0];
    if (isValueWord(first)) words.add(first);
  }
  return words;
}

/** The refs among condition variable paths, each once. */
export function pathValueWordRefs(paths: Iterable<string>): ValueWordRef[] {
  const refs = new Map<string, ValueWordRef>();
  for (const path of paths) {
    const ref = valueWordRefOf(path);
    if (ref) refs.set(`${ref.word}\u0000${ref.key}`, ref);
  }
  return [...refs.values()];
}

/**
 * The view as a template or a condition reads it: one object per word, with no prototype, so `{{user.toString}}` finds
 * only a value named `toString` (#5750, cor:dmo:150:08), holding only the names asked for. A word nobody named, and every
 * word when there is no reader, is an empty object.
 */
export async function readValueWords(
  reader: ValueWordsReader | undefined,
  refs: readonly ValueWordRef[],
): Promise<Record<'app' | 'task' | 'channel' | 'user', Record<string, unknown>>> {
  // A word rendered whole (`{{user}}`) prints nothing, as a name with no value does, instead of failing the render: a
  // null-prototype object has no string form. A symbol key cannot be named in a template.
  const bag = () => Object.defineProperty(Object.create(null), Symbol.toPrimitive, { value: () => '' }) as Record<string, unknown>;
  const out = { app: bag(), task: bag(), channel: bag(), user: bag() };
  out.task.user = bag();
  out.channel.user = bag();
  if (!reader || refs.length === 0) return out;
  const view = await reader(refs);
  for (const ref of refs) {
    const [top, person] = ref.word.split('.') as ['app' | 'task' | 'channel' | 'user', 'user' | undefined];
    const fromWord = view[top];
    const from = person ? fromWord?.user : fromWord;
    if (!from || typeof from !== 'object' || !Object.prototype.hasOwnProperty.call(from, ref.key)) continue;
    const into = person ? (out[top].user as Record<string, unknown>) : out[top];
    into[ref.key] = (from as Record<string, unknown>)[ref.key];
  }
  return out;
}
