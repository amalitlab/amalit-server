/**
 * #6059 (cor:api:040:03 r8; blind F2 and local F2 at c26eb8a1): the predicate MCP `hadron_get_nodes` hands the fold is
 * "a branch grant (#5412) or a whole read". Each arm has its own pin here.
 *  - A claimant the caller reads ONLY through a branch grant counts as read: the whole batch is refused.
 *  - A claimant that is not live (soft-deleted) does not count, even when the caller could read it: the address
 *    answers exactly as a missing one, and the rest of the batch returns.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';

const BRANCH = 'brc6059:branch'; // [claimant read through a branch grant only, unreadable claimant]
const DELETED = 'brc6059:deleted'; // [soft-deleted claimant the caller holds a whole grant on, unreadable claimant]
const MISSING = 'brc6059:nothing';
const AMBIGUOUS = /AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/;

let app: { id: string };
let keyId: string;
let readableUrn: string;
let readableId: string;
let names: string[];

const at = (addr: string) => `hrn:node:${addr}:docs`;
const mcp = () => createTestableMcpServer({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
async function batch(refs: string[]): Promise<string> {
  try {
    return JSON.stringify(await mcp().callToolText('hadron_get_nodes', { refs }));
  } catch (e) {
    return `thrown ${(e as Error).name}: ${(e as Error).message}`;
  }
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const org = (await createDbOrgAndGraph(db, { orgName: 'brc6059', graphName: 'base' })).org;
  const alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
  const memory = async () => {
    const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
    await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
    const m = await db.memory.create({
      data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
    });
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs', name: 'docs', content: 'marker6059b' } as never });
    return m as unknown as { id: string; urn: string };
  };
  const grant = (values: Record<string, unknown>) => insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
    user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
  } as never);
  const branch = await memory();
  const whole = await memory();
  const deleted = await memory();
  const [u0, u1, u2, u3] = [await memory(), await memory(), await memory(), await memory()];
  await grant({ memory: branch.id, branch: 'docs' });
  await grant({ memory: whole.id });
  await grant({ memory: deleted.id });
  for (const [id, legacyUrn] of [[branch.id, BRANCH], [u0!.id, BRANCH], [deleted.id, DELETED], [u1!.id, DELETED]] as const) {
    await db.memory.update({ where: { id }, data: { legacyUrn } });
  }
  await db.memory.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
  readableUrn = emitNodeUrnV2(whole.urn, 'docs');
  readableId = (await db.node.findFirstOrThrow({ where: { memoryId: whole.id }, select: { id: true } })).id;
  names = [branch, deleted, u0!, u1!, u2!, u3!].flatMap((m) => [m.id, m.urn]);
});

describe('#6059: hadron_get_nodes, the branch arm and the liveness of a claimant', () => {
  it('a claimant read only through a branch grant counts as read: the whole batch is refused', async () => {
    const out = await batch([at(BRANCH), readableUrn]);
    expect(out).toMatch(AMBIGUOUS);
    expect(out).not.toContain(readableId);
    for (const name of names) expect(out).not.toContain(name);
  });

  it('a soft-deleted claimant does not count: the address answers as a missing one, the rest returns', async () => {
    const deleted = await batch([at(DELETED), readableUrn]);
    const missing = await batch([at(MISSING), readableUrn]);
    expect(deleted).not.toMatch(AMBIGUOUS);
    expect(deleted).toContain(readableId);
    expect(deleted.replaceAll(at(DELETED), 'REF')).toBe(missing.replaceAll(at(MISSING), 'REF'));
    for (const name of names) expect(deleted).not.toContain(name);
  });
});
