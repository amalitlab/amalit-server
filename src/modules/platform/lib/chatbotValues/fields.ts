/**
 * amalit-server#6332 A2: what a stage's extraction field says about where its value is saved (the words of
 * hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Where the chatbot's data is filed"), and how the model answers it.
 * Pure: no database, no access decision (that is `access.ts`).
 *
 * The words: `app.x` (the whole App), `task.x` (the chat's task), `channel.x` (this chat), and about a person `user.x`
 * (in the whole App), `task.user.x`, `channel.user.x`. There is no `app.user.x`. A bare `x` takes the stage's declared
 * `valueDefault` word, else the conversation's, else `channel` (item 2, Proposed). Any other prefix (`memory.`, `chat.`,
 * `stage.`), an `hrn:appvalue:` address (acceptance 20: not in Slice A) and a dotted key are not saved and the turn says so.
 */

import { hasAnyScheme } from '../../../../shared/lib/urnScheme.js';

/** Why a value of a turn is not saved (item 6). The record of the turn holds the field name and this, never the value. */
export const UNSAVED_REASONS = [
  // The field and its answer.
  'UNKNOWN_WORD', 'BAD_KEY', 'NOT_DECLARED', 'PERSON_NOT_NAMED', 'INVENTED_ITEM_KEY', 'SHAPE_OR_SETTING_CONFLICT', 'OVER_LIMIT',
  // The place (`access.ts`, `chatbotValueTurnPlace`).
  'NO_TASK', 'APP_OUTSIDE_SHARED_MEMORY', 'TASK_OUTSIDE_SHARED_MEMORY', 'NOT_IN_CHAT', 'NOT_OWN_WORDS', 'NO_PERSON',
  // The turn.
  // KEY_TURN_PERSONAL is no longer given (#6332 A5, QAOH), and stays as a deprecated value of the SDL enum.
  'NO_PLACE', 'KEY_TURN_PERSONAL', 'MEMORY_LOCKED', 'NOT_STORED',
] as const;
export type UnsavedReason = (typeof UNSAVED_REASONS)[number];

export interface UnsavedValue {
  field: string;
  reason: UnsavedReason;
}

export type ValueScope = 'APP' | 'TASK' | 'CHANNEL';
export type ValueStore = 'single' | 'log' | 'list';

/** Where a field name says its value goes. */
export interface FieldWords {
  scope: ValueScope;
  aboutPerson: boolean;
  key: string;
}

/** One declared field of a turn, parsed. */
export interface TurnField extends FieldWords {
  /** The field name as declared: the tool property the model answers under. */
  name: string;
  store: ValueStore;
  /** Only a field about a person has a setting; the default is not shared (a forgotten setting hides a value). */
  shared: boolean;
  /** The JSON type the author declared for the value (`shape` in the spec entry). */
  valueType: string;
  description: string;
}

