/**
 * #7894: a published GraphQL description states behaviour and may cite a spec URN or an issue number. It names no person, no
 * ruling or decision label and no question code: the rationale lives in the spec and the issue. Clients and the published
 * reference show a description verbatim.
 *
 * The guard reads the PARSED descriptions of the built schema (the schema, types, fields, input fields, arguments, enum values,
 * directives and their arguments), the text a client sees through introspection. It does not read `#` comments (never
 * published) or the source file by line.
 *
 * What stays: issue numbers (`#3765`), spec URNs and citations (`cor:acl:140:05`), `spec 049`, and the Question feature's own code
 * format on the coordinates listed in QUESTION_FEATURE_CODES. A person is found by a name list: add a name here when a
 * person's name could reach a description.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema, isInputObjectType, isInterfaceType, isObjectType, type GraphQLNamedType, type GraphQLSchema } from 'graphql';
import { typeDefs } from './typeDefs.js';

/** What a published description may not contain, each rule named so a failure says which one. */
const FORBIDDEN: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  { name: 'a person', pattern: /\bHolger\b/ },
  { name: 'a ruling label', pattern: /\bR\d+\b|\b[Rr]ulings? [0-9]|\bruling [A-D]\b|\bruling \([a-d]\)|\bRuling [A-Z]{2}-\d|\b[Oo]ption [A-D]\b/ },
  { name: 'a decision label', pattern: /\bD-\d{4}-\d{2}-\d{2}|\bV\d{2}\b|\b[Dd]ecisions? [A-Z]\d/ },
  { name: 'a question code', pattern: /\bQ(?!R\b)[A-Z]{1,3}\d*\b|\bQ\d\b/ },
];

/**
 * The Question feature documents its own code format, so these coordinates may show these tokens and no other. Each entry must
 * still be needed: a test fails when the description no longer shows the token (a stale exemption hides a future leak).
 */
const QUESTION_FEATURE_CODES: Readonly<Record<string, readonly string[]>> = {
  'Question.code': ['QA', 'QB'],
  'QuestionLog.prefix': ['QA', 'QB'],
  'Query.question': ['QA'],
  'Mutation.askQuestion': ['QA', 'QB'],
};

/** Every published description of the schema, with the coordinate a reader looks it up by. */
function publishedDescriptions(schema: GraphQLSchema): Array<{ coordinate: string; text: string }> {
  const out: Array<{ coordinate: string; text: string }> = [];
  const add = (coordinate: string, text: string | null | undefined) => {
    if (text) out.push({ coordinate, text });
  };
  add('schema', schema.description);
  for (const directive of schema.getDirectives()) {
    add(`@${directive.name}`, directive.description);
    for (const arg of directive.args) add(`@${directive.name}(${arg.name})`, arg.description);
  }
  for (const type of Object.values(schema.getTypeMap()) as GraphQLNamedType[]) {
    if (type.name.startsWith('__')) continue;
    add(type.name, type.description);
    if (isObjectType(type) || isInterfaceType(type) || isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) {
        add(`${type.name}.${field.name}`, field.description);
        for (const arg of 'args' in field ? field.args : []) add(`${type.name}.${field.name}(${arg.name})`, arg.description);
      }
    }
    if ('getValues' in type) for (const value of type.getValues()) add(`${type.name}.${value.name}`, value.description);
  }
  return out;
}

/** One line per broken rule: `coordinate: rule, "match"`. */
function offendingDescriptions(schema: GraphQLSchema): string[] {
  const found: string[] = [];
  for (const { coordinate, text } of publishedDescriptions(schema)) {
    for (const rule of FORBIDDEN) {
      for (const hit of text.matchAll(new RegExp(rule.pattern.source, 'g'))) {
        if (rule.name === 'a question code' && QUESTION_FEATURE_CODES[coordinate]?.includes(hit[0])) continue;
        found.push(`${coordinate}: ${rule.name}, "${hit[0]}"`);
      }
    }
  }
  return found;
}

