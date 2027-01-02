/**
 * amalit-server#10026: the rename preview asks the SAME question as the mint about an `amalit.*` name. After #9896 the mint refuses every
 * amalit.* claim except the platform organization's own rename to exactly `amalit.ai` (`isPlatformOwnRename`, read from the stored row);
 * the preview must say the same, for the same inputs: free for that one organization and that one name, 'taken' for everything else, and
 * the shown word stays the existing TAKEN (no name, holder or reason added). Each row runs the preview, then the rename, and compares.
 *
 * Lives in `platform` (the preview) and uses `auth`'s pool and rename (the mint).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { OrganizationRenamePreview } from '../../../lib/org/organizationRenamePreview.js';

// The platform's current root and the name it is renamed to, as data: the server's code names neither.
const PLATFORM = 'hadronmemory.com';
const AMALIT = 'amalit.ai';

const as = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<OrganizationRenamePreview>>;
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ urn: string }>>;
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).name; }
};

let platformAdmin: { id: string };
let otherAdmin: { id: string };
let outsider: { id: string };
let platformOrgId: string;
let otherOrgId: string;

const preview = (orgId: string, urn: string, userId: string) => Q.organizationRenamePreview(null, { ref: orgId, urn }, as(userId));
const rename = (orgId: string, urn: string, userId: string) => M.updateOrganization(null, { ref: orgId, urn }, as(userId));
const nameBlockers = (p: OrganizationRenamePreview) => p.blockers.filter((b) => b.subject === 'NAME').map((b) => b.reason);

async function orgHolding(urn: string, admin: { id: string }) {
  const principal = await db.principal.create({ data: { name: urn, kind: 'org', status: 'active' } });
  const org = await db.organization.create({ data: { id: generateId(), name: urn, urn, principalId: principal.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  return org.id;
}

beforeEach(async () => {
  await cleanDb(db);
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 1002600 + n, githubUsername: `pv-${name}`, handle: `pv-${name}` } });
  platformAdmin = await mk(1, 'platform'); otherAdmin = await mk(2, 'other'); outsider = await mk(3, 'outsider');
  platformOrgId = await orgHolding(PLATFORM, platformAdmin);
  otherOrgId = await orgHolding('ordinary.example', otherAdmin);
});

describe('#10026 preview and rename, the same inputs (name x organization)', () => {
  it('the platform organization: amalit.ai previews free, and the rename then succeeds', async () => {
    const p = await preview(platformOrgId, AMALIT, platformAdmin.id);
    expect(nameBlockers(p)).toEqual([]);
    expect((await rename(platformOrgId, AMALIT, platformAdmin.id)).urn).toBe(AMALIT);
  });

  it('any other organization: amalit.ai previews taken, and the rename is refused', async () => {
    const p = await preview(otherOrgId, AMALIT, otherAdmin.id);
    expect(nameBlockers(p)).toEqual(['TAKEN']);
    expect(await codeOf(rename(otherOrgId, AMALIT, otherAdmin.id))).toBe('CONFLICT');
  });

  it('a platform admin previewing ANOTHER organization gets taken for amalit.ai (the caller decides nothing)', async () => {
    await db.orgMember.create({ data: { organizationId: otherOrgId, userId: platformAdmin.id, role: 'ADMIN' } });
    expect(nameBlockers(await preview(otherOrgId, AMALIT, platformAdmin.id))).toEqual(['TAKEN']);
    expect(await codeOf(rename(otherOrgId, AMALIT, platformAdmin.id))).toBe('CONFLICT');
  });

  it('the platform organization: every other amalit.* name, and the former root, stays taken, as the rename refuses it', async () => {
    for (const urn of ['amalit.com', 'us.amalit.ai', 'amalit.ai.x', 'amalit.eu.example']) {
      expect(nameBlockers(await preview(platformOrgId, urn, platformAdmin.id)), urn).toEqual(['TAKEN']);
      expect(await codeOf(rename(platformOrgId, urn, platformAdmin.id)), urn).toBe('CONFLICT');
    }
  });

  it('a name that is free stays free, for the platform organization and any other', async () => {
    expect(nameBlockers(await preview(platformOrgId, 'plain.example', platformAdmin.id))).toEqual([]);
    expect(nameBlockers(await preview(otherOrgId, 'amalitlab.example', otherAdmin.id))).toEqual([]);
  });

  it('spellings of the exception name: the preview and the rename agree, and neither opens a way the other closes', async () => {
    // validateOrgRoot refuses upper case and a trailing dot before any pool question, in both; the answer is the same word for each.
    for (const urn of ['AMALIT.AI', 'Amalit.ai', 'amalit.ai.', ' amalit.ai', 'amalit.ai\u200b', 'amalit.аi' /* Cyrillic a */]) {
      const p = await preview(platformOrgId, urn, platformAdmin.id);
      expect(p.blockers.length > 0, urn).toBe(true);
      expect(await codeOf(rename(platformOrgId, urn, platformAdmin.id)), urn).not.toBe('NO_ERROR');
      expect((await db.organization.findUniqueOrThrow({ where: { id: platformOrgId } })).urn, urn).toBe(PLATFORM);
    }
  });

  it('after the platform has renamed: amalit.ai is its own name (no change), and its former root is taken for everyone', async () => {
    await rename(platformOrgId, AMALIT, platformAdmin.id);
    expect(await preview(platformOrgId, AMALIT, platformAdmin.id)).toMatchObject({ currentUrn: AMALIT, blockers: [] });
    expect(nameBlockers(await preview(platformOrgId, PLATFORM, platformAdmin.id))).toEqual(['TAKEN']);
    expect(nameBlockers(await preview(otherOrgId, PLATFORM, otherAdmin.id))).toEqual(['TAKEN']);
    expect(nameBlockers(await preview(otherOrgId, AMALIT, otherAdmin.id))).toEqual(['TAKEN']);
  });

  it('a soft-deleted organization holding the platform root previews taken, as the mint refuses it', async () => {
    await db.organization.update({ where: { id: platformOrgId }, data: { deletedAt: new Date() } });
    const code = await codeOf(preview(platformOrgId, AMALIT, platformAdmin.id));
    // Either the preview's own gate refuses a deleted organization, or it answers taken: never free.
    if (code === 'NO_ERROR') expect(nameBlockers(await preview(platformOrgId, AMALIT, platformAdmin.id))).toEqual(['TAKEN']);
  });
});

