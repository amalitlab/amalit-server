/**
 * amalit-server#6332 A2: the pure parts of the write path. How a field name says where its value goes (`fields.ts`, the
 * words of hrn:node:hadronmemory.com:specs:cor:cht:010:02), how the model's answer is read, and the log codec
 * (`logValue.ts`, the format agreed with Slice B on issue comment 8197347606). No database.
 */
import { describe, expect, it } from 'vitest';
import {
  activeItemKey, defaultWord, fieldToolProperty, isItemKey, isValueKey, newItemKey, parseFieldWords, parseTurnField,
  readFieldAnswer, valueBytes, type TurnField,
} from './fields.js';
import { appendLogEntries, emptyLog, lastLogEntry, LogValueMalformed, parseLogValue } from './logValue.js';
import { urnPrefix } from '../../../../shared/lib/urnScheme.js';

const field = (name: string, extra: Partial<TurnField> = {}): TurnField => {
  const parsed = parseTurnField({ field: name }, 'channel');
  if ('refused' in parsed) throw new Error(`fixture ${name} refused`);
  return { ...parsed, ...extra };
};

describe('#6332 A2 the words of a field name', () => {
  it.each([
    ['app.plan', { scope: 'APP', aboutPerson: false, key: 'plan' }],
    ['task.goal', { scope: 'TASK', aboutPerson: false, key: 'goal' }],
    ['channel.topic', { scope: 'CHANNEL', aboutPerson: false, key: 'topic' }],
    ['user.age', { scope: 'APP', aboutPerson: true, key: 'age' }],
    ['task.user.age', { scope: 'TASK', aboutPerson: true, key: 'age' }],
    ['channel.user.age', { scope: 'CHANNEL', aboutPerson: true, key: 'age' }],
    ['topic', { scope: 'CHANNEL', aboutPerson: false, key: 'topic' }],
  ])('%s', (name, words) => {
    expect(parseFieldWords(name)).toEqual(words);
  });

  it.each([
    ['memory.region', 'UNKNOWN_WORD'],
    ['chat.region', 'UNKNOWN_WORD'],
    ['stage.region', 'UNKNOWN_WORD'],
    ['hrn:appvalue:org:app:plan', 'UNKNOWN_WORD'],
    // Any URN scheme, not only `hrn:` (the emitted one included), and in any case.
    [`${urnPrefix('appvalue')}org:app:plan`, 'UNKNOWN_WORD'],
    [`${urnPrefix('appvalue').toUpperCase()}org:app:plan`, 'UNKNOWN_WORD'],
    // There is no `app.user.x`.
    ['app.user.age', 'UNKNOWN_WORD'],
    // `active-` starts only the platform's notes (BLIND delta N2 on #9482).
    ['channel.active-app_items', 'BAD_KEY'],
    ['Active-x', 'BAD_KEY'],
    ['user.diet.kind', 'BAD_KEY'],
    ['app.user', 'BAD_KEY'],
    ['channel.USER', 'BAD_KEY'],
    ['task.User', 'BAD_KEY'],
    ['user', 'BAD_KEY'],
    ['app.', 'BAD_KEY'],
    ['app.a b', 'BAD_KEY'],
    [`app.${'k'.repeat(65)}`, 'BAD_KEY'],
  ])('%s is refused %s', (name, refused) => {
    expect(parseFieldWords(name)).toEqual({ refused });
  });

  it('a key of 64 is accepted, `user` is a key nowhere, an item key may be `user`', () => {
    expect(parseFieldWords(`app.${'k'.repeat(64)}`)).toMatchObject({ key: 'k'.repeat(64) });
    expect(isValueKey('User')).toBe(false);
    expect(isItemKey('user')).toBe(true);
    expect(isItemKey('a.b')).toBe(false);
  });

  it('a bare field takes the stage default, else the conversation\'s, else channel', () => {
    expect(defaultWord('user', 'app')).toBe('user');
    expect(defaultWord(undefined, 'app')).toBe('app');
    expect(defaultWord('memory', 7, null)).toBe('channel');
    expect(parseFieldWords('age', defaultWord('channel.user'))).toEqual({ scope: 'CHANNEL', aboutPerson: true, key: 'age' });
  });

  it('only a field about a person has a setting, and its default is not shared', () => {
    expect(parseTurnField({ field: 'user.age' }, 'channel')).toMatchObject({ shared: false, store: 'single' });
    expect(parseTurnField({ field: 'user.age', shared: true }, 'channel')).toMatchObject({ shared: true });
    expect(parseTurnField({ field: 'user.age', shared: 'yes' }, 'channel')).toMatchObject({ shared: false });
    expect(parseTurnField({ field: 'app.plan', shared: true }, 'channel')).toMatchObject({ shared: false });
    expect(parseTurnField({ field: 'channel.items', store: 'list' }, 'channel')).toMatchObject({ store: 'list' });
    expect(parseTurnField({ field: 'channel.notes', store: 'log' }, 'channel')).toMatchObject({ store: 'log' });
    expect(parseTurnField({ field: 'channel.x', store: 'table' }, 'channel')).toMatchObject({ store: 'single' });
  });
});

