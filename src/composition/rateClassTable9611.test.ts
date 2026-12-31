/**
 * amalit-server#9611 (acceptance 1): the one closed table of the rate classes names every root GraphQL field and every MCP tool,
 * and nothing that is gone. A new field or tool that is not in the table, and a row for one that no longer exists, each fail here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse, Kind } from 'graphql';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { typeDefs } from './api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from './mcp/server.js';
import { MCP_SURFACE_PRINCIPALS } from '../shared/test/mcpSurfacePrincipals.js';
import { RATE_CLASS_TABLE, rateKey } from './rateClassTable.js';

/** The root fields the composed schema declares, `extend type` included. */
function schemaFields(): Set<string> {
  const out = new Set<string>();
  for (const d of parse(typeDefs).definitions) {
    if ((d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION) && (d.name.value === 'Query' || d.name.value === 'Mutation')) {
      for (const f of d.fields ?? []) out.add(`${d.name.value}.${f.name.value}`);
    }
  }
  return out;
}

/** The tools `tools/list` answers for one principal of each kind that changes which register. */
async function registeredTools(): Promise<Set<string>> {
  const out = new Set<string>();
  for (const auth of Object.values(MCP_SURFACE_PRINCIPALS)) {
    const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
    const client = new Client({ name: 'rate-table-9611', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try { for (const t of (await client.listTools()).tools) out.add(rateKey('MCP', t.name)); } finally { await client.close(); await server.close(); }
  }
  return out;
}
/** Registered only where passkey signing is switched on (`deploymentSchema.ts`), so no default build lists them; the table must still class them. */
const SIGNING_SWITCHED = ['create_grant', 'get_signing_request', 'record_grant_use', 'request_signature', 'withdraw_signing_request'].map((n) => rateKey('MCP', `amalit_${n}`));

const tableKeys = (where: 'GraphQL' | 'MCP'): Set<string> =>
  new Set([...RATE_CLASS_TABLE.keys()].filter((k) => (where === 'MCP') === k.startsWith('MCP.')));
const missingFrom = (universe: ReadonlySet<string>, keys: ReadonlySet<string>) => [...universe].filter((k) => !keys.has(k)).sort();

describe('#9611 the table is closed over both entrances (acceptance 1)', () => {
  it('every root field of the schema is in it, and every GraphQL row is a field of the schema', () => {
    const fields = schemaFields();
    expect(fields.size).toBeGreaterThan(700);
    expect(missingFrom(fields, tableKeys('GraphQL'))).toEqual([]);
    expect(missingFrom(tableKeys('GraphQL'), fields)).toEqual([]);
  });

  it('every tool of the tool list is in it, and every tool row is a tool', async () => {
    const universe = new Set([...(await registeredTools()), ...SIGNING_SWITCHED]);
    expect(universe.size).toBeGreaterThan(95);
    expect(missingFrom(universe, tableKeys('MCP'))).toEqual([]);
    expect(missingFrom(tableKeys('MCP'), universe)).toEqual([]);
  }, 60_000);

  it('the check can fail: a field with no row, a tool with no row, and a row for something gone are each reported', () => {
    const fields = schemaFields();
    const withoutRow = new Set(tableKeys('GraphQL'));
    withoutRow.delete('Mutation.createAppKey');
    expect(missingFrom(fields, withoutRow)).toEqual(['Mutation.createAppKey']);
    const withStale = new Set(tableKeys('GraphQL'));
    withStale.add('Mutation.aFieldThatWasRemoved');
    expect(missingFrom(withStale, fields)).toEqual(['Mutation.aFieldThatWasRemoved']);
    const noTool = new Set(tableKeys('MCP'));
    noTool.delete('MCP.amalit_search');
    expect(missingFrom(new Set(['MCP.amalit_search']), noTool)).toEqual(['MCP.amalit_search']);
  });
});

describe('#9611 what the rows say', () => {
  const rows = (status: string) => [...RATE_CLASS_TABLE].filter(([, r]) => r.status === status).map(([k]) => k).sort();

  it('818 names in all: 718 root fields and 100 tools, each once', () => {
    expect(RATE_CLASS_TABLE.size).toBe(818);
  });
  it('36 are charged today by a check of their own, and the entrances never charge them again', () => {
    expect(rows('own-check')).toHaveLength(36);
    expect(RATE_CLASS_TABLE.get('Mutation.issueSecretReadClient')).toEqual({ status: 'own-check', fieldClass: 'CREDENTIALS' });
    expect(RATE_CLASS_TABLE.get('Mutation.beginMergeUsersConsent')).toMatchObject({ status: 'own-check', fieldClass: 'CREDENTIALS' });
  });
  it('three rows are charged elsewhere: no class charges them', () => {
    expect(rows('elsewhere')).toEqual(['Mutation.joinWaitingList', 'Mutation.sendContactMessage', 'Query.invitation']);
  });
  it('the four rows that wait for QAQL are not charged yet; the seven mailbox rows of QAQM are WRITES (#9614)', () => {
    for (const n of ['redeemLaunchGrant', 'redeemRelaunchGrant', 'reissueSessionCredential', 'resumeSession']) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`)).toEqual({ status: 'not-charged-yet', fieldClass: 'CREDENTIALS' });
    for (const n of ['emailCategorizeMessage', 'emailDeleteMessage', 'emailFlagMessage', 'emailMarkRead', 'emailSaveDraft', 'emailUpdateDraft', 'exchangeMoveMessage']) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`)).toMatchObject({ status: 'charged', fieldClass: 'WRITES' });
  });
  it('nine CREDENTIALS rows are charged by this issue; #9612 adds fifteen OUTBOUND rows, #9613 86 FAN_OUT_READS rows, #9614 418 WRITES rows, and no other class is charged', () => {
    const byClass = (c: string) => rows('charged').filter((k) => RATE_CLASS_TABLE.get(k)?.fieldClass === c);
    expect(byClass('CREDENTIALS')).toHaveLength(9);
    expect(byClass('OUTBOUND')).toHaveLength(15);
    expect(byClass('FAN_OUT_READS')).toHaveLength(86);
    expect(byClass('WRITES')).toHaveLength(418);
    expect(rows('charged')).toHaveLength(9 + 15 + 86 + 418);
  });
});

