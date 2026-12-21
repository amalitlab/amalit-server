/**
 * #470 (cor:api:100:01, "Omitted, in a search"): a search that names no memory leaves out the PUBLIC memories the caller
 * has no tie to, for everyone (a platform admin included), on `globalSearch`, `findNodes` and the MCP `amalit_search` /
 * `amalit_find_nodes`. A search that names the memory still searches it; direct reads do not change.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';

const Q = resolvers.Query as any;
const TERM = 'zebrafishquux';

let ana: { id: string };
let admin: { id: string };
/** A platform admin in no organization: MCP then has no active org to default to, so its search is the unscoped `null` admin path. */
let loner: { id: string };
let acme: { id: string; urn: string };
let beta: { id: string; urn: string };
let betaMem: { id: string; urn: string };
let ownMem: { id: string; urn: string };
let subMem: { id: string; urn: string };

const ctxOf = (userId: string | undefined, roles: Context['roles'] = ['READER']): Context => ({ db, userId, roles, limiterIdentity: { ip: '127.0.0.1' } }) as Context;
const authOf = (userId: string, roles: string[]): AuthContext => ({ userId, roles, clientId: `u:${userId}` }) as unknown as AuthContext;

async function publicMemory(org: { id: string; urn: string }, slug: string) {
  const m = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'PUBLIC' },
  });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'doc', name: `${TERM} ${slug}`, nodeType: 'info', content: `${TERM} body` } });
  return m;
}

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  acme = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: `acme470-${t}.example` } });
  beta = await db.organization.create({ data: { id: generateId(), name: 'beta', urn: `beta470-${t}.example` } });
  ana = await db.user.create({ data: { id: generateId(), githubId: 4701, githubUsername: `ana-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 4702, githubUsername: `adm-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: acme.id, userId: ana.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: acme.id, userId: admin.id, role: 'READER' } });
  loner = await db.user.create({ data: { id: generateId(), githubId: 4703, githubUsername: `lon-${t}` } });
  betaMem = await publicMemory(beta, 'betapub');
  ownMem = await publicMemory(acme, 'ownpub');
  subMem = await publicMemory(beta, 'subpub');
  await db.memorySubscription.create({ data: { id: generateId(), memoryId: subMem.id, organizationId: acme.id } });
});

const nodeMemIds = async (c: Context, filter?: Record<string, unknown>, query: string | null = TERM) => {
  const r = await Q.findNodes({}, { query, ...(filter ? { filter } : {}) }, c);
  return r.hits.map((h: any) => h.node.memoryId ?? h.node.memory?.id) as string[];
};
const gsMemIds = async (c: Context, query = TERM) => {
  const r = await Q.globalSearch({}, { query, fields: ['name'] }, c);
  return r.hits.map((h: any) => h.id) as string[];
};

