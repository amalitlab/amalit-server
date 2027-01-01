/**
 * hadron-server#8229, security F1 on #8274 (Rico); amalit-server#9653: the server reads a former-root ref (`us.amalit.ai`)
 * as the root it stands for (`hadronmemory.com`), so no ordinary door may mint that root, or an organization or user under
 * it would answer refs meant for the platform's organization; nor the former root, which could never be addressed.
 * createOrganization and updateOrganization (a root rename) refuse both. The change manager kept the refusal of the root
 * on the condition that a fresh stack, the seed and the bootstrap can still create the organization: the seeds create
 * organizations by a direct write (`prisma/seed.ts`), and the bootstrap creates no organization
 * (`src/modules/auth/admin/mint-bootstrap-token.ts`), so neither passes these doors. The seed's route is pinned below.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { ensureOrgPrincipal } from '../../modules/auth/lib/principal/mintPrincipal.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

/** Spelled out, not imported: the pins must fail on a server without the reservation for the reason they name. */
const NEW = 'hadronmemory.com';
const FORMER = 'us.amalit.ai';
const TAKEN = /is already taken/i;
let owner: { id: string };
const ctx = (): Context => ({ db, userId: owner.id, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { githubId: 8229274, githubUsername: 'root-reserve-owner', roles: [] } });
});

describe('#8274 F1, #9653: the root and its former root are not mintable by an ordinary door', () => {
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

  it('the former root is refused at both doors too, and nothing is created', async () => {
    await expect(resolvers.Mutation.createOrganization({}, { name: 'Squatter', urn: FORMER }, ctx())).rejects.toThrow(TAKEN);
    const org = (await resolvers.Mutation.createOrganization({}, { name: 'Acme', urn: 'acme.test' }, ctx())) as { id: string };
    await expect(resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: FORMER }, ctx())).rejects.toThrow(TAKEN);
    expect(await db.organization.count({ where: { urn: FORMER } })).toBe(0);
    expect(await db.principal.count({ where: { name: FORMER } })).toBe(0);
  });

  it('a lookalike root is still free (control)', async () => {
    await expect(resolvers.Mutation.createOrganization({}, { name: 'Other', urn: 'hadronmemory.example' }, ctx())).resolves.toBeTruthy();
  });

  // The change manager's condition on #9653 (team chat #220929): the refusal stays only if a fresh stack can still create
  // the organization. The seed writes an organization directly (`prisma/seed.ts`), and the schema sync's principal
  // backfill (`prisma/post-push.sql`, the #692 block, run here as written) records its name; neither passes the mint.
  it('the seed route still creates the organization, and the schema sync backfills its principal', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Amalit', urn: NEW } });
    await db.$executeRaw`INSERT INTO principals (id, name, kind, status, released_at, created_at, updated_at)
      SELECT md5(random()::text || clock_timestamp()::text), lower(urn), 'org',
             CASE WHEN deleted_at IS NULL THEN 'active' ELSE 'released' END,
             deleted_at, (now() AT TIME ZONE 'utc'), (now() AT TIME ZONE 'utc')
      FROM organizations o WHERE principal_id IS NULL ON CONFLICT (name) DO NOTHING`;
    await db.$executeRaw`UPDATE organizations o SET principal_id = p.id
      FROM principals p WHERE p.kind = 'org' AND p.name = lower(o.urn) AND o.principal_id IS NULL`;
    const { principalId } = await db.organization.findUniqueOrThrow({ where: { id: org.id }, select: { principalId: true } });
    expect(await db.principal.findUniqueOrThrow({ where: { id: principalId! }, select: { name: true, status: true } }))
      .toEqual({ name: NEW, status: 'active' });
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