describe('#9611 a tool is charged by its own row, never through a field it calls', () => {
  /** Every MCP tool source file: a tool that called a charged field's resolver would reach the raw map, which the endpoint's wrapper does not see. */
  function toolSources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'generated') toolSources(p, out); continue; }
      if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && /(^|\/)mcp(\/|$)/.test(p)) out.push(p);
    }
    return out;
  }
  it('a tool that calls a field the table charges has a charged row of its own, or is switched off', () => {
    const charged = new Set([...RATE_CLASS_TABLE].filter(([k, r]) => r.status === 'charged' && !k.startsWith('MCP.')).map(([k]) => k));
    const files = toolSources(join(process.cwd(), 'src'));
    expect(files.length).toBeGreaterThan(20);
    const uncharged: string[] = [];
    /** Calls above a file's first registration: shared helpers, which no registration in the text can be read off. */
    const helpers = new Set<string>();
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      // `resolvers.Query.x`, `resolvers.Mutation.x`, and a module's own map, such as `nodeMutations.x` or `edgeQueries.x`.
      for (const m of text.matchAll(/\b(?:resolvers\.(Query|Mutation)|\w+(Mutations|Queries))\.(\w+)\b/g)) {
        const type = m[1] ?? (m[2] === 'Queries' ? 'Query' : 'Mutation');
        if (!charged.has(`${type}.${m[3]}`)) continue;
        const registration = [...text.slice(0, m.index).matchAll(/\b(server\.tool|off)\(\s*'(amalit_\w+)'/g)].pop();
        if (!registration) helpers.add(`${f.slice(f.indexOf('src/'))}: ${m[3]}`);
        else if (registration[1] === 'server.tool' && RATE_CLASS_TABLE.get(rateKey('MCP', registration[2]!))?.status !== 'charged') uncharged.push(`${registration[2]}: ${m[3]}`);
      }
    }
    expect(uncharged).toEqual([]);
    // Each is behind charged tools (the node and app-memory writes) or behind switched-off ones (team chat). A new name here
    // needs the same reading: which tools reach it, and whether their rows are charged.
    expect([...helpers].sort()).toEqual([
      'src/composition/mcp/searchAndAppMemoryTools.ts: createAppMemory',
      'src/composition/mcp/teamChatTools.ts: advanceChannelReadState',
      'src/composition/mcp/teamChatTools.ts: createChannelMessage',
      'src/modules/core/mcp/nodeWriteTools.ts: createNode',
      'src/modules/core/mcp/nodeWriteTools.ts: updateNode',
    ]);
  });
});