describe('#470 an unscoped search leaves out public memories without a tie', () => {
  it('globalSearch: Ana, an admin outside Beta and a signed-out caller find the tied memories only', async () => {
    for (const c of [ctxOf(ana.id), ctxOf(admin.id, ['ADMIN'])]) {
      const nodes = await Q.globalSearch({}, { query: TERM, entityTypes: ['node'], fields: ['name'] }, c);
      expect(nodes.hits.length).toBeGreaterThan(0); // the tied memories' nodes are found
      expect(nodes.hits.map((h: any) => h.memoryId)).not.toContain(betaMem.id);
      const ids = await Q.globalSearch({}, { query: 'pub', entityTypes: ['memory'], fields: ['name'] }, c).then((r: any) => r.hits.map((h: any) => h.id));
      expect(ids).not.toContain(betaMem.id);
    }
    const anon = await Q.globalSearch({}, { query: 'pub', entityTypes: ['memory'], fields: ['name'] }, ctxOf(undefined, []));
    expect(anon.hits).toEqual([]);
    expect(anon.total).toBe(0);
  });

  it('globalSearch: each tie keeps a public memory (owned, subscribed); the admin is not tied to Beta by the role', async () => {
    const ids = await Q.globalSearch({}, { query: 'pub', entityTypes: ['memory'], fields: ['name'] }, ctxOf(ana.id)).then((r: any) => r.hits.map((h: any) => h.id));
    expect(ids).toEqual(expect.arrayContaining([ownMem.id, subMem.id]));
    expect(ids).not.toContain(betaMem.id);
    const adminIds = await Q.globalSearch({}, { query: 'pub', entityTypes: ['memory'], fields: ['name'] }, ctxOf(admin.id, ['ADMIN'])).then((r: any) => r.hits.map((h: any) => h.id));
    expect(adminIds).toEqual(expect.arrayContaining([ownMem.id, subMem.id]));
    expect(adminIds).not.toContain(betaMem.id);
  });

  it('globalSearch: a public memory typed by id or URN finds nothing without a tie', async () => {
    for (const q of [betaMem.id, betaMem.urn]) {
      const r = await Q.globalSearch({}, { query: q, entityTypes: ['memory'] }, ctxOf(ana.id));
      expect(r.hits.map((h: any) => h.id)).not.toContain(betaMem.id);
    }
  });

  it('findNodes (a query, and no query) leaves it out for Ana and an admin; a named memory is still searched', async () => {
    for (const c of [ctxOf(ana.id), ctxOf(admin.id, ['ADMIN'])]) {
      expect(await nodeMemIds(c)).not.toContain(betaMem.id);
      expect(await nodeMemIds(c, undefined, null)).not.toContain(betaMem.id);
      expect(await nodeMemIds(c)).toEqual(expect.arrayContaining([ownMem.id, subMem.id]));
      expect(await nodeMemIds(c, { memoryRefs: [betaMem.id] })).toContain(betaMem.id);
      expect(await nodeMemIds(c, { memoryRefs: [betaMem.urn] })).toContain(betaMem.id);
      expect(await nodeMemIds(c, undefined, `hrn:mem:${betaMem.urn} doc`)).toContain(betaMem.id);
    }
    expect(await nodeMemIds(ctxOf(undefined, []))).not.toContain(betaMem.id);
  });

  it('direct reads still open the public memory', async () => {
    const r = await Q.memory({}, { ref: betaMem.id }, ctxOf(ana.id));
    expect(r?.id).toBe(betaMem.id);
  });
});

describe('#470 the MCP surfaces', () => {
  it('amalit_search leaves it out for Ana and for the MCP admin (null scope), and keeps the tied ones', async () => {
    for (const a of [authOf(ana.id, ['READER']), authOf(admin.id, ['ADMIN']), authOf(loner.id, ['ADMIN'])]) {
      const text = await createTestableMcpServer(a).callToolText('amalit_search', { query: 'pub', entityTypes: ['memory'], fields: ['name'] });
      expect(text).not.toContain(betaMem.urn);
      // The admin in no organization has no tie to any public memory: none is found (a role is not a tie).
      if (a.userId === loner.id) for (const m of [ownMem, subMem]) expect(text).not.toContain(m.urn);
      else expect(text).toContain(ownMem.urn);
    }
  });

  it('amalit_find_nodes allMemories leaves it out, and memoryUrn still searches it', async () => {
    for (const a of [authOf(ana.id, ['READER']), authOf(admin.id, ['ADMIN']), authOf(loner.id, ['ADMIN'])]) {
      const srv = createTestableMcpServer(a);
      const all = await srv.callToolText('amalit_find_nodes', { query: TERM, allMemories: true });
      expect(all).not.toContain(betaMem.urn);
      if (a.userId !== loner.id) expect(all).toContain(ownMem.urn);
      const named = await srv.callToolText('amalit_find_nodes', { query: TERM, memoryUrn: betaMem.urn });
      expect(named).toContain(betaMem.urn);
    }
  });
});

