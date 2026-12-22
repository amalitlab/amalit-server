/**
 * #7894: a published GraphQL description states behaviour and may cite a spec URN or an issue number. It names no person, no ruling
 * label and no question code: the rationale lives in the spec and the issue. Clients and the published reference show a
 * description verbatim.
 *
 * The guard reads the PARSED descriptions of the built schema (types, fields, input fields, arguments, enum values), the text a
 * client sees through introspection. It does not read `#` comments (never published) or the source file by line.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema, isInputObjectType, isInterfaceType, isObjectType, type GraphQLNamedType, type GraphQLSchema } from 'graphql';
import { typeDefs } from './typeDefs.js';

/** What a published description may not contain, each with its reason. */
export const FORBIDDEN: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  { name: 'a person', pattern: /\bHolger\b/ },
  { name: 'a ruling label (R1, ruling A, ruling (a), option A)', pattern: /\bR[1-9]\b|\b[Rr]ulings? \(?[A-Za-z]\)?(?![A-Za-z])|\boption [A-Z]\b/ },
  { name: 'a ruling label (Ruling DY-5, ruling 0109 A)', pattern: /\bRuling [A-Z]{2}-\d|\b[Rr]uling \d{4} [A-Z]\b/ },
  { name: 'a question code (QEG, QPX, Q1)', pattern: /\bQ(?:[A-Z]{1,3}|\d)\b/ },
];

/**
 * The Question feature documents its own code format (`QA`, `QB`, a log prefix). Those are the product's vocabulary, not an
 * internal question code, so these coordinates may show the form. Nothing else may.
 */
export const QUESTION_FEATURE_COORDINATES: ReadonlySet<string> = new Set([
  'Question.code',
  'QuestionLog.prefix',
  'Query.question',
  'Mutation.askQuestion',
]);

/** Every published description of the schema, with the coordinate a reader looks it up by. */
export function publishedDescriptions(schema: GraphQLSchema): Array<{ coordinate: string; text: string }> {
  const out: Array<{ coordinate: string; text: string }> = [];
  const add = (coordinate: string, text: string | null | undefined) => {
    if (text) out.push({ coordinate, text });
  };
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

/** The coordinates whose description breaks a rule, each with the rule it breaks. */
export function offendingDescriptions(schema: GraphQLSchema): string[] {
  const found: string[] = [];
  for (const { coordinate, text } of publishedDescriptions(schema)) {
    for (const rule of FORBIDDEN) {
      if (rule.name.startsWith('a question code') && QUESTION_FEATURE_COORDINATES.has(coordinate)) continue;
      const hit = rule.pattern.exec(text);
      if (hit) found.push(`${coordinate}: ${rule.name}, "${hit[0]}"`);
    }
  }
  return found;
}

describe('#7894 published GraphQL descriptions', () => {
  it('name no person, ruling label or question code (the offending coordinate is in the failure)', () => {
    expect(offendingDescriptions(buildSchema(typeDefs))).toEqual([]);
  });

  it('pin: a description that names a person, a ruling label or a question code is reported at its coordinate', () => {
    const bad = buildSchema(`
      type Query {
        """#1 (Holger, 2026-12-08, QEG A): a field."""
        a(
          """Per ruling A, Q1."""
          x: Int
        ): Int
      }
      """Holger R5: a type."""
      type T { b: Int }
      enum E {
        """Ruling DY-5: a value."""
        V
      }
      input I {
        """The ruling 0109 A answer."""
        f: Int
      }
    `);
    const found = offendingDescriptions(bad);
    for (const coordinate of ['Query.a:', 'Query.a(x):', 'T:', 'E.V:', 'I.f:']) {
      expect(found.some((line) => line.startsWith(coordinate)), `${coordinate} in ${JSON.stringify(found)}`).toBe(true);
    }
  });

  it('pin: the Question feature may show its own code format, and only the listed coordinates may', () => {
    const sdl = (field: string) => buildSchema(`type Query { """Codes run QA, QB, …""" ${field}: Int }`);
    expect(offendingDescriptions(sdl('question'))).toEqual([]);
    expect(offendingDescriptions(sdl('other'))).toHaveLength(1);
  });
});
