/**
 * #470 (cor:api:100:01): the engine path the MCP admin takes (`accessibleMemoryIds: null`, "see all"), where only
 * `leaveOutWhere` can leave an unrelated PUBLIC memory out, and an impersonated session, whose tie is bounded to its one org.
 * The surface-level cases are in `core/.../resolvers.searchLeavesOutUnrelatedPublic470.test.ts`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { unrelatedPublicWhere } from '../../../core/lib/auth/unrelatedPublicMemory.js';
import { globalSearch as runEngine } from './index.js';

const Q = resolvers.Query as any;
const TERM = 'zebrafishquux';
let acme: { id: string; urn: string };
let beta: { id: string; urn: string };
let loner: { id: string };
let admin: { id: string };
let betaMem: { id: string };
let ownMem: { id: string };

const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], limiterIdentity: { ip: '127.0.0.1' } }) as Context;
async function publicMemory(org: { id: string; urn: string }, slug: string) {
  const m = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'PUBLIC' } });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'doc', name: `${TERM} ${slug}`, nodeType: 'info', content: `${TERM} body` } });
  return m;
}
const memIds = async (c: Context) => (await Q.findNodes({}, { query: TERM }, c)).hits.map((h: any) => h.node.memoryId) as string[];

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  acme = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: `acme470e-${t}.example` } });
  beta = await db.organization.create({ data: { id: generateId(), name: 'beta', urn: `beta470e-${t}.example` } });
  loner = await db.user.create({ data: { id: generateId(), githubId: 4730, githubUsername: `lon-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 4731, githubUsername: `adm-${t}` } });
  betaMem = await publicMemory(beta, 'betapub');
  ownMem = await publicMemory(acme, 'ownpub');
});

describe('#470 the engine and an impersonated session', () => {
  it('an admin principal that holds `null` (see all) is filtered by the engine through leaveOutWhere, and only through it', async () => {
    const auth = { userId: loner.id, roles: ['ADMIN'], clientId: `u:${loner.id}` } as unknown as AuthContext;
    const ask = async (withLeaveOut: boolean) => {
      const principal = {
        viewerUserId: loner.id, isPlatformAdmin: true, accessibleMemoryIds: null, orgIds: null, viewerOrgIds: [],
        ...(withLeaveOut ? { leaveOutWhere: (await unrelatedPublicWhere(db, auth)) as Record<string, unknown> } : {}),
      };
      return (await runEngine(db, { query: 'pub', entityTypes: ['memory'], fields: ['name'] }, principal)).hits.map((h) => h.id);
    };
    expect(await ask(false)).toEqual(expect.arrayContaining([betaMem.id, ownMem.id])); // the control reaches them
    const left = await ask(true);
    for (const m of [betaMem, ownMem]) expect(left).not.toContain(m.id);
  });

  it('an impersonated session bounds the tie to its one shared org', async () => {
    const t = Date.now();
    const gamma = await db.organization.create({ data: { id: generateId(), name: 'gamma', urn: `gamma470e-${t}.example` } });
    const dual = await db.user.create({ data: { id: generateId(), githubId: 4732, githubUsername: `dual-${t}` } });
    for (const o of [acme, gamma]) await db.orgMember.create({ data: { id: generateId(), organizationId: o.id, userId: dual.id, role: 'READER' } });
    const gammaMem = await publicMemory(gamma, 'gammapub');
    expect(await memIds(ctxOf(dual.id))).toContain(gammaMem.id); // an organization of theirs owns it
    const imp = { ...ctxOf(dual.id), impersonation: { sessionId: 'x', actorUserId: admin.id, orgId: acme.id, expiresAt: new Date(Date.now() + 60_000) } } as Context;
    const seen = await memIds(imp);
    expect(seen).toContain(ownMem.id); // the shared org's own memory stays
    expect(seen).not.toContain(gammaMem.id); // another organization of the target is not a tie in this session
  });
});