describe('#470 the remaining ties and carve-outs', () => {
  // Beta's PUBLIC memory reaches `member` only through an App: a read item on an Agent the App runs, and an AppMember row.
  // Nothing else ties them to it: not an org member, no subscription.
  async function appReach() {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    const member = await db.user.create({ data: { id: generateId(), githubId: 4710, githubUsername: `appm-${t}` } });
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 4711, githubUsername: `out-${t}` } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: beta.id, name: 'ag', urn: `${beta.urn}:ag`, visibility: 'ORGANIZATION' } });
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: betaMem.id, role: 'read' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: beta.id, name: 'beta app', urn: `${beta.urn}:app` } });
    await createDbAppAgent(db, app.id, agent.id);
    await createDbAppMember(db, app.id, member.id, 'member');
    return { member, outsider, app };
  }

  it('a public memory that reaches the caller only through an App they take part in is still found, and not for a stranger', async () => {
    const { member, outsider } = await appReach();
    expect(await nodeMemIds(ctxOf(member.id))).toContain(betaMem.id);
    expect(await nodeMemIds(ctxOf(outsider.id))).not.toContain(betaMem.id);
    const viaSearch = await Q.globalSearch({}, { query: 'betapub', entityTypes: ['memory'], fields: ['name'] }, ctxOf(member.id));
    expect(viaSearch.hits.map((h: any) => h.id)).toContain(betaMem.id);
  });

  it('a personal memory shared with the caller is still found (a share is a tie, and a personal memory is never left out)', async () => {
    const owner = await db.user.create({ data: { id: generateId(), githubId: 4712, githubUsername: `own-${Date.now()}` } });
    const personal = await db.memory.create({ data: { id: generateId(), organizationId: acme.id, urn: `${acme.urn}:p-${Date.now()}`, name: 'p', class: 'personal', userId: owner.id } });
    await db.node.create({ data: { id: generateId(), memoryId: personal.id, loc: 'doc', name: `${TERM} personal`, nodeType: 'info', content: `${TERM} body` } });
    await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: ana.id, grantorId: owner.id, role: 'reader' } });
    expect(await nodeMemIds(ctxOf(ana.id))).toContain(personal.id);
    expect(await nodeMemIds(ctxOf(admin.id))).not.toContain(personal.id); // not shared with them
  });

  it('a saved scope that lists the memory still searches it (it names it), on findNodes and globalSearch', async () => {
    const M = resolvers.Mutation as any;
    const scoper = await db.user.create({ data: { id: generateId(), githubId: 4713, githubUsername: `scp-${Date.now()}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: acme.id, userId: scoper.id, role: 'CONTRIBUTOR' } });
    const s = await M.createScope({}, { input: { name: 'lens470', organizationRef: acme.urn, memoryRefs: [betaMem.urn, ownMem.urn] } }, ctxOf(scoper.id));
    const r = await Q.findNodes({}, { query: TERM, scope: s.id }, ctxOf(scoper.id));
    expect(r.hits.map((h: any) => h.node.memoryId)).toEqual(expect.arrayContaining([betaMem.id, ownMem.id]));
    const g = await Q.globalSearch({}, { query: 'betapub', entityTypes: ['memory'], fields: ['name'], scope: s.id }, ctxOf(scoper.id));
    expect(g.hits.map((h: any) => h.id)).toContain(betaMem.id);
  });

  it('an App key answers as before: no unlinked public memory is listed, the one its Agent links still is', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: acme.id, name: 'kag', urn: `${acme.urn}:kag`, visibility: 'ORGANIZATION' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'key app', urn: `${acme.urn}:keyapp` } });
    await createDbAppAgent(db, app.id, agent.id);
    // A fresh context per call: the App-derived reach is memoised on the context.
    const keyCtx = () => ({ db, appId: app.id, roles: [], limiterIdentity: { ip: '127.0.0.1' } }) as unknown as Context;
    expect(await nodeMemIds(keyCtx())).toEqual([]); // a key never lists PUBLIC memories
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: betaMem.id, role: 'read' } });
    expect(await nodeMemIds(keyCtx())).toEqual([betaMem.id]); // the App's link is a tie; ownMem and subMem stay out
    // Ruling 0104: a key still reads a PUBLIC memory it names. A userless run is pinned in memorySearchTools.access.test.ts
    // ("without enumerating PUBLIC memories for a userless broad search").
    expect(await nodeMemIds(keyCtx(), { memoryRefs: [subMem.id] })).toContain(subMem.id);
  });
});
