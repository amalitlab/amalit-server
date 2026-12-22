/**
 * #7742 item 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:02, QUU `refuse`, #7736): the two texts that tell a caller which words an
 * `act.described` grant may carry (the GraphQL `CreateGrantInput.values` and the MCP `amalit_create_grant` `values`) name exactly what
 * `isActText` refuses, and never the bare "no invisible character": some characters that can show nothing are admitted and shown to
 * the signer as escapes. Both texts are built from the one sentence `ACT_TEXT_REFUSED_WORDS`, so they cannot drift apart.
 */
import { describe, expect, it } from 'vitest';
import { parse } from 'graphql';
import type { InputObjectTypeDefinitionNode } from 'graphql';
import { typeDefs } from './typeDefs.js';
import { SHAPE_CREATE_GRANT } from '../../../../modules/platform/mcp/grantTools.js';
import { ACT_TEXT_REFUSED_WORDS, isActText } from '../../../../modules/platform/lib/grants/actText.js';

function sdlValues(): string {
  const input = parse(typeDefs).definitions.find(
    (n): n is InputObjectTypeDefinitionNode => n.kind === 'InputObjectTypeDefinition' && n.name.value === 'CreateGrantInput',
  );
  const field = input?.fields?.find((f) => f.name.value === 'values');
  if (!field) throw new Error('Missing CreateGrantInput.values');
  return (field.description?.value ?? '').replace(/\s+/g, ' ');
}
const mcpValues = (): string => (SHAPE_CREATE_GRANT.values as unknown as { description?: string }).description ?? '';

const NAMED = ['control character but a line feed', 'lone surrogate', 'U+2028', 'U+2029', 'U+FFF9', 'U+FFFB', 'default-ignorable', 'private-use', 'unassigned'];

describe('#7742 item 3: the act.described words text names exactly what isActText refuses', () => {
  it.each([['GraphQL CreateGrantInput.values', sdlValues], ['MCP amalit_create_grant values', mcpValues]] as const)('%s', (_label, read) => {
    const text = read();
    for (const named of NAMED) expect(text, named).toContain(named);
    expect(text).not.toContain('no invisible or direction-changing character');
    expect(text).toContain(ACT_TEXT_REFUSED_WORDS);
  });

  it('each group the text names is in fact refused by isActText, and an ordinary character is not', () => {
    for (const refused of ['\u0001', '\ud800', '\u2028', '\u2029', '\ufff9', '\ufffb', '\u200b', '\ue000', '\u0378']) {
      expect(isActText(`a${refused}b`), `U+${refused.charCodeAt(0).toString(16)}`).toBe(false);
    }
    expect(isActText('a\nb')).toBe(true);
  });
});
