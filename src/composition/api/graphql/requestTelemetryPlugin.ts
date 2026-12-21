/**
 * hadron-server#7097 — names a GraphQL request's work scope (src/shared/lib/telemetry/workScope.ts) and records its
 * outcome, for the one request line written when the response closes (requestLine.ts).
 *
 * The name is the operation type and the root fields of the operation Apollo resolved, taken from the SCHEMA's root
 * type: never the client's operation name or an alias, both of which a client chooses and can fill with anything. It is
 * set once the document has validated, so every field named exists. A request that never got that far (a parse or
 * validation failure) stays unnamed and its line says `unresolved`.
 *
 * The outcome is `ok`, or the `extensions.code` of the first error when it is a stable code (an error without one is
 * `ERROR`), read from the response as formatError left it. The context builder's own refusals do not reach a plugin; the mount records their code itself.
 */
import type { ApolloServerPlugin } from '@apollo/server';
import { Kind, type DocumentNode, type GraphQLSchema, type OperationDefinitionNode, type SelectionSetNode } from 'graphql';
import { nameWork, setWorkOutcome } from '../../../shared/lib/telemetry/workScope.js';
import { stableCode } from '../../../shared/lib/telemetry/requestLine.js';

/** How many root fields a name lists before it says how many more there were. */
const MAX_NAMED_FIELDS = 8;
const META_FIELDS: ReadonlySet<string> = new Set(['__typename', '__schema', '__type']);

/** The root fields an operation selects, in order and once each, through inline fragments and fragment spreads. */
export function rootFieldNames(operation: OperationDefinitionNode, document: DocumentNode, schema: GraphQLSchema): string[] {
  const root = schema.getRootType(operation.operation);
  const known = root ? root.getFields() : {};
  const fragments = new Map(document.definitions.flatMap((d) => d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d] as const] : []));
  const names: string[] = [];
  const seenFragments = new Set<string>();
  const walk = (set: SelectionSetNode) => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if ((Object.hasOwn(known, name) || META_FIELDS.has(name)) && !names.includes(name)) names.push(name);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        walk(selection.selectionSet);
      } else if (selection.kind === Kind.FRAGMENT_SPREAD && !seenFragments.has(selection.name.value)) {
        seenFragments.add(selection.name.value);
        const fragment = fragments.get(selection.name.value);
        if (fragment) walk(fragment.selectionSet);
      }
    }
  };
  walk(operation.selectionSet);
  return names;
}

/** `query memory,nodes`, with at most {@link MAX_NAMED_FIELDS} fields named. */
export function operationWorkName(operation: OperationDefinitionNode, document: DocumentNode, schema: GraphQLSchema): string {
  const fields = rootFieldNames(operation, document, schema);
  const shown = fields.slice(0, MAX_NAMED_FIELDS).join(',');
  const more = fields.length > MAX_NAMED_FIELDS ? `,+${fields.length - MAX_NAMED_FIELDS}` : '';
  return `${operation.operation} ${shown}${more}`;
}

/** The outcome an error list stands for: the first error's stable code, or `ERROR`. */
export function outcomeOfErrors(errors: ReadonlyArray<{ extensions?: Record<string, unknown> }>): string {
  return stableCode(errors[0]?.extensions?.code) ?? 'ERROR';
}

export const requestTelemetryPlugin: ApolloServerPlugin = {
  async requestDidStart() {
    return {
      async didResolveOperation({ operation, document, schema }) {
        if (operation) nameWork(operationWorkName(operation, document, schema), operation.operation);
      },
      // The errors as the client reads them, after formatError has given each typed error its stable code.
      async willSendResponse({ response }) {
        const errors = response.body.kind === 'single' ? response.body.singleResult.errors : undefined;
        setWorkOutcome(errors && errors.length > 0 ? outcomeOfErrors(errors) : 'ok');
      },
    };
  },
};
