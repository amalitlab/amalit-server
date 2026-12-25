/**
 * hadron-server#4574 — App role removal, stage 2 (red-first pins).
 *
 * After the 2026-12-21 notice period the App's own `role` leaves the SDL: sending the `role` argument to `createApp`,
 * `createAppWithGrantReport` or `updateApp` is refused as an unknown argument, and selecting `App.role` is refused as
 * an unknown field. The stored `apps.role` column stays until stage 3 (its own PR, after this deploys).
 */
import { describe, it, expect } from 'vitest';
import { buildSchema, parse, validate } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';

const schema = buildSchema(typeDefs);
const errorsOf = (query: string): string[] => validate(schema, parse(query)).map((e) => e.message);

describe('#4574 stage 2 — the App role is gone from the SDL', () => {
  it.each(['createApp', 'createAppWithGrantReport', 'updateApp'])('%s refuses the role argument as unknown', (name) => {
    const ref = name === 'updateApp' ? 'ref: "x"' : 'agentRef: "x", name: "n"';
    const errors = errorsOf(`mutation { ${name}(${ref}, role: READER) { id } }`);
    expect(errors).toContain(`Unknown argument "role" on field "Mutation.${name}".`);
  });

  it('App.role is refused as an unknown field', () => {
    expect(errorsOf('{ app(ref: "x") { id role } }')).toContain('Cannot query field "role" on type "App".');
  });

  it('the App type resolver no longer carries a role reader', () => {
    expect((resolvers.App as Record<string, unknown>).role).toBeUndefined();
  });
});