describe('#6332 A2 the model\'s answer', () => {
  it('with several people a value about a person must name one; with one it need not', () => {
    const age = field('user.age');
    expect(readFieldAnswer(age, 30, true)).toEqual({ refused: 'PERSON_NOT_NAMED' });
    expect(readFieldAnswer(age, { person: '@ana', value: 30 }, true)).toEqual({ value: 30, person: '@ana', item: null });
    expect(readFieldAnswer(age, 30, false)).toEqual({ value: 30, person: null, item: null });
  });

  it('an object with other keys is the value itself, not a wrapper', () => {
    const topic = field('channel.topic');
    expect(readFieldAnswer(topic, { value: 1, person: '@x' }, true)).toEqual({ value: 1, person: null, item: null });
    expect(readFieldAnswer(topic, { value: 1, extra: 2 }, true)).toEqual({ value: { value: 1, extra: 2 }, person: null, item: null });
  });

  it('a list answer carries its item; any other store ignores one', () => {
    const items = field('channel.items', { store: 'list' });
    expect(readFieldAnswer(items, { item: 'new', value: 'x' }, false)).toEqual({ value: 'x', person: null, item: 'new' });
    expect(readFieldAnswer(field('channel.topic'), { item: 'new', value: 'x' }, false)).toEqual({ value: 'x', person: null, item: null });
  });

  it('the tool shows whom to name only when there is someone to choose, and a list\'s keys plus "new"', () => {
    const age = field('user.age');
    expect(fieldToolProperty(age, { handles: null, itemKeys: [] })).toEqual({ type: 'string', description: 'user.age' });
    const named = fieldToolProperty(age, { handles: ['ana', 'ben'], itemKeys: [] }) as { properties: { person: { enum: string[] } }; required: string[] };
    expect(named.properties.person.enum).toEqual(['ana', 'ben']);
    expect(named.required).toEqual(['value', 'person']);
    const list = fieldToolProperty(field('channel.items', { store: 'list' }), { handles: ['ana'], itemKeys: ['a', 'b'] }) as { properties: Record<string, { enum?: string[] }> };
    expect(list.properties.item.enum).toEqual(['a', 'b', 'new']);
    expect(list.properties.person).toBeUndefined();
  });
});

describe('#6332 A2 item keys and sizes', () => {
  it('a new item\'s key is its title\'s slug, numbered when taken, and random in an encrypted memory', () => {
    expect(newItemKey('Paris trip!', false, new Set(), () => 'r')).toBe('paris-trip');
    expect(newItemKey({ title: 'Paris trip' }, false, new Set(['paris-trip']), () => 'r')).toBe('paris-trip-2');
    expect(newItemKey('Paris trip', true, new Set(), () => 'abc123')).toBe('iabc123');
    expect(newItemKey(42, false, new Set(), () => 'xyz')).toBe('ixyz');
    expect(newItemKey('!!!', false, new Set(), () => 'xyz')).toBe('ixyz');
  });

  it('the active item\'s name, unless it would be too long', () => {
    expect(activeItemKey('items')).toBe('active_items');
    expect(activeItemKey('k'.repeat(60))).toBeNull();
  });

  it('size is the UTF-8 JSON', () => {
    expect(valueBytes('é')).toBe(4);
    expect(valueBytes({ a: 1 })).toBe(7);
  });
});

describe('#6332 A2 the log codec', () => {
  const at = '2026-12-30T00:00:00.000Z';

  it('appends with numbers from log_next_seq and never reuses one', () => {
    let { log, logNextSeq } = emptyLog();
    ({ value: log, logNextSeq } = appendLogEntries(log, logNextSeq, [{ at, value: 'a' }, { at, value: 'b' }, { at, value: 'c' }]));
    expect(log.entries.map(e => e.seq)).toEqual([1, 2, 3]);
    const without2 = parseLogValue({ entries: log.entries.filter(e => e.seq !== 2) }, logNextSeq);
    const after = appendLogEntries(without2, logNextSeq, [{ at, value: 'd' }]);
    expect(after.value.entries.map(e => e.seq)).toEqual([1, 3, 4]);
    expect(after.logNextSeq).toBe(5);
    expect(lastLogEntry(after.value)?.value).toBe('d');
    expect(lastLogEntry(emptyLog().log)).toBeNull();
  });

  it.each([
    ['not an object', [], 9],
    ['an extra key', { entries: [], v: 1 }, 9],
    ['an entry with an extra key', { entries: [{ seq: 1, at, value: 1, x: 1 }] }, 9],
    ['seq not ascending', { entries: [{ seq: 2, at, value: 1 }, { seq: 2, at, value: 1 }] }, 9],
    ['seq not below log_next_seq', { entries: [{ seq: 3, at, value: 1 }] }, 3],
    ['at not ISO UTC with ms', { entries: [{ seq: 1, at: '2026-12-30T00:00:00Z', value: 1 }] }, 9],
  ])('refuses %s', (_what, stored, next) => {
    expect(() => parseLogValue(stored, next)).toThrow(LogValueMalformed);
  });

  it('refuses an appended entry whose time is not ISO UTC', () => {
    expect(() => appendLogEntries(emptyLog().log, 1, [{ at: 'yesterday', value: 1 }])).toThrow(LogValueMalformed);
  });
});

describe('#6332 A2 BLIND F6 on #9482: a tool schema the model can be given', () => {
  it('no handle to offer leaves the person out, never an empty enum', () => {
    const field = parseTurnField({ field: 'user.age' }, 'channel');
    if ('refused' in field) throw new Error('user.age parses');
    expect(fieldToolProperty(field, { handles: [], itemKeys: [] })).toEqual({ type: field.valueType, description: field.description });
    expect(JSON.stringify(fieldToolProperty(field, { handles: ['ana'], itemKeys: [] }))).toContain('"enum":["ana"]');
  });
});
