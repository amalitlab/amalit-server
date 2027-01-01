/**
 * amalit-server#9906, condition 7 (measure first): what the ORDINARY App key of a user-owned App answers today for the owner's private
 * memory, on every read surface. The surfaces are the live schema's `Query` fields and the live MCP tool list, probed by
 * `privateKeyProbe9906.ts`, so a surface added later is probed with no edit and fails this file if it reads the private memory or
 * answers for it differently than for a memory that never existed (spec cor:dmo:060:20: the ordinary key reads no private memory).
 * Measured at the time of writing: 299 of 299 fields and 94 of 94 tools; no finding.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { buildPrivateWorld, makeReadKey, mcpToolNames, probeGraphql, probeMcp, queryFields, type PrivateWorld } from './privateKeyProbe9906.js';

let w: PrivateWorld;
let keyCtx: Record<string, unknown>;
let keyAuth: Record<string, unknown>;
beforeAll(async () => {
  await cleanDb(db);
  w = await buildPrivateWorld();
  // A real key of the ordinary kind that the owner made: the row the private-reading rule would accept but for its flavour.
  const key = await makeReadKey(w, { prefix: 'hdr_app_', readsPrivateMemory: false });
  const appKeyId = key.id;
  keyCtx = { workerCredential: null, db, appId: w.appId, appKeyId, roles: ['READER'] };
  keyAuth = { workerCredential: null, appId: w.appId, appKeyId, roles: ['READER'], clientId: `app:${w.appId}` };
}, 120000);

/** What a surface echoes of the caller's own input is not a read of the memory; none of today's surfaces is named here. */
describe('#9906 the ordinary key reads no private memory on any surface', () => {
  it('the probe has surfaces to probe (an empty list would pass for nothing)', () => {
    expect(queryFields().length).toBeGreaterThan(250);
    expect(mcpToolNames(keyAuth as never).length).toBeGreaterThan(80);
  });
  it('every Query field: nothing of the private memory in the data, and the answer is the one for a memory that never existed', async () => {
    const answers = await probeGraphql(w, keyCtx);
    expect(answers).toHaveLength(queryFields().length);
    expect(answers.filter((a) => a.leaked.length || a.differs.length)).toEqual([]);
  }, 600000);
  it('every MCP tool: the same', async () => {
    const answers = await probeMcp(w, keyAuth as never);
    expect(answers).toHaveLength(mcpToolNames(keyAuth as never).length);
    expect(answers.filter((a) => a.leaked.length || a.differs.length)).toEqual([]);
  }, 600000);
});
