/**
 * #8533 (text only; builds on #8530): what a repeat of a pending `createGrant` ask returns, said exactly (Victor's FIT, the gate's six conditions).
 * The texts a caller reads (GraphQL `createGrant`, MCP `amalit_create_grant`, the run tool) must: (1) say the repeat's terms are checked as on any ask
 * but not compared or saved, never "ignored" alone; (2) send a run to `amalit_list_grants` for the terms (the run tool returns only id and status);
 * (3) say the first grant may be someone else's ask and keeps its requester, and only that requester may withdraw it; (4) never claim that at most one
 * pending grant can exist (an App secret read client still writes its own grant); (5) leave no comment saying the other doors do not apply it yet.
 * The behaviour is pinned by resolvers.grantDuplicatePending8390.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'graphql';
import type { FieldDefinitionNode, ObjectTypeDefinitionNode } from 'graphql';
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

const TEXTS = [
  ['GraphQL Mutation.createGrant', sdlCreateGrant],
  ['MCP amalit_create_grant', mcpCreateGrant],
  ['run tool amalit_create_grant', () => amalitCreateGrant.description],
] as const;

describe('#8533: the create texts say exactly what a repeat returns', () => {
  it.each(TEXTS)('%s: the terms are checked as on any ask, but not compared or saved', (_n, read) => {
    const text = read();
    expect(text).toMatch(/checked as on any ask, but not compared or saved/);
    expect(text).not.toMatch(/\bignored\b/i);
  });

  it.each(TEXTS)('%s: the first grant may be someone else\'s ask and keeps its requester', (_n, read) => {
    const text = read();
    expect(text).toMatch(/someone else's ask \(a manager, a worker, a run or an install\)/);
    expect(text).toMatch(/keeps its recorded requester, and only that requester may withdraw it/);
  });

  it.each(TEXTS)('%s: never says at most one pending grant can exist', (_n, read) => {
    expect(read()).not.toMatch(/at most one pending grant/i);
  });

  it.each([['GraphQL Mutation.createGrant', sdlCreateGrant], ['MCP amalit_create_grant', mcpCreateGrant]] as const)(
    '%s: the call writes nothing and returns the oldest grant with its terms, to be compared',
    (_n, read) => {
      const text = read();
      expect(text).toMatch(/writes nothing and returns (that|the existing pending) grant \(the oldest\) with its own terms and requester/);
      expect(text).toMatch(/compare the returned terms with what you sent/);
    },
  );

  it('the run tool names amalit_list_grants for the terms and does not promise returned terms', () => {
    const text = amalitCreateGrant.description;
    expect(text).toMatch(/returns only the id and status/);
    expect(text).toMatch(/amalit_list_grants/);
    expect(text).not.toMatch(/compare the returned terms/);
  });

  it('the run tool comment cites #8430 for the behaviour, not QAAN as the run door\'s ruling, and the install comment no longer says the other doors lack it', () => {
    const run = readFileSync('src/modules/platform/lib/runner/tools/grantTools.ts', 'utf8');
    expect(run).toMatch(/amalit-server#8430, which built it/);
    expect(run).toMatch(/not separately ruled/);
    const install = readFileSync('src/modules/platform/lib/grants/installRequests.ts', 'utf8');
    expect(install).not.toMatch(/person, worker and run doors don't apply it yet/);
  });
});
