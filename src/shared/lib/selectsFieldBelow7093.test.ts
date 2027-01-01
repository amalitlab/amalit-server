/**
 * #7093 — `selectsFieldBelow`: is a field of this name selected anywhere below the value a resolver returns? A NO lets the
 * resolver leave rows unloaded, so every doubt has to answer YES.
 */
import { describe, expect, it } from 'vitest';
import { parse, type FieldNode, type FragmentDefinitionNode, type GraphQLResolveInfo, type OperationDefinitionNode } from 'graphql';
import { selectsFieldBelow } from './selectsField.js';

/** The `info` of the operation's first field, with the document's fragments. */
function infoOf(source: string, dropFragment?: string): GraphQLResolveInfo {
  const document = parse(source);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition')!;
  const fragments = Object.fromEntries(document.definitions
    .filter((d): d is FragmentDefinitionNode => d.kind === 'FragmentDefinition' && d.name.value !== dropFragment)
    .map((d) => [d.name.value, d]));
  return { fieldNodes: [operation.selectionSet.selections[0] as FieldNode], fragments } as unknown as GraphQLResolveInfo;
}

describe('#7093 selectsFieldBelow', () => {
  it('finds the field at any depth, by its own name, and not a field that only starts with it', () => {
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { id outgoingEdges { id } } } } }'), 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { id links: outgoingEdges { id } } } } }'), 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(infoOf('{ findNodes { passages { node { memory { nodes { outgoingEdges { id } } } } } } }'), 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { id outgoingEdgesCount incomingEdges { id } } } } }'), 'outgoingEdges')).toBe(false);
    expect(selectsFieldBelow(infoOf('{ findNodes { total hits { node { id memory { id } } } } }'), 'outgoingEdges')).toBe(false);
    // An alias that merely spells the name selects another field.
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { outgoingEdges: name } } } }'), 'outgoingEdges')).toBe(false);
  });

  it('follows inline and named fragments, nested and repeated', () => {
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { ... on Node { ... { outgoingEdges { id } } } } } } }'), 'outgoingEdges')).toBe(true);
    const nested = '{ findNodes { hits { node { ...A ...A } } } } fragment A on Node { id ...B } fragment B on Node { outgoingEdges { id } }';
    expect(selectsFieldBelow(infoOf(nested), 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(infoOf(nested), 'incomingEdges')).toBe(false);
    // A fragment that spreads itself through another ends, with the answer of what it holds.
    const cycle = '{ findNodes { hits { node { ...A } } } } fragment A on Node { id ...B } fragment B on Node { name ...A }';
    expect(selectsFieldBelow(infoOf(cycle), 'outgoingEdges')).toBe(false);
  });

  it('answers yes when it cannot know: no selection at all, or a fragment it cannot resolve', () => {
    expect(selectsFieldBelow(undefined, 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(null, 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow({ fieldNodes: [] } as unknown as GraphQLResolveInfo, 'outgoingEdges')).toBe(true);
    // A field with no selection set, as selectsField answers it.
    expect(selectsFieldBelow(infoOf('{ serverTime }'), 'outgoingEdges')).toBe(true);
    // A directive is not read: a field that @include or @skip leaves out of the answer still counts as selected.
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { id outgoingEdges @include(if: false) { id } } } } }'), 'outgoingEdges')).toBe(true);
    expect(selectsFieldBelow(infoOf('{ findNodes { hits { node { id outgoingEdges @skip(if: true) { id } } } } }'), 'outgoingEdges')).toBe(true);
    const spread = '{ findNodes { hits { node { id ...Gone } } } } fragment Gone on Node { name }';
    expect(selectsFieldBelow(infoOf(spread), 'outgoingEdges')).toBe(false);
    expect(selectsFieldBelow(infoOf(spread, 'Gone'), 'outgoingEdges')).toBe(true);
  });
});
