/**
 * hadron-server#2854 (cor:api:040:02, cor:api:140:03): the links `hadron_get_nodes` counts against its cap are the links it
 * SHOWS, for the two shapes a stored-edge fixture does not reach.
 *  - An inherited node (#1885): its edges come through the child it is read through. Links into a memory the caller cannot
 *    read are neither shown nor counted, so the cap refusal says nothing of them; readable ones are counted and refuse.
 *  - A branch-only read (#5412): it serves no edges, so it is never refused for them.
 * Count and render are one function (`resolveShownEdges`), and each case asserts the answer shows what was counted.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { BATCH_READ_MAX_EDGES } from '../../modules/core/lib/batchRead.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';

type ToolResult = { isError?: boolean; content: Array<{ text?: string }> };
const text = (r: ToolResult) => r.content.map((c) => c.text ?? '').join('');
const tagCount = (out: string, tag: string) => out.split(`${tag}-`).length - 1;
async function links(memoryId: string, from: string, to: string, count: number, tag: string) {
  await db.edge.createMany({ data: Array.from({ length: count }, (_, i) =>
    ({ id: generateId(), loc: `${from}:${tag}-${i}`, name: `${tag}-${i}`, memoryId, sourceId: from, targetId: to })) as never });
}

describe('hadron_get_nodes link cap, an inherited node (#2854)', () => {
  let reader: string;
  let engineerMem: string;
  let release: string;
  let openDoc: string;
  let closedDoc: string;
  let childUrn: string;
  const call = (refs: string[]) => createTestableMcpServer({ userId: reader, roles: ['READER'], clientId: `user:${reader}` })
    .callTool('hadron_get_nodes', { refs }) as Promise<ToolResult>;

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    const org = await db.organization.create({ data: { name: 'Cap', urn: `cap-${n}.example` }, select: { id: true, urn: true } });
    const other = await db.organization.create({ data: { name: 'CapOther', urn: `cap-other-${n}.example` }, select: { id: true, urn: true } });
    reader = (await db.user.create({ data: { handle: `cap-reader-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const agent = async (slug: string, baseId?: string) => {
      const memUrn = `${org.urn}:${slug}-system`;
      const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: memUrn } });
      const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
      return { id: a.id, mem: mem.id, memUrn };
    };
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer.id);
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: backend.id } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    const open = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Open', urn: `${org.urn}:open`, visibility: 'PUBLIC' } });
    const closed = await db.memory.create({ data: { class: 'knowledge', organizationId: other.id, name: 'Closed', urn: `${other.urn}:closed`, visibility: 'ORGANIZATION' } });
    const mk = async (memoryId: string, loc: string) => (await db.node.create({ data: { memoryId, loc, name: loc, content: `${loc} body` } })).id;
    engineerMem = engineer.mem;
    release = await mk(engineer.mem, 'processes:release');
    openDoc = await mk(open.id, 'docs:open');
    closedDoc = await mk(closed.id, 'docs:closed');
    childUrn = `hrn:node:${backend.memUrn}:processes:release`;
  });

  it('readable links are shown and counted: the answer shows what was counted, and cap+1 refuses', async () => {
    await links(engineerMem, release, openDoc, 9, 'seen');
    const out = text(await call([childUrn]));
    expect(out).toContain('returned 1 node(s)');
    expect(tagCount(out, 'seen')).toBe(9);
    await links(engineerMem, release, openDoc, BATCH_READ_MAX_EDGES - 9 + 1, 'more');
    const res = await call([childUrn]);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('[bad_user_input]');
  });

  it('links into a memory the caller cannot read are neither shown nor counted, and a refusal never mentions them', async () => {
    await links(engineerMem, release, openDoc, 10, 'seen');
    await links(engineerMem, release, closedDoc, BATCH_READ_MAX_EDGES + 5, 'hid');
    const res = await call([childUrn]);
    expect(res.isError).toBeFalsy();
    const out = text(res);
    expect(tagCount(out, 'seen')).toBe(10);
    expect(tagCount(out, 'hid')).toBe(0);
    // The same node refuses only when SHOWN links exceed the cap, with no trace of the hidden ones.
    await links(engineerMem, release, openDoc, BATCH_READ_MAX_EDGES - 10 + 1, 'more');
    const over = await call([childUrn]);
    expect(over.isError).toBe(true);
    expect(text(over)).not.toContain('hid-');
    expect(text(over)).not.toContain(String(BATCH_READ_MAX_EDGES + 5));
  });
});

describe('hadron_get_nodes link cap, a branch-only read (#5412, #2854)', () => {
  it('serves no edges, so it is never refused for links; a whole-memory grant on the same shape is refused', async () => {
    await cleanDb(db);
    await upsertPlatformActions(db);
    const org = (await createDbOrgAndGraph(db, { orgName: 'cap-branch', graphName: 'base' })).org;
    const alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
    const keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
    await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
    const grant = (values: Record<string, unknown>) => insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
    const memory = async () => {
      const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
      await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
      const m = await db.memory.create({
        data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
      });
      const docs = (await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs', name: 'docs', content: 'body' } as never })).id;
      const other = (await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs:other', name: 'other', content: 'body' } as never })).id;
      await links(m.id, docs, other, BATCH_READ_MAX_EDGES + 1, 'bl');
      return { m: m as unknown as { id: string; urn: string }, docs };
    };
    const branch = await memory();
    const whole = await memory();
    await grant({ memory: branch.m.id, branch: 'docs' });
    await grant({ memory: whole.m.id });
    const mcp = () => createTestableMcpServer({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
    const viaBranch = await mcp().callTool('hadron_get_nodes', { refs: [emitNodeUrnV2(branch.m.urn, 'docs')] }) as ToolResult;
    expect(viaBranch.isError).toBeFalsy();
    expect(text(viaBranch)).toContain('returned 1 node(s)');
    expect(tagCount(text(viaBranch), 'bl')).toBe(0);
    const viaWhole = await mcp().callTool('hadron_get_nodes', { refs: [emitNodeUrnV2(whole.m.urn, 'docs')] }) as ToolResult;
    expect(viaWhole.isError).toBe(true);
  });
});
