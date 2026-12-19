/** hadron-server#7162 — the schema-root guard of `rootFieldNames` (the request line names only fields the schema has). */
import { describe, expect, it } from 'vitest';
import { buildSchema, parse, type OperationDefinitionNode } from 'graphql';
import { rootFieldNames } from './requestTelemetryPlugin.js';

const schema = buildSchema('type Query { memory: String, nodes: String } type Mutation { createNode: String }');

function names(source: string, operation = 0): string[] {
  const document = parse(source);
  const operations = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition');
  return rootFieldNames(operations[operation], document, schema);
}

describe('#7162 rootFieldNames names only what the schema root has', () => {
  it('leaves out a root field the schema does not have, and a client-chosen name that matches a prototype key', () => {
    // Validation refuses such a document before the plugin sees it, so the guard cannot be reached through a request:
    // only a direct call pins it. Without it a client's own text would reach the line.
    expect(names('{ memory mk7162unknown nodes constructor toString }')).toEqual(['memory', 'nodes']);
    expect(names('mutation { mk7162unknown createNode }')).toEqual(['createNode']);
  });

  it('keeps the meta fields, once each, and reads through fragments and inline fragments', () => {
    expect(names('{ __typename memory __typename ...F ... on Query { nodes } } fragment F on Query { memory mk7162unknown }')).toEqual(['__typename', 'memory', 'nodes']);
  });
});
