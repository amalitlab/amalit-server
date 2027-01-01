/**
 * #9341 (S5 of #2213): the two page siblings that sit behind a switch go with their types. `secretChangeRequestsPage` is a
 * signing-switch field (absent where signing is off) and `myPasskeysPage` a registration-switch field (present only while
 * registration is on). The pruning is by return type, so the page types must be in the switch sets: this pins it per switch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, validateSchema } from 'graphql';
import { deploymentSchema } from './deploymentSchema.js';

afterEach(() => vi.unstubAllEnvs());

const build = (signing: string, registration: string) => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', signing);
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', registration);
  const surface = deploymentSchema();
  const schema = buildSchema(surface.typeDefs);
  expect(validateSchema(schema)).toEqual([]);
  return { surface, query: schema.getQueryType()!.getFields(), schema };
};

describe('#9341 the switch-gated page fields', () => {
  it('signing off: secretChangeRequestsPage, its type and its resolver are gone, and the schema still validates', () => {
    const { surface, query, schema } = build('false', 'true');
    expect(query).not.toHaveProperty('secretChangeRequestsPage');
    expect(schema.getType('SecretChangeRequestsPage')).toBeUndefined();
    expect(surface.resolvers.Query).not.toHaveProperty('secretChangeRequestsPage');
  });

  it('signing on: secretChangeRequestsPage is served', () => {
    const { surface, query } = build('true', 'false');
    expect(query).toHaveProperty('secretChangeRequestsPage');
    expect(surface.resolvers.Query).toHaveProperty('secretChangeRequestsPage');
  });

  it('registration off (signing on): myPasskeysPage, its type and its resolver are gone, and the schema still validates', () => {
    const { surface, query, schema } = build('true', 'false');
    expect(query).not.toHaveProperty('myPasskeysPage');
    expect(schema.getType('PasskeyCredentialPage')).toBeUndefined();
    expect(surface.resolvers.Query).not.toHaveProperty('myPasskeysPage');
  });

  it('registration on: myPasskeysPage is served', () => {
    const { surface, query } = build('true', 'true');
    expect(query).toHaveProperty('myPasskeysPage');
    expect(surface.resolvers.Query).toHaveProperty('myPasskeysPage');
  });
});
