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
  const holderKind = input.fields?.find((f) => f.name.value === 'holderKind');
  return {
    'CreateGrantInput': input.description?.value ?? '',
    'CreateGrantInput.appRef': appRef?.description?.value ?? '',
    'CreateGrantInput.holderKind': holderKind?.description?.value ?? '',
  };
}

/** The MCP tool as a caller reads it: its description, and the text of each argument (amalit-server#8605). */
function mcpCreateGrantTool(): { description: string; args: Record<string, string> } {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  try {
    let found: { description: string; args: Record<string, string> } = { description: '', args: {} };
    const server = {
      tool: (name: string, desc: string, shape: Record<string, { description?: string }>) => {
        if (name === 'amalit_create_grant') {
          found = { description: desc, args: Object.fromEntries(Object.entries(shape ?? {}).map(([k, v]) => [k, v?.description ?? ''])) };
        }
      },
    };
    registerGrantTools(server as never, { db: {} as never, auth: {} as never });
    return found;
  } finally {
    vi.unstubAllEnvs();
  }
}
const mcpCreateGrant = (): string => mcpCreateGrantTool().description;

/** The clause a match sits in: the words from the last `. `, `; `, `: ` or `(` before it, so a "new" elsewhere cannot vouch for it. */
function clauseBefore(text: string, index: number): string {
  const head = text.slice(0, index);
  const cut = Math.max(head.lastIndexOf('. '), head.lastIndexOf('; '), head.lastIndexOf(': '), head.lastIndexOf('('));
  return head.slice(cut + 1).toLowerCase();
}
/** Every "born pending" in `text` is said of a new or first row, in its own clause; and there is at least one (amalit-server#8605). */
function expectBornPendingOfNewRowOnly(text: string, where: string): void {
  const hits = [...text.matchAll(/born pending/gi)];
  expect(hits.length, `${where} must say "born pending"`).toBeGreaterThan(0);
  for (const m of hits) expect(clauseBefore(text, m.index!), `"${m[0]}" in ${where} must be said of a new row`).toMatch(/\b(new|first)\b/);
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
  // first grant ended is a new ask, judged afresh. The clause names signed and expired and says "otherwise ended" for the rest (withdrawn, revoked, holder gone, a deleted secret), so no pin may require the list.
  it.each([
    ['GraphQL Mutation.createGrant', sdlCreateGrant],
    ['MCP amalit_create_grant', mcpCreateGrant],
    ['run tool amalit_create_grant', () => amalitCreateGrant.description],
  ] as const)('%s says a repeat after the grant ended is a new ask', (_name, read) => {
    expect(read()).toMatch(/Once that grant is signed, has expired or has otherwise ended, the same ask is a new one/);
  });

  // CreateGrantInput.appRef says "the row is still born pending" without "new": it is not held to the clause rule. The type text must say it, of a new row.
  it('CreateGrantInput says "born pending", of a new row only', () => {
    expectBornPendingOfNewRowOnly(sdlInputTexts()['CreateGrantInput']!, 'CreateGrantInput');
  });

  // amalit-server#8605 item 2 (spec FIT, cor:acl:140:05, :01): every text that names the agent holder says "installed and licensed",
  // and the holderKind limits are the spec's: the App itself only for memory.read, memory.write and secret.use; a person only for secret.reveal.
  it('CreateGrantInput.appRef names an agent holder as installed and licensed, as createGrant does', () => {
    expect(sdlInputTexts()['CreateGrantInput.appRef']).toMatch(/an agent installed and licensed in it/);
    expect(sdlInputTexts()['CreateGrantInput.appRef']).not.toMatch(/agent installed in it/);
    expect(sdlCreateGrant()).toMatch(/an agent installed and licensed in it/);
  });
  it('CreateGrantInput.holderKind states the limits the appRef holder list leans on', () => {
    const t = sdlInputTexts()['CreateGrantInput.holderKind'];
    expect(t).toMatch(/APP: the App itself[^.]*only for memory\.read, memory\.write and secret\.use/);
    expect(t).toMatch(/USER: a person who takes part in the App, only for secret\.reveal/);
  });
  it('the MCP tool names an agent holder as installed and licensed, in its description and in holderKind', () => {
    const { description, args } = mcpCreateGrantTool();
    expect(description).toMatch(/an agent installed and licensed in it/);
    expect(description).not.toMatch(/agent installed in it/);
    expect(args.holderKind).toMatch(/AGENT \(an agent installed and licensed in it\)/);
    expect(args.holderKind).toMatch(/APP \(the App itself, for memory\.read, memory\.write and secret\.use only\)/);
  });

  // The two askers of THIS input (cor:acl:140:05); a headless run asks through its own run tool, so the text must not claim these are the only askers of any grant.
  it('the CreateGrantInput type text names who asks with it: a bound worker, or a person who manages the App', () => {
    const t = sdlInputTexts()['CreateGrantInput'];
    expect(t).toMatch(/a bound worker/i);
    expect(t).toMatch(/a person who manages the App/i);
  });

  it('the resolver header says "born pending" only of a new row, and what a repeat and an ended grant do', () => {
    const src = readFileSync('src/modules/platform/api/graphql/schema/resolvers.grantCreate.ts', 'utf8');
    const header = src.slice(0, src.indexOf('*/')).replace(/\s*\n\s*\*\s*/g, ' '); // one line, so a re-wrap cannot break a pin
    expectBornPendingOfNewRowOnly(header, 'the resolver header');
    expect(header).toMatch(/a repeat of a pending ask returns that grant, and once it has ended the same ask is a new one/);
    expect(header).toMatch(/an agent installed and licensed in it/);
  });
});
