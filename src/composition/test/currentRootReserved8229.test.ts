/**
 * hadron-server#8229, security F1 on #8274 (Rico): before the move, the server reads a former-root ref as the current
 * root, so no ordinary door may mint the current root, or an organization or user under it would answer refs meant for
 * the moving organization. createOrganization and updateOrganization (a root rename) refuse it, in any case; the move
 * script's mint (`forRootMove`) is the only one admitted (`formerRoot8229.test.ts`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { ensureOrgPrincipal } from '../../modules/auth/lib/principal/mintPrincipal.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

/** Spelled out, not imported: the pins must fail on a server without the reservation for the reason they name. */
const NEW = 'us.amalit.ai';
const TAKEN = /is already taken/i;
let owner: { id: string };
const ctx = (): Context => ({ db, userId: owner.id, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { githubId: 8229274, githubUsername: 'root-reserve-owner', roles: [] } });
});

describe('#8274 F1: the current root of a move is not mintable by an ordinary door', () => {
  // Only the lower-case root: an upper-case one is refused earlier by the root-format check, so it cannot pin the pool.
  it('createOrganization refuses it as taken, and nothing is created', async () => {
    await expect(resolvers.Mutation.createOrganization({}, { name: 'Squatter', urn: NEW }, ctx())).rejects.toThrow(TAKEN);
    expect(await db.organization.count({ where: { urn: NEW } })).toBe(0);
    expect(await db.principal.count({ where: { name: NEW } })).toBe(0);
  });

  it('updateOrganization refuses a root rename to it, and the organization keeps its root', async () => {
    const org = (await resolvers.Mutation.createOrganization({}, { name: 'Acme', urn: 'acme.test' }, ctx())) as { id: string };
    await expect(resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: NEW }, ctx())).rejects.toThrow(TAKEN);
    expect(await db.organization.findUniqueOrThrow({ where: { id: org.id }, select: { urn: true } })).toEqual({ urn: 'acme.test' });
    expect(await db.principal.count({ where: { name: NEW } })).toBe(0);
  });

  it('a lookalike root is still free (control)', async () => {
    await expect(resolvers.Mutation.createOrganization({}, { name: 'Other', urn: 'us.amalit.example' }, ctx())).resolves.toBeTruthy();
  });
  // #8290 item 17: after the move the organization holds the current root, and the reservation must not stand in its way.
  describe('after the move, the organization that holds the current root', () => {
    const moved = async () => {
      const principal = await db.principal.create({ data: { name: NEW, kind: 'org' } });
      const org = await db.organization.create({ data: { id: generateId(), name: 'Moved', urn: NEW, principalId: principal.id } });
      await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
      return { org, principal };
    };

    it('updateOrganization with its root unchanged mints nothing and succeeds', async () => {
      const { org, principal } = await moved();
      await expect(resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: NEW, name: 'Renamed' }, ctx())).resolves.toBeTruthy();
      expect(await db.organization.findUniqueOrThrow({ where: { id: org.id }, select: { urn: true, name: true, principalId: true } }))
        .toEqual({ urn: NEW, name: 'Renamed', principalId: principal.id });
      expect(await db.principal.count({ where: { name: NEW } })).toBe(1);
    });

    it('the principal backfill passes it by: it already holds its principal', async () => {
      const { org, principal } = await moved();
      await expect(ensureOrgPrincipal(db, { id: org.id, urn: NEW, principalId: principal.id })).resolves.toBeUndefined();
      expect(await db.principal.count({ where: { name: NEW } })).toBe(1);
    });
  });
});
