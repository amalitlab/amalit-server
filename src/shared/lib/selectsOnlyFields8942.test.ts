/**
 * amalit-server#8942 — `selectsOnlyFields`: does the selection ask for nothing but the allowed fields? A YES lets `node(ref:)`
 * read a narrow row, so every doubt has to answer NO.
 */
import { describe, expect, it } from 'vitest';
import { parse, type FieldNode, type FragmentDefinitionNode, type GraphQLResolveInfo, type OperationDefinitionNode } from 'graphql';
import { selectsOnlyFields } from './selectsField.js';

const LIGHT = new Set(['id', 'name', 'nodeType', 'abstract', '__typename']);

/** The `info` of the operation's first field, with the document's fragments. */
function infoOf(source: string, dropFragment?: string): GraphQLResolveInfo {
  const document = parse(source);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition')!;
  const fragments = Object.fromEntries(document.definitions
    .filter((d): d is FragmentDefinitionNode => d.kind === 'FragmentDefinition' && d.name.value !== dropFragment)
    .map((d) => [d.name.value, d]));
  return { fieldNodes: [operation.selectionSet.selections[0] as FieldNode], fragments } as unknown as GraphQLResolveInfo;
}

describe('#8942 selectsOnlyFields', () => {
  it('YES for a selection of allowed fields only, aliased ones and __typename included', () => {
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id name nodeType abstract } }'), LIGHT)).toBe(true);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { __typename title: name kind: nodeType } }'), LIGHT)).toBe(true);
  });

  it('NO for any field outside the set, at the top or reached by an alias', () => {
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id name content } }'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id name: content } }'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id outgoingEdges { id } } }'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id data } }'), LIGHT)).toBe(false);
  });

  it('NO for an allowed name that has a selection below it', () => {
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id name { first } } }'), LIGHT)).toBe(false);
  });

  it('follows inline and named fragments, nested and repeated, and judges every field in them', () => {
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { ... on Node { id ...F } ...F } } fragment F on Node { name abstract }'), LIGHT)).toBe(true);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id ...F } } fragment F on Node { name ...G } fragment G on Node { content }'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { ... on Node { content } } }'), LIGHT)).toBe(false);
  });

  it('every doubt is a NO: no info, no selection set, an unknown fragment, a skipped field outside the set', () => {
    expect(selectsOnlyFields(undefined, LIGHT)).toBe(false);
    expect(selectsOnlyFields(null, LIGHT)).toBe(false);
    expect(selectsOnlyFields({ fieldNodes: [] } as unknown as GraphQLResolveInfo, LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node }'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id ...F } } fragment F on Node { name }', 'F'), LIGHT)).toBe(false);
    expect(selectsOnlyFields(infoOf('{ node(ref: "x") { id content @skip(if: true) } }'), LIGHT)).toBe(false);
  });
});
