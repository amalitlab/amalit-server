/** hadron-server#7162 — the schema-root guard of `rootFieldNames` (the request line names only fields the schema has). */
import { describe, expect, it } from 'vitest';
import { buildSchema, parse, type OperationDefinitionNode } from 'graphql';
import { newWorkScope, runInWorkScope } from '../../../shared/lib/telemetry/workScope.js';
import { operationWorkName, requestTelemetryPlugin, rootFieldNames } from './requestTelemetryPlugin.js';

const schema = buildSchema('type Query { memory: String, nodes: String } type Mutation { createNode: String }');

function parsed(source: string) {
  const document = parse(source);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition')!;
  return { document, operation };
}

function names(source: string, against = schema): string[] {
  const { document, operation } = parsed(source);
  return rootFieldNames(operation, document, against);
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

describe('#7324 the operation kinds a request line can meet', () => {
  it('names a subscription by the Subscription root', () => {
    const withSubscription = buildSchema('type Query { memory: String } type Subscription { nodeChanged: String }');
    const { document, operation } = parsed('subscription { nodeChanged mk7324unknown }');
    expect(operationWorkName(operation, document, withSubscription)).toBe('subscription nodeChanged');
  });

  it('names no field of an operation whose root type the schema lacks', () => {
    const queryOnly = buildSchema('type Query { memory: String }');
    expect(names('mutation { memory mk7324unknown }', queryOnly)).toEqual([]);
    expect(names('subscription { memory }', queryOnly)).toEqual([]);
  });

  it('leaves the request unnamed when Apollo resolved no operation', async () => {
    const hooks = await requestTelemetryPlugin.requestDidStart!({} as never);
    const scope = newWorkScope('graphql');
    await runInWorkScope(scope, async () => {
      await (hooks as { didResolveOperation: (ctx: unknown) => Promise<void> })
        .didResolveOperation({ operation: undefined, document: parse('query A { memory }'), schema });
    });
    expect(scope.name).toBeNull();
  });
});
