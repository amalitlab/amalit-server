/**
 * #6116 — `hadron_get_nodes(refs:)` names the FIRST bad reference by its zero-based position in the caller's list, whatever
 * its kind (ruling QDG A, Holger 2026-12-13): a malformed or unqualified ref and a wrong-type ref are judged in the caller's
 * ORIGINAL order, before the deduplication, and the whole batch is refused on the first. The refusal text ends
 * `(the ref at index N)` and never echoes the caller's reference (cor:api:140:01). A federated URN keeps its own typed
 * refusal (#700), unchanged. Builds on #5268, whose wrong-type-first precedence this replaces.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';


let admin: { id: string };
let memory: { id: string; urn: string };

function adminAuth(): AuthContext {
  return { userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` };
}

beforeEach(async () => {
  await cleanDb(db);

  const org = await db.organization.create({
    data: { id: generateId(), name: 'bri-org', urn: 'bri-org' },
  });
  admin = await db.user.create({
    data: { githubId: 9951, githubUsername: 'bri-admin', roles: ['ADMIN'] },
  });
  await db.orgMember.create({
    data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
  });
  memory = await resolvers.Mutation.createMemory(
    {},
    { orgRef: org.id, name: 'brimem' },
    { db, roles: ['ADMIN'], userId: admin.id } as Context,
  );
});

// createMemory stores the memory urn in legacy single-colon form; the canonical
// org::memory::loc shape is what assertFullyQualifiedUrn accepts.
const MEM_URN = 'bri-org::brimem';
const nodeUrn = (loc: string) => `${MEM_URN}::${loc}`;
/** A URN of the WRONG entity type — the shape error this issue names. */
const wrongType = () => `hrn:mem:${MEM_URN}`;

function batchRead(params: Record<string, unknown>) {
  return createTestableMcpServer(adminAuth()).callToolText('hadron_get_nodes', params);
}

async function addNode(loc: string) {
  await createDbNode(db, { loc, memoryId: memory.id, content: `${loc} body` });
}

const SENTINEL = 'sentinel-6116-ref';

describe('hadron_get_nodes — a malformed ref is named by position (#6116)', () => {
  it('the first malformed ref among good ones ends (the ref at index N), in the ORIGINAL list', async () => {
    await addNode('one');
    const out = await batchRead({ refs: [nodeUrn('one'), nodeUrn('one'), SENTINEL, nodeUrn('one')] });
    // index 2 of the list as sent: the duplicate at index 1 is not collapsed before the position is taken
    expect(out).toContain('neither a node id nor a fully-qualified node URN');
    expect(out.trimEnd()).toMatch(/\(the ref at index 2\)$/);
    expect(out).not.toContain('returned');
  });

  it('a duplicated malformed ref is named at its FIRST occurrence', async () => {
    await addNode('one');
    const out = await batchRead({ refs: [nodeUrn('one'), SENTINEL, nodeUrn('one'), SENTINEL] });
    expect(out.trimEnd()).toMatch(/\(the ref at index 1\)$/);
  });

  it('an unqualified-only batch carries a position too (no more no-position refusal)', async () => {
    const out = await batchRead({ refs: [SENTINEL] });
    expect(out.trimEnd()).toMatch(/\(the ref at index 0\)$/);
  });
});

describe('hadron_get_nodes — mixed malformed and wrong-type: the first in caller order wins (#6116)', () => {
  it('a malformed ref BEFORE a wrong-type ref is the one named', async () => {
    const out = await batchRead({ refs: [SENTINEL, wrongType()] });
    expect(out).toContain('neither a node id nor a fully-qualified node URN');
    expect(out).not.toContain('Expected node URN');
    expect(out.trimEnd()).toMatch(/\(the ref at index 0\)$/);
  });

  it('a wrong-type ref BEFORE a malformed ref is the one named, with its own kind', async () => {
    const out = await batchRead({ refs: [wrongType(), SENTINEL] });
    expect(out).toContain('Expected node URN');
    expect(out).not.toContain('neither a node id');
    expect(out.trimEnd()).toMatch(/\(the ref at index 0\)$/);
  });

  it('a good ref and a PK in front still count toward the position', async () => {
    await addNode('one');
    const rows = await db.node.findMany({ where: { memoryId: memory.id, loc: 'one' } });
    const out = await batchRead({ refs: [rows[0].id, nodeUrn('one'), SENTINEL, wrongType()] });
    expect(out).toContain('neither a node id');
    expect(out.trimEnd()).toMatch(/\(the ref at index 2\)$/);
  });

  it('a duplicated mixed pair names the first bad one at its first occurrence', async () => {
    const out = await batchRead({ refs: [nodeUrn('x'), wrongType(), SENTINEL, wrongType(), SENTINEL] });
    expect(out).toContain('Expected node URN');
    expect(out.trimEnd()).toMatch(/\(the ref at index 1\)$/);
  });
});

describe('hadron_get_nodes — no caller-supplied reference is echoed (#6116, cor:api:140:01)', () => {
  it.each([
    ['malformed', [SENTINEL]],
    ['malformed after good', [nodeUrn('one'), SENTINEL]],
    ['duplicated malformed', [SENTINEL, nodeUrn('one'), SENTINEL]],
    ['mixed malformed first', [SENTINEL, `hrn:mem:${SENTINEL}`]],
    ['mixed wrong-type first', [`hrn:mem:${SENTINEL}`, SENTINEL]],
  ])('%s', async (_name, refs) => {
    await addNode('one');
    const out = await batchRead({ refs });
    expect(out).not.toContain(SENTINEL);
    expect(out.trimEnd()).toMatch(/\(the ref at index \d+\)$/);
  });
});

describe('hadron_get_nodes — a federated URN keeps its own typed refusal (#6116, #700)', () => {
  const FED = 'hrn:node:acme.test:mem:loc@other.example';
  it('names no position and is the same refusal alone or in a batch', async () => {
    const alone = await batchRead({ refs: [FED] });
    expect(alone).not.toContain('(the ref at index');
    const inBatch = await batchRead({ refs: [FED, nodeUrn('one')] });
    expect(inBatch).toBe(alone);
  });
});

describe('hadron_get_nodes — the tool description states the contract (#6116)', () => {
  it('no longer promises an unqualified-only batch has no position, and says malformed refs are named too', () => {
    const text = createTestableMcpServer(adminAuth()).toolDescription('hadron_get_nodes');
    expect(text).not.toContain('no-position refusal');
    expect(text).toContain('malformed');
    expect(text).toMatch(/FIRST bad ref[^.]*0-based position/);
  });
});
