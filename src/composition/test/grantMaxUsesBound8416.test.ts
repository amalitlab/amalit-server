/**
 * #8416 (follow-up of #8402, #8389): the bound on `maxUses` is stated in the three descriptions an agent reads before it asks (the MCP
 * `amalit_create_grant` shape, the run tool's schema, the SDL doc of `CreateGrantInput.maxUses`), in the figure and the refusal's own
 * words, so the limit is not learned only from the typed refusal. Description text only: no behaviour changes. Each assertion is red on
 * main, where the three say only "a positive integer" or "the most times" (the bound itself and its constant are what is new).
 * The refusal's own code and text are checked against the real writer in `server.createGrantMaxUses8389.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema, isInputObjectType } from 'graphql';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { SHAPE_CREATE_GRANT } from '../../modules/platform/mcp/grantTools.js';
import { amalitCreateGrant } from '../../modules/platform/lib/runner/tools/grantTools.js';
import { MAX_GRANT_USES, MAX_GRANT_USES_TEXT } from '../../modules/platform/lib/grants/create.js';

const flat = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ');
const maxUsesDoc = {
  sdl: () => {
    const type = buildSchema(typeDefs).getType('CreateGrantInput');
    if (!isInputObjectType(type)) throw new Error('CreateGrantInput is not an input type');
    return flat(type.getFields().maxUses!.description);
  },
  mcp: () => flat(SHAPE_CREATE_GRANT.maxUses.description),
  run: () => flat((amalitCreateGrant.inputSchema as { properties: Record<string, { description?: string }> }).properties.maxUses!.description),
};

describe('#8416 the maxUses bound is stated where an agent reads before it asks', () => {
  it('the bound is the Postgres Int ceiling, written with its thousands separators', () => {
    expect(MAX_GRANT_USES).toBe(2147483647);
    expect(MAX_GRANT_USES_TEXT).toBe('2,147,483,647');
  });

  it.each([['the MCP amalit_create_grant shape', 'mcp'], ['the run tool schema', 'run'], ['the CreateGrantInput.maxUses SDL doc', 'sdl']] as const)('%s names the bound and the refusal a larger count meets', (_, which) => {
    const text = maxUsesDoc[which]();
    expect(text).toContain('2,147,483,647');
    expect(text).toContain('GRANT_TERMS_INVALID / MAX_USES_TOO_LARGE');
    expect(text).toContain('a positive integer, at most 2,147,483,647 (');
  });
});