describe('#10026 the access gate and the words are unchanged', () => {
  it('a caller who may not rename gets the refusal they get today, for amalit.ai as for any name', async () => {
    const ordinary = await codeOf(preview(platformOrgId, 'plain.example', outsider.id));
    expect(ordinary).not.toBe('NO_ERROR');
    expect(await codeOf(preview(platformOrgId, AMALIT, outsider.id))).toBe(ordinary);
    expect(await codeOf(rename(platformOrgId, AMALIT, outsider.id))).toBe(ordinary);
  });

  it('an organization that does not exist is refused as it is today', async () => {
    const today = await codeOf(preview('no-such-org', 'plain.example', platformAdmin.id));
    expect(today).not.toBe('NO_ERROR');
    expect(await codeOf(preview('no-such-org', AMALIT, platformAdmin.id))).toBe(today);
  });

  it('the answer adds no name, holder or reason: a taken amalit.ai is the same blocker as any taken name', async () => {
    await db.principal.create({ data: { name: 'held-elsewhere.example', kind: 'org', status: 'active' } });
    const held = await preview(otherOrgId, 'held-elsewhere.example', otherAdmin.id);
    const amalit = await preview(otherOrgId, AMALIT, otherAdmin.id);
    expect(amalit.blockers).toEqual(held.blockers);
    expect(JSON.stringify(amalit)).not.toMatch(/reserved|platform|hadronmemory/i);
  });
});

describe('#10026 one predicate', () => {
  it('the mint and the preview call the same function, isPlatformOwnRename, from the stored row', () => {
    const src = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
    const pool = src('../../../../auth/lib/principal/mintPrincipal.ts');
    const gate = src('../../../../auth/lib/org/organizationRenameGate.ts');
    const previewLib = src('../../../lib/org/organizationRenamePreview.ts');
    // Defined once, in the pool; the mint and the probe use it; the gate and the preview carry no copy of its rule.
    expect((pool.match(/function isPlatformOwnRename/g) ?? []).length).toBe(1);
    expect((pool.match(/isPlatformOwnRename\(/g) ?? []).length).toBeGreaterThanOrEqual(3); // the definition, the mint, the probe
    const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const copy of [code(gate), code(previewLib)]) {
      expect(copy).not.toMatch(/function isPlatformOwnRename/);
      expect(copy).not.toMatch(/amalit\.ai|READ_AS_ROOTS|FORMER_ORG_ROOTS/);
    }
    // The preview hands the organization it previews to the gate, and the gate to the probe: no caller value decides it.
    expect(code(previewLib)).toMatch(/organizationRootProblem\(tx, currentUrn, newUrn, organizationId\)/);
    expect(code(gate)).toMatch(/renamingOrganizationId/);
  });
});
