/**
 * #9705: `stack.sh check` failed at `alpha-admin: unexpected or missing memory records`. The seed does create each stock
 * Worker's working memory (`<org>:<role>-working`, `seedE2eStockAgents`), but the catalog expected an org ADMIN to list it;
 * only the org OWNER does (cor:acl:010:01 R6, hadron-internal#130). This pins the catalog to the seed without a stack:
 * every working memory the seed creates is expected by the owners and by no admin, and the catalog names no other one.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { seedE2eStockAgents } from '../../modules/platform/test/e2eBootPrompt.js';

// The catalog lives in scripts/e2e, outside tsconfig's rootDir (src): load it by a computed path, as verify.mjs does at run time.
type Users = Record<string, { memories: string[] }>;
const catalogPath = '../../../scripts/e2e/catalog.ts';
let users: Users;

const salt = generateId();
const id = (name: string) => createHash('sha256').update(`${salt}:${name}`).digest('hex').slice(0, 32);
const org = 'e2e-alpha';
let seeded: string[];

beforeEach(async () => {
  users ??= ((await import(/* @vite-ignore */ catalogPath)) as { users: Users }).users;
  await cleanDb(db);
  const organizationId = (await db.organization.create({ data: { name: org, urn: org } })).id;
  const adminId = (await db.user.create({ data: { githubId: 970500, githubUsername: org, roles: ['READER'] } })).id;
  const appId = (await db.app.create({ data: { organizationId, urn: `${org}:team`, name: 'team', surfaces: ['chat'], createdBy: adminId } })).id;
  const systemMemoryId = (await db.memory.create({ data: { id: id('system'), organizationId, urn: `${org}:system`, name: 'system', class: 'system' } })).id;
  const appMemoryId = (await db.memory.create({ data: { id: id('app'), organizationId, appId, urn: `${org}:app`, name: 'app', class: 'app' } })).id;
  await seedE2eStockAgents(db, { org, organizationId, appId, systemMemoryId, appMemoryId, id, approvedAt: new Date() });
  seeded = (await db.memory.findMany({ where: { organizationId, urn: { endsWith: '-working' } } })).flatMap(m => (m.urn ? [m.urn] : [])).sort();
});

describe('#9705 the catalog and the seed agree on the Workers\' working memories', () => {
  it('the seed creates working memories, so the pin below is not vacuous', () => {
    expect(seeded).toEqual([`${org}:coordinator-working`, `${org}:qa-engineer-working`]);
  });

  // The hard-coded list above is the independent anchor: adding a stock role breaks it on purpose, to be updated with the catalog.
  it('each org OWNER expects exactly the seeded working memories (beta is seeded by the same call, with its own org prefix)', () => {
    expect(users['alpha-owner'].memories.filter(m => m.endsWith('-working')).sort()).toEqual(seeded);
    expect(users['beta-owner'].memories.filter(m => m.endsWith('-working')).sort()).toEqual(seeded.map(u => u.replace(org, 'e2e-beta')));
  });

  it('no other user expects one: an ADMIN does not list a Worker\'s working memory by the role', () => {
    for (const [handle, fixture] of Object.entries(users)) {
      if (handle === 'alpha-owner' || handle === 'beta-owner') continue;
      expect(fixture.memories.filter(m => m.endsWith('-working')), handle).toEqual([]);
    }
  });
});