const sdlWith = (description: string, coordinate = 'a') =>
  buildSchema(`type Query { """${description}""" ${coordinate}: Int }`);

describe('#7894 published GraphQL descriptions', () => {
  const schema = buildSchema(typeDefs);

  it('name no person, ruling or decision label or question code (the offending coordinate is in the failure)', () => {
    expect(offendingDescriptions(schema)).toEqual([]);
  });

  it('keep each Question-feature exemption needed, on a coordinate that exists', () => {
    const texts = new Map(publishedDescriptions(schema).map((d) => [d.coordinate, d.text]));
    for (const [coordinate, tokens] of Object.entries(QUESTION_FEATURE_CODES)) {
      for (const token of tokens) expect(texts.get(coordinate) ?? '', `${coordinate} shows ${token}`).toMatch(new RegExp(`\\b${token}\\b`));
    }
  });

  // One pin per rule, each asserting its OWN rule fires, so deleting a rule turns exactly its pin red.
  it.each([
    ['a person', 'Holger said so.'],
    ['a ruling label', 'Per R5.'],
    ['a ruling label', 'Per R211 here.'],
    ['a ruling label', 'Holds (ruling 0109).'],
    ['a ruling label', 'Holds under rulings 0210/0211.'],
    ['a ruling label', 'As ruling A says.'],
    ['a ruling label', 'As ruling (a) says.'],
    ['a ruling label', 'Ruling DY-5: days.'],
    ['a ruling label', 'Typed so (option A).'],
    ['a decision label', 'Scope (D-2026-09-13-004).'],
    ['a decision label', 'Cited as V56.'],
    ['a decision label', 'A typed launcher profile (decision G1).'],
    ['a decision label', 'Decision G1 settles it.'],
    ['a decision label', 'Settled by decisions G1 and G2.'],
    ['a question code', 'Answered (QEG).'],
    ['a question code', 'Answered QPX.'],
    ['a question code', 'Answered Q1.'],
    ['a question code', 'The code QA3.'],
  ])('pin: %s is reported by its own rule in %j', (rule, text) => {
    const found = offendingDescriptions(sdlWith(text));
    expect(found.some((line) => line.startsWith('Query.a:') && line.includes(rule)), JSON.stringify(found)).toBe(true);
  });

  it('pin: a type, argument, input field, enum value and directive description is reported at its own coordinate', () => {
    const bad = buildSchema(`
      directive @d("""Holger R5.""" x: Int) on FIELD
      type Query { a("""Per ruling A.""" x: Int): Int }
      """Holger R5: a type."""
      type T { b: Int }
      enum E { """Ruling DY-5: a value.""" V }
      input I { """The ruling 0109 answer.""" f: Int }
    `);
    const found = offendingDescriptions(bad);
    for (const coordinate of ['@d(x):', 'Query.a(x):', 'T:', 'E.V:', 'I.f:']) {
      expect(found.some((line) => line.startsWith(coordinate)), `${coordinate} in ${JSON.stringify(found)}`).toBe(true);
    }
  });

  it('pin: wording that is not a label passes', () => {
    for (const ok of ['A ruling a client may rely on.', 'Rely on a ruling only while it is DECIDED.', 'Scan the QR code.', 'Retry follows the decision to retry.', 'Pick decision A or B.', 'A Decision to retry.', 'See #3765 and cor:acl:140:05 and spec 049.']) {
      expect(offendingDescriptions(sdlWith(ok)), ok).toEqual([]);
    }
  });

  it('pin: the Question exemption covers its listed tokens on its listed coordinates only', () => {
    const q = (coordinate: string, text: string) => offendingDescriptions(sdlWith(text, coordinate));
    expect(q('question', 'Codes run QA.')).toEqual([]);
    expect(q('question', 'Codes run QA, QB.')).toHaveLength(1);
    expect(q('other', 'Codes run QA.')).toHaveLength(1);
  });
});
