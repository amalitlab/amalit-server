/**
 * #8530 (copy only): since #8430 (closes #8390; hrn:node:hadronmemory.com:specs:cor:acl:140:01) a repeat of a pending ask for the same holder,
 * action and values returns the EXISTING pending grant with its own terms and writes nothing. The three texts a caller reads (the GraphQL
 * `createGrant` description, the MCP `amalit_create_grant` description, the run tool's description) must say so, and no text may still say a
 * repeat makes a second pending row (the comment on the run tool did). The behaviour itself is pinned by resolvers.grantDuplicatePending8390.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'graphql';
import type { FieldDefinitionNode, InputObjectTypeDefinitionNode, ObjectTypeDefinitionNode } from 'graphql';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { registerGrantTools } from '../../modules/platform/mcp/grantTools.js';
import { amalitCreateGrant } from '../../modules/platform/lib/runner/tools/grantTools.js';

function sdlCreateGrant(): string {
  const mutation = parse(typeDefs).definitions.find(
    (n): n is ObjectTypeDefinitionNode => n.kind === 'ObjectTypeDefinition' && n.name.value === 'Mutation',
  );
  const field = mutation?.fields?.find((f: FieldDefinitionNode) => f.name.value === 'createGrant');
  if (!field) throw new Error('Missing Mutation.createGrant');
  return field.description?.value ?? '';
}

/** amalit-server#8554: the `CreateGrantInput` type text and its `appRef` text, read as the schema serves them. */
function sdlInputTexts(): Record<string, string> {
  const input = parse(typeDefs).definitions.find(
    (n): n is InputObjectTypeDefinitionNode => n.kind === 'InputObjectTypeDefinition' && n.name.value === 'CreateGrantInput',
  );
  if (!input) throw new Error('Missing CreateGrantInput');
  const appRef = input.fields?.find((f) => f.name.value === 'appRef');
  return { 'CreateGrantInput': input.description?.value ?? '', 'CreateGrantInput.appRef': appRef?.description?.value ?? '' };
}

function mcpCreateGrant(): string {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  try {
    let description = '';
    const server = { tool: (name: string, desc: string) => { if (name === 'amalit_create_grant') description = desc; } };
    registerGrantTools(server as never, { db: {} as never, auth: {} as never });
    return description;
  } finally {
    vi.unstubAllEnvs();
  }
}

// #8533 widened the wording: the GraphQL text now says "If a pending grant for the same App, holder, action and values already exists, ... returns that grant ... with its own terms".
const REPEAT = /(repeat[^.]*same holder|same (App, )?holder), action and values[^.]*(existing pending grant|already exists)[^.]*own terms/i;

describe('#8530: a repeat of a pending ask returns the existing grant, and the texts say so', () => {
  it.each([
    ['GraphQL Mutation.createGrant', sdlCreateGrant],
    ['MCP amalit_create_grant', mcpCreateGrant],
    ['run tool amalit_create_grant', () => amalitCreateGrant.description],
  ] as const)('%s', (_name, read) => {
    const text = read();
    expect(text.length).toBeGreaterThan(0);
    expect(text).toMatch(REPEAT);
  });

  it.each([
    ['the GraphQL text', sdlCreateGrant],
    ['the MCP text', mcpCreateGrant],
    ['the run tool text', () => amalitCreateGrant.description],
  ] as const)('%s does not say the grant is born or created pending without saying a repeat is the exception', (_name, read) => {
    const text = read();
    // "born/created pending" is true of a NEW grant only: where it appears the text names it as the new grant's state.
    for (const m of text.matchAll(/(born|created) pending/gi)) {
      const before = text.slice(Math.max(0, m.index! - 40), m.index!).toLowerCase();
      expect(before, `"${m[0]}" must be said of a new grant`).toMatch(/\b(new|first)\b/);
    }
  });

  it('no comment in the run tool file says a repeat makes a second pending row', () => {
    const src = readFileSync('src/modules/platform/lib/runner/tools/grantTools.ts', 'utf8');
    expect(src).not.toMatch(/asks twice makes two pending rows/i);
    expect(src).not.toMatch(/Holger's open call \(cor:acl:140:01\)/);
  });

  // amalit-server#8554 (spec FIT, Victor; cor:acl:140:01, :03, :05): "born pending" is true of a NEW row only, and a repeat after the
  // first grant ended is a new ask, judged afresh. The clause names no list: signed, expired, withdrawn, holder gone and a deleted secret all end it.
  it.each([
    ['GraphQL Mutation.createGrant', sdlCreateGrant],
    ['MCP amalit_create_grant', mcpCreateGrant],
    ['run tool amalit_create_grant', () => amalitCreateGrant.description],
  ] as const)('%s says a repeat after the grant ended is a new ask', (_name, read) => {
    expect(read()).toMatch(/Once that grant is signed, has expired or has otherwise ended, the same ask is a new one/);
  });

  it.each(Object.keys(sdlInputTexts()))('%s says "born pending" only of a new row', (key) => {
    const text = sdlInputTexts()[key]!;
    for (const m of text.matchAll(/born pending/gi)) {
      const before = text.slice(Math.max(0, m.index! - 40), m.index!).toLowerCase();
      expect(before, `"${m[0]}" in ${key} must be said of a new grant or row`).toMatch(/\b(new|first)\b/);
    }
  });

  it('the CreateGrantInput type text names who asks with it: a bound worker or a person who manages the App', () => {
    expect(sdlInputTexts()['CreateGrantInput']).toMatch(/person/i);
  });

  it('the resolver header says "born pending" only of a new row', () => {
    const src = readFileSync('src/modules/platform/api/graphql/schema/resolvers.grantCreate.ts', 'utf8');
    const header = src.slice(0, src.indexOf('*/'));
    expect(header).toMatch(/born pending/);
    for (const m of header.matchAll(/born pending/gi)) {
      const before = header.slice(Math.max(0, m.index! - 40), m.index!).toLowerCase();
      expect(before, 'resolver header: "born pending" must be said of a new row').toMatch(/\b(new|first)\b/);
    }
  });
});