/** The key rule of `chk_chatbot_value_key` (cor:urn:010:01 slug, no dot, at most 64). */
const KEY = /^[A-Za-z0-9]([A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;

/**
 * A field's key. `active_` and `active-` start only the platform's notes of a list's item being talked about (`store.ts`,
 * `activeNoteOf`), so no field can spell one, and a name never holds both a note and a list (one shape per name per account,
 * the gate's condition on #6332 from #9545's ruling; BLIND delta N2 on #9482).
 */
export function isValueKey(key: string): boolean {
  const lower = key.toLowerCase();
  return KEY.test(key) && lower !== 'user' && !lower.startsWith('active_') && !lower.startsWith('active-');
}

export function isItemKey(key: string): boolean {
  return KEY.test(key);
}

const DEFAULT_WORDS: Record<string, Omit<FieldWords, 'key'>> = {
  app: { scope: 'APP', aboutPerson: false },
  task: { scope: 'TASK', aboutPerson: false },
  channel: { scope: 'CHANNEL', aboutPerson: false },
  user: { scope: 'APP', aboutPerson: true },
  'task.user': { scope: 'TASK', aboutPerson: true },
  'channel.user': { scope: 'CHANNEL', aboutPerson: true },
};

/** The word a bare field takes: a declared `valueDefault` that is one of the six forms, else `channel`. */
export function defaultWord(...declared: unknown[]): string {
  for (const d of declared) if (typeof d === 'string' && d in DEFAULT_WORDS) return d;
  return 'channel';
}

/** Parse a field name into its words and key, or why it cannot be saved. */
export function parseFieldWords(name: string, bareWord = 'channel'): FieldWords | { refused: 'UNKNOWN_WORD' | 'BAD_KEY' } {
  if (hasAnyScheme(name)) return { refused: 'UNKNOWN_WORD' };
  const segments = name.split('.');
  let words: Omit<FieldWords, 'key'>;
  let rest: string[];
  if (segments.length === 1) {
    words = DEFAULT_WORDS[bareWord] ?? DEFAULT_WORDS.channel;
    rest = segments;
  } else {
    const [first, ...tail] = segments;
    if (first === 'user') {
      words = DEFAULT_WORDS.user;
      rest = tail;
    } else if (first === 'app' || first === 'task' || first === 'channel') {
      if (tail.length >= 2 && tail[0] === 'user') {
        if (first === 'app') return { refused: 'UNKNOWN_WORD' };
        words = DEFAULT_WORDS[`${first}.user`];
        rest = tail.slice(1);
      } else {
        words = DEFAULT_WORDS[first];
        rest = tail;
      }
    } else {
      return { refused: 'UNKNOWN_WORD' };
    }
  }
  // More than one segment left is a dotted key; `user` in another case directly after a word is not a key either.
  if (rest.length !== 1 || !isValueKey(rest[0])) return { refused: 'BAD_KEY' };
  return { ...words, key: rest[0] };
}

/** An extraction-spec entry as authored (`field`, `description`, `shape`, and A2's `store` and `shared`). */
export interface ExtractionFieldEntry {
  field: string;
  description?: string;
  shape?: string;
  store?: unknown;
  shared?: unknown;
}

/** Parse one spec entry. */
export function parseTurnField(entry: ExtractionFieldEntry, bareWord: string): TurnField | { name: string; refused: 'UNKNOWN_WORD' | 'BAD_KEY' } {
  const words = parseFieldWords(entry.field, bareWord);
  if ('refused' in words) return { name: entry.field, refused: words.refused };
  const store: ValueStore = entry.store === 'log' || entry.store === 'list' ? entry.store : 'single';
  return {
    ...words,
    name: entry.field,
    store,
    shared: words.aboutPerson && entry.shared === true,
    valueType: typeof entry.shape === 'string' ? entry.shape : 'string',
    description: typeof entry.description === 'string' ? entry.description : entry.field,
  };
}

/** What the platform shows the model for one field in this chat. */
export interface FieldContext {
  /** The handles the model may name, when the chat has more than one person; null when there is nothing to name. */
  handles: string[] | null;
  /** For a list field: the keys of its items the model may answer with. */
  itemKeys: string[];
}

/** The tool property of one field. A list, and a field about a person in a chat of several, take an object around the value. */
export function fieldToolProperty(field: TurnField, context: FieldContext): Record<string, unknown> {
  const value = { type: field.valueType, description: field.description };
  // No handle to offer (several people, none of them a member with one): an empty enum is not a valid schema, so the
  // person is left out and the turn reports PERSON_NOT_NAMED (BLIND F6 on #9482).
  const namePerson = field.aboutPerson && context.handles !== null && context.handles.length > 0;
  if (field.store !== 'list' && !namePerson) return value;
  const properties: Record<string, unknown> = {};
  const required: string[] = ['value'];
  if (namePerson) {
    properties.person = { type: 'string', enum: context.handles, description: 'The handle of the person this value is about' };
    required.push('person');
  }
  if (field.store === 'list') {
    properties.item = {
      type: 'string',
      enum: [...context.itemKeys, 'new'],
      description: 'The key of the item this value is for, from the list, or "new" for a new item. Leave it out for the item being talked about.',
    };
  }
  properties.value = value;
  return { type: 'object', description: field.description, properties, required };
}

/** The model's answer for one field, read against what it was shown. */
export type FieldAnswer =
  | { value: unknown; person: string | null; item: string | null }
  | { refused: 'PERSON_NOT_NAMED' };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Whether an answer is the wrapped form `{ value, person?, item? }`: it has `value` and no key but those three. One definition, for
 * {@link readFieldAnswer} and {@link saidNothing}.
 */
function isWrappedAnswer(raw: unknown): raw is { value: unknown; person?: unknown; item?: unknown } {
  return isRecord(raw) && Object.prototype.hasOwnProperty.call(raw, 'value')
    && Object.keys(raw).every(k => k === 'value' || k === 'person' || k === 'item');
}

/**
 * #9820: whether the model said nothing for a field: a null or missing answer, or the wrapped form with a null or missing `value`
 * (whatever person or item it carries). Nothing is saved and nothing is reported, so a wrapped null is a null, never a value of
 * "null" in the store (a list item under a new key, a log entry): the rule is that no value to store is not a value that is null.
 * Falsy values that are said (0, false, the empty string) are not nothing.
 */
export function saidNothing(raw: unknown): boolean {
  const value = isWrappedAnswer(raw) ? raw.value : raw;
  return value === null || value === undefined;
}

/**
 * Read one answer. `severalPeople` is whether the chat has more than one person now: then a value about a person must name
 * one. With one person, a bare value is about that person, and a named one is still checked.
 */
export function readFieldAnswer(field: TurnField, raw: unknown, severalPeople: boolean): FieldAnswer {
  const wrapped = isWrappedAnswer(raw);
  const value = wrapped ? raw.value : raw;
  const person = field.aboutPerson && wrapped && typeof raw.person === 'string' ? raw.person : null;
  const item = field.store === 'list' && wrapped && typeof raw.item === 'string' ? raw.item : null;
  if (field.aboutPerson && severalPeople && person === null) return { refused: 'PERSON_NOT_NAMED' };
  return { value, person, item };
}

/** The limits of item 8 (the plan's numbers, for the gate to accept or change). Nothing is ever cut. */
export const CHATBOT_VALUE_LIMITS = {
  /** A value, as UTF-8 JSON. */
  valueBytes: 16 * 1024,
  /** Items of one list (per field and place). */
  listItems: 100,
  /** Entries of one log. */
  logEntries: 1000,
  /** Values one turn saves; the rest are reported OVER_LIMIT. */
  valuesPerTurn: 50,
} as const;

export function valueBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

/** The chat value that holds a list's active item (`channel.active_<key>`), or null when that name would be too long. */
export function activeItemKey(listKey: string): string | null {
  const key = `active_${listKey}`;
  return KEY.test(key) ? key : null;
}

/**
 * A new item's key. In an encrypted memory it is random, never from the title (keys are not encrypted); otherwise a slug
 * of the value's title when it has one. `taken` are the keys already in the list.
 */
export function newItemKey(value: unknown, encrypted: boolean, taken: ReadonlySet<string>, random: () => string): string {
  const title = typeof value === 'string' ? value
    : isRecord(value) ? [value.title, value.name, value.label].find((t): t is string => typeof t === 'string') : undefined;
  let base = !encrypted && title ? title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') : '';
  if (!base || !isItemKey(base)) base = '';
  if (base && !taken.has(base)) return base;
  if (base) {
    for (let n = 2; n < 1000; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
  for (;;) {
    const key = `i${random()}`;
    if (!taken.has(key) && isItemKey(key)) return key;
  }
}
