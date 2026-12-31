/**
 * amalit-server#9650: `RENAME_ON_HOME_SERVER` carries `extensions.homeServerState` in LOWERCASE on purpose (a deployed wire value a client
 * may match on), beside the uppercase `RenameServerState` enum on `RenameServer.state`. The choice is written down where a reader meets
 * either spelling, and the wire value is pinned so a remap to the enum's words cannot happen by accident.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse, type ObjectTypeDefinitionNode } from 'graphql';
import { RenameNotOnHolder } from '../../auth/lib/registry/renameRefusals.js';
import { authTypeDefs as typeDefs } from '../../auth/api/graphql/schema/typeDefs.js';

const STATES = ['joined', 'suspended', 'revoked', 'unknown'] as const;

describe('RENAME_ON_HOME_SERVER homeServerState (#9650)', () => {
  it.each(STATES)('answers %s in lowercase, never the enum word', (state) => {
    const err = new RenameNotOnHolder({ id: 'us', url: null, state });
    expect(err.extensions).toMatchObject({ code: 'RENAME_ON_HOME_SERVER', homeServer: 'us', homeServerState: state });
    expect(err.extensions.homeServerState).not.toBe(state.toUpperCase());
  });

  it('RenameServer says in the schema that the error extension is lowercase on purpose', () => {
    const node = parse(typeDefs).definitions.find((d) => d.kind === 'ObjectTypeDefinition' && d.name.value === 'RenameServer') as ObjectTypeDefinitionNode;
    const description = node.description?.value ?? '';
    for (const word of ['RENAME_ON_HOME_SERVER', 'homeServerState', 'lowercase', 'joined', 'suspended', 'revoked', 'unknown']) expect(description).toContain(word);
  });

  it('renameRefusals.ts says it where the extension is built', () => {
    const source = readFileSync(new URL('../../auth/lib/registry/renameRefusals.ts', import.meta.url), 'utf8');
    const at = source.indexOf('homeServerState: holder.state');
    expect(at).toBeGreaterThan(0);
    const around = source.slice(Math.max(0, at - 1800), at);
    expect(around).toMatch(/lowercase on purpose/);
  });
});
