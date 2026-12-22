/**
 * #7742 item 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:02, QUU `refuse`, #7736): the two texts that tell a caller which words an
 * `act.described` grant may carry (the GraphQL `CreateGrantInput.values` and the MCP `hadron_create_grant` `values`) name exactly what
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
  return field.description?.value ?? '';
}
const mcpValues = (): string => SHAPE_CREATE_GRANT.values.description ?? '';

const NAMED = ['control character but a line feed', 'lone surrogate', 'U+2028', 'U+2029', 'U+FFF9', 'U+FFFB', 'default-ignorable', 'private-use', 'unassigned'];

describe('#7742 item 3: the act.described words text names exactly what isActText refuses', () => {
  it.each([['GraphQL CreateGrantInput.values', sdlValues], ['MCP hadron_create_grant values', mcpValues]] as const)('%s', (_name, read) => {
    const text = read();
    for (const named of NAMED) expect(text, named).toContain(named);
    expect(text).not.toContain('no invisible or direction-changing character');
    expect(text).toContain(ACT_TEXT_REFUSED_WORDS);
  });

  it('each group the text names is refused by isActText, and the characters next to each group are admitted', () => {
    const at = (cp: number): string => `a${String.fromCodePoint(cp)}b`;
    const label = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    // Refused: a control but LF (NUL, TAB, CR, DEL, C1), a lone surrogate (both halves), the separators, the annotation marks,
    // default-ignorable characters, private use (BMP end, first and last of a supplementary plane), unassigned and noncharacters.
    for (const cp of [0x00, 0x09, 0x0d, 0x7f, 0x85, 0xd800, 0xdfff, 0x2028, 0x2029, 0xfff9, 0xfffa, 0xfffb, 0x200b, 0x202e, 0xe000, 0xf8ff, 0xf0000, 0x10fffd, 0x0378, 0xfdd0, 0xffff]) {
      expect(isActText(at(cp)), label(cp)).toBe(false);
    }
    // Admitted: LF, the neighbours of the refused ranges (U+2027, U+FFFC, U+FFFD, U+E0FFF is unassigned so not listed), a no-break
    // space (shown as an escape, not refused), ordinary words, an emoji and a valid astral character.
    for (const cp of [0x0a, 0x20, 0x2027, 0xfffc, 0xfffd, 0x00a0, 0x00e9, 0x1f600, 0x20000]) {
      expect(isActText(at(cp)), label(cp)).toBe(true);
    }
  });
});
