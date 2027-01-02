/**
 * amalit-server#9611 (acceptance 1): the one closed table of the rate classes names every root GraphQL field and every MCP tool,
 * and nothing that is gone. A new field or tool that is not in the table, and a row for one that no longer exists, each fail here.
 */
import { parse, Kind } from 'graphql';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

/**
 * The tools `tools/list` answers for one principal of each kind that changes which register, with passkey signing off and on
 * (#9673: the signing tools are listed by the server itself, not by a hand-kept list).
 */
async function registeredTools(): Promise<Set<string>> {
  const out = new Set<string>();
  for (const signing of ['false', 'true']) {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', signing);
    for (const auth of Object.values(MCP_SURFACE_PRINCIPALS)) {
      const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
      const client = new Client({ name: 'rate-table-9611', version: '1' });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(remote);
      await client.connect(local);
      try { for (const t of (await client.listTools()).tools) out.add(rateKey('MCP', t.name)); } finally { await client.close(); await server.close(); }
    }
  }
  vi.unstubAllEnvs();
  return out;
}
afterEach(() => { vi.unstubAllEnvs(); });

const tableKeys = (where: 'GraphQL' | 'MCP'): Set<string> =>
  new Set([...RATE_CLASS_TABLE.keys()].filter((k) => (where === 'MCP') === k.startsWith('MCP.')));
const missingFrom = (universe: ReadonlySet<string>, keys: ReadonlySet<string>) => [...universe].filter((k) => !keys.has(k)).sort();

describe('#9611 the table is closed over both entrances (acceptance 1)', () => {
  it('every root field of the schema is in it, and every GraphQL row is a field of the schema', () => {
    // Both directions: an empty universe would leave every row of the table unmatched, so neither can pass vacuously.
    const fields = schemaFields();
    expect(missingFrom(fields, tableKeys('GraphQL'))).toEqual([]);
    expect(missingFrom(tableKeys('GraphQL'), fields)).toEqual([]);
  });

  it('every tool of the tool list is in it, and every tool row is a tool', async () => {
    const universe = await registeredTools();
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

  it('one row for each root field and each tool, and nothing else', async () => {
    expect(RATE_CLASS_TABLE.size).toBe(schemaFields().size + (await registeredTools()).size);
  }, 60_000);
  it('the own-check rows are exactly these (#9781: by name, so a row cannot move to another status unnoticed)', () => {
    expect(rows('own-check')).toEqual([
    'MCP.amalit_find_nodes',
    'MCP.amalit_find_objects',
    'MCP.amalit_get_secret',
    'MCP.amalit_list_secrets',
    'MCP.amalit_match_paths',
    'Mutation.beginMergeUsersConsent',
    'Mutation.createAgentTask',
    'Mutation.createAgentTasks',
    'Mutation.createSecret',
    'Mutation.deleteSecret',
    'Mutation.issueAccountLink', // #8931: its own in-memory hourly limit (lib/linkRate.ts).
    'Mutation.issueSecretReadClient',
    'Mutation.judgeChatReply',
    'Mutation.recordAppAction',
    'Mutation.recordPiiAccess',
    'Mutation.requestRehome', // #8938: its own in-memory hourly limit (lib/linkRate.ts).
    'Mutation.revealSecret',
    'Mutation.runChatTurn',
    'Mutation.setAppPiiAccessList',
    'Mutation.setAppSecurityReviewers',
    'Mutation.setSecretProtected',
    'Mutation.updateSecret',
    'Mutation.withdrawSecretChangeRequest',
    'Query.appPiiAccessList',
    'Query.appSecurityReviewers',
    'Query.attachableMemories',
    'Query.deletedAppsWithPiiAccessRecord',
    'Query.effectiveAccesses',
    'Query.findNodes',
    'Query.findObjects',
    'Query.matchPaths',
    'Query.memoryLocSegments',
    'Query.mySecretReadClients',
    'Query.mySecretReadClientsPage',
    'Query.piiAccessRecords',
    'Query.secret',
    'Query.secretEvents',
    'Query.secrets',
    ].sort());
    // `countOnly` describes a charged row only: an own-check row carries none, whatever its resolver's comment says of counting.
    for (const k of rows('own-check')) expect(RATE_CLASS_TABLE.get(k), k).not.toHaveProperty('countOnly');
  });
  it('issueSecretReadClient and beginMergeUsersConsent are charged by a check of their own, as CREDENTIALS', () => {
    expect(rows('own-check')).toContain('Mutation.issueSecretReadClient');
    expect(RATE_CLASS_TABLE.get('Mutation.issueSecretReadClient')).toEqual({ status: 'own-check', fieldClass: 'CREDENTIALS' });
    expect(RATE_CLASS_TABLE.get('Mutation.beginMergeUsersConsent')).toMatchObject({ status: 'own-check', fieldClass: 'CREDENTIALS' });
  });
  it('five rows are charged elsewhere: no class charges them (#8935: the registry limits the two suspend mutations)', () => {
    expect(rows('elsewhere')).toEqual(['Mutation.joinWaitingList', 'Mutation.sendContactMessage', 'Mutation.suspendIdentity', 'Mutation.unsuspendIdentity', 'Query.invitation']);
  });
  it('the four session rows are charged to SESSION_CREDENTIALS since #9631, and the seven mailbox rows of QAQM are WRITES (#9614)', () => {
    for (const n of ['redeemLaunchGrant', 'redeemRelaunchGrant', 'reissueSessionCredential', 'resumeSession']) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`)).toEqual({ status: 'charged', fieldClass: 'SESSION_CREDENTIALS', countOnly: true });
    for (const n of ['emailCategorizeMessage', 'emailDeleteMessage', 'emailFlagMessage', 'emailMarkRead', 'emailSaveDraft', 'emailUpdateDraft', 'exchangeMoveMessage']) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`)).toMatchObject({ status: 'charged', fieldClass: 'WRITES' });
  });
  it('nine CREDENTIALS rows are charged by this issue; #9612 adds fifteen OUTBOUND rows, #9613 86 FAN_OUT_READS rows and #9898 one more, #9631 four SESSION_CREDENTIALS rows, #9614 419 WRITES rows and #9868 nine more, #9738 two more, #9907 one CREDENTIALS and one WRITES row, #9615 230 OTHER_READS rows, #8936 one more, and no other class is charged', () => {
    const byClass = (c: string) => rows('charged').filter((k) => RATE_CLASS_TABLE.get(k)?.fieldClass === c);
    // The counts of the classes this test names; the charged total below is their sum, so a new issue changes one line here and nothing else.
    const pinned: Record<string, number> = {
      CREDENTIALS: 9 + 1,
      OUTBOUND: 15,
      FAN_OUT_READS: 86 + 1,
      SESSION_CREDENTIALS: 4,
      WRITES: 419 + 9 + 2 + 1,
      OTHER_READS: 230 + 1 + 1 + 1, // the last: #8938's Query.homeServerState
    };
    for (const [c, n] of Object.entries(pinned)) expect(byClass(c), c).toHaveLength(n);
    // No class charges a row unless it is pinned above, and the total is what the pins add up to.
    const classesCharged = new Set(rows('charged').map((k) => RATE_CLASS_TABLE.get(k)?.fieldClass));
    expect([...classesCharged].sort()).toEqual(Object.keys(pinned).sort());
    expect(rows('charged')).toHaveLength(Object.values(pinned).reduce((a, b) => a + b, 0));
  });
});

// The guard that no tool calls a charged field's resolver is `rateClassTable9673.test.ts` (F12): it reads the syntax, not a regex.
