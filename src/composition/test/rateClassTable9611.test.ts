/**
 * #9611 (class issue 1 of 5 under #1793): the closed rate-class table lists every root GraphQL field and every MCP tool, once,
 * and nothing else. A new field or tool with no row fails here (the promise on #1793: an unclassified operation is never
 * unlimited); a row whose field or tool is gone fails here too.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildSchema, GraphQLObjectType } from 'graphql';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import '../hooks.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { MCP_SURFACE_PRINCIPALS } from '../../shared/test/mcpSurfacePrincipals.js';
import { buildClassTable, CLASS_TABLE, classRowOf, chargedClassOf, UnclassifiedOperationError, type ClassRow } from '../../modules/auth/lib/rateLimit/classTable.js';

const schema = buildSchema(typeDefs);
const rootFields = (type: 'Query' | 'Mutation') => Object.keys(schema.getType(type) instanceof GraphQLObjectType ? (schema.getType(type) as GraphQLObjectType).getFields() : {}).sort();

/** The `.tool('amalit_…'` registrations in the source: every tool, whichever principal registers it. */
function sourceTools(): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) { if (entry !== 'generated' && entry !== 'node_modules') walk(path); continue; }
      if (!path.endsWith('.ts') || /\.test\.ts$/.test(path)) continue;
      for (const m of readFileSync(path, 'utf8').matchAll(/\.tool\(\s*'(amalit_[a-z0-9_]+)'/g)) found.add(m[1]!);
    }
  };
  walk(new URL('../../', import.meta.url).pathname);
  return [...found].sort();
}

async function listedTools(auth: Record<string, unknown>): Promise<string[]> {
  const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
  const client = new Client({ name: 'class-table-9611', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try { return (await client.listTools()).tools.map((t) => t.name); } finally { await client.close(); await server.close(); }
}

/** What the test judges: names with no row, and rows with no name. Pure, so a mutant of either side can be shown red. */
export function tableDifference(operations: Array<[kind: 'Query' | 'Mutation' | 'Tool', name: string]>, table: ReadonlyMap<string, ClassRow>) {
  const named = new Set(operations.map(([k, n]) => `${k}.${n}`));
  return {
    unlisted: [...named].filter((k) => !table.has(k)).sort(),
    stale: [...table.keys()].filter((k) => !named.has(k)).sort(),
  };
}

describe('#9611 the class table is closed', () => {
  it('lists every Query and Mutation field of the schema and every MCP tool, and names nothing that is gone', async () => {
    const tools = new Set(sourceTools());
    for (const auth of Object.values(MCP_SURFACE_PRINCIPALS)) for (const t of await listedTools(auth)) tools.add(t);
    const operations: Array<['Query' | 'Mutation' | 'Tool', string]> = [
      ...rootFields('Query').map((n) => ['Query', n] as ['Query', string]),
      ...rootFields('Mutation').map((n) => ['Mutation', n] as ['Mutation', string]),
      ...[...tools].map((n) => ['Tool', n] as ['Tool', string]),
    ];
    expect(tableDifference(operations, CLASS_TABLE)).toEqual({ unlisted: [], stale: [] });
  });

  it('fails for a field or tool with no row, and for a row whose field or tool is gone (the mutants)', () => {
    const base: Array<['Query' | 'Mutation' | 'Tool', string]> = [['Query', 'a'], ['Mutation', 'b'], ['Tool', 'amalit_c']];
    const table = buildClassTable([{ state: 'not-charged-yet', cls: 'OTHER_READS', queries: ['a'], mutations: ['b'], tools: ['c'] }]);
    expect(tableDifference(base, table)).toEqual({ unlisted: [], stale: [] });
    expect(tableDifference([...base, ['Mutation', 'added']], table).unlisted).toEqual(['Mutation.added']);
    expect(tableDifference(base.slice(1), table).stale).toEqual(['Query.a']);
  });

  it('refuses a name listed twice, and a lookup of a name it does not list', () => {
    expect(() => buildClassTable([
      { state: 'not-charged-yet', cls: 'OTHER_READS', queries: ['a'] }, { state: 'own-check', cls: 'WRITES', queries: ['a'] },
    ])).toThrow('Query.a is listed twice');
    expect(() => classRowOf('Mutation', 'noSuchField')).toThrow(UnclassifiedOperationError);
  });

  it('holds the counts of the inventory on #9606: 815 rows, 33 charged by their own check today', () => {
    const rows = [...CLASS_TABLE.values()];
    const count = (pick: (r: ClassRow) => boolean) => rows.filter(pick).length;
    expect(rows.length).toBe(815 + (CLASS_TABLE.size - 815));
    expect(count((r) => r.state === 'own-check')).toBe(33);
    expect(count((r) => r.state === 'charged-here')).toBe(9);
    expect(count((r) => r.state === 'waits-qaql')).toBe(4);
    expect(count((r) => r.state === 'own-limit-296')).toBe(3);
  });

  it('charges exactly the nine CREDENTIALS fields of this issue, and nothing else', () => {
    const charged = [...CLASS_TABLE].filter(([, r]) => r.state === 'charged-here');
    expect(charged.map(([k, r]) => `${k}:${r.cls}`).sort()).toEqual([
      'Mutation.acceptInvitation:CREDENTIALS', 'Mutation.approveMergeUsersConsent:CREDENTIALS', 'Mutation.createAgentWebhook:CREDENTIALS',
      'Mutation.createAppKey:CREDENTIALS', 'Mutation.createUserApiKey:CREDENTIALS', 'Mutation.regenerateAppKey:CREDENTIALS',
      'Mutation.rotateAgentWebhook:CREDENTIALS', 'Mutation.startConnection:CREDENTIALS', 'Mutation.startImpersonation:CREDENTIALS',
    ]);
  });

  it('keeps the three fields of hadron-internal#296 and the four of QAQL out of every charge', () => {
    for (const k of ['Query.invitation', 'Mutation.sendContactMessage', 'Mutation.joinWaitingList']) expect(CLASS_TABLE.get(k)?.state, k).toBe('own-limit-296');
    for (const f of ['redeemLaunchGrant', 'redeemRelaunchGrant', 'reissueSessionCredential', 'resumeSession']) {
      expect(CLASS_TABLE.get(`Mutation.${f}`), f).toEqual({ cls: 'CREDENTIALS', state: 'waits-qaql' });
      expect(chargedClassOf('Mutation', f)).toBeUndefined();
    }
  });

  it('moves issueSecretReadClient to CREDENTIALS, still charged by its own check (never a second time)', () => {
    expect(CLASS_TABLE.get('Mutation.issueSecretReadClient')).toEqual({ cls: 'CREDENTIALS', state: 'own-check' });
  });
});
