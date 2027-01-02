/**
 * hadron-internal#198 (cor:acl:110:02): `NodeRoleRule.sourceTemplate` and `MemoryConfigDefaultSkip.sourceTemplate` answer as the
 * template's own read does (`managedTemplate`, the manage gate of the template's owner), not as the memory's config does; so do the
 * raw `sourceTemplateId` and the id the RULE_LOCKED refusal carries (Xavier's ruling on the issue). One difference is deliberate: a
 * DELETED template is shown, with `deleted: true`, to a manager of its owner, where `memoryConfigTemplate` withholds it (the portal
 * and the CLI show 'template deleted'); a caller who does not manage the owner never sees it. Every row reads the config as a caller who passes the memory's gate, so a null cannot come
 * from a refused parent (the control rows).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { ruleLockedFor } from '../../modules/core/api/graphql/schema/resolvers.memoryConfig.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
async function gql(ctx: Partial<Context>, query: string, variables: Record<string, unknown> = {}) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult as unknown as { data: Record<string, any> | null; errors: { message: string }[] | undefined };
}
const as = (userId: string, extra: Partial<Context> = {}): Partial<Context> => ({ userId, ...extra });

const READ = `query($m: ID!) { memoryConfig(memoryRef: $m) {
  rules { role sourceTemplateId sourceTemplate { id name deleted } }
  defaultSkips { role field sourceTemplate { id name deleted } } } }`;
const TEMPLATE = `query($r: ID!) { memoryConfigTemplate(ref: $r) { id name } }`;

let org: string; let otherOrg: string;
let admin: string; let owner: string; let coManager: string; let bystander: string; let platformAdmin: string; let userTemplateOwner: string;
let orgMemory: string; let ownMemory: string;
let orgTemplate: string; let userTemplate: string; let deletedOrgTemplate: string; let serverTemplate: string; let purgedTemplate: string;
const ruleIds: Record<string, string> = {};

const user = async (roles: string[] = []) => (await db.user.create({ data: { id: generateId(), handle: `u${generateId()}`, roles: roles as never } })).id;
const template = (data: Record<string, unknown>) => db.memoryConfigTemplate.create({ data: { id: generateId(), ...data } as never }).then((t) => t.id);
const memory = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: 'Synthetic', urn: `m${generateId()}`, class: 'knowledge', visibility: 'ORGANIZATION', ...data } as never }).then((m) => m.id);

beforeEach(async () => {
  await cleanDb(db);
  org = (await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' } })).id;
  otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other.com' } })).id;
  [admin, owner, coManager, bystander, platformAdmin, userTemplateOwner] = [await user(), await user(), await user(), await user(), await user(['ADMIN']), await user()];
  await db.orgMember.createMany({ data: [
    { organizationId: org, userId: admin, role: 'ADMIN' },
    { organizationId: org, userId: owner, role: 'CONTRIBUTOR' }, // was an admin when the org template was applied; is none now
    { organizationId: org, userId: coManager, role: 'ADMIN' },
    { organizationId: org, userId: userTemplateOwner, role: 'ADMIN' },
    { organizationId: otherOrg, userId: bystander, role: 'ADMIN' },
  ] as never });
  const server = await db.hadronServer.create({ data: { id: generateId(), url: 'https://hc.test' } });
  orgTemplate = await template({ organizationId: org, name: 'org-default-secret-name' });
  userTemplate = await template({ ownerUserId: userTemplateOwner, name: 'user-template-name' });
  deletedOrgTemplate = await template({ organizationId: org, name: 'deleted-org-template', deletedAt: new Date() });
  serverTemplate = await template({ hadronServerId: server.id, name: 'server-template' });
  purgedTemplate = generateId(); // no row: a template that is not there
  // An org memory managed by the org's admins; and a memory its user owner manages (an org template applied while they could manage it).
  orgMemory = await memory({ organizationId: org, createdBy: admin });
  ownMemory = await memory({ ownerUserId: owner, createdBy: owner });
  for (const [memoryId, rules] of [
    [orgMemory, [['spec', orgTemplate], ['task', userTemplate], ['note', deletedOrgTemplate], ['plain', null], ['server', serverTemplate], ['gone', purgedTemplate]]],
    [ownMemory, [['spec', orgTemplate]]],
  ] as Array<[string, Array<[string, string | null]>]>) {
    const config = await db.memoryConfig.create({ data: { memoryId } });
    for (const [role, sourceTemplateId] of rules) {
      const r = await db.nodeRoleRule.create({ data: { configId: config.id, role, sourceTemplateId, locked: role === 'spec' || role === 'task' } });
      if (memoryId === orgMemory) ruleIds[role] = r.id;
    }
  }
  await db.memoryConfigDefaultSkip.createMany({ data: [
    { memoryId: orgMemory, role: 'spec', field: 'authorTask', templateId: orgTemplate },
    { memoryId: orgMemory, role: 'task', field: 'authorTask', templateId: userTemplate },
    { memoryId: ownMemory, role: 'spec', field: 'authorTask', templateId: orgTemplate },
  ] });
});

type Tpl = { id: string; name: string; deleted: boolean } | null;
type Out = { rules: Map<string, { sourceTemplateId: string | null; sourceTemplate: Tpl }>; skips: Map<string, Tpl> };
async function read(ctx: Partial<Context>, memoryId = orgMemory): Promise<Out> {
  const r = await gql(ctx, READ, { m: memoryId });
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  const cfg = r.data!.memoryConfig;
  return {
    rules: new Map(cfg.rules.map((x: any) => [x.role, { sourceTemplateId: x.sourceTemplateId, sourceTemplate: x.sourceTemplate }])),
    skips: new Map(cfg.defaultSkips.map((x: any) => [x.role, x.sourceTemplate])),
  };
}
const ownRead = async (ctx: Partial<Context>, ref: string) => (await gql(ctx, TEMPLATE, { r: ref })).data!.memoryConfigTemplate as { id: string; name: string } | null;
const impersonating = (userId: string): Partial<Context> => as(userId, { impersonation: { sessionId: generateId(), actorUserId: platformAdmin, orgId: org, expiresAt: new Date(Date.now() + 3_600_000) } as never });
const UPDATE = `mutation($r: ID!) { updateNodeRoleRule(ref: $r, input: { enabled: false }) { rule { id } } }`;
const DELETE = `mutation($r: ID!) { deleteNodeRoleRule(ref: $r) }`;
const UNLOCK = `mutation($r: ID!) { unlockNodeRoleRule(ref: $r) { rule { id } } }`;

describe('#198: the two sourceTemplate fields, and the id, answer as the template\'s own read does', () => {
  it('control: the managers read the whole config, so a null below is not a refused parent', async () => {
    expect([...(await read(as(admin))).rules.keys()].sort()).toEqual(['gone', 'note', 'plain', 'server', 'spec', 'task']);
    expect([...(await read(as(admin))).skips.keys()].sort()).toEqual(['spec', 'task']);
    expect([...(await read(as(owner), ownMemory)).rules.keys()]).toEqual(['spec']);
    expect([...(await read(as(owner), ownMemory)).skips.keys()]).toEqual(['spec']);
  });

  it('a memory\'s manager who no longer manages the org template gets null for its name, its id and its deleted flag, on a rule and on a skip', async () => {
    expect(await ownRead(as(owner), orgTemplate)).toBeNull();
    const out = await read(as(owner), ownMemory);
    expect(out.rules.get('spec')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    expect(out.skips.get('spec')).toBeNull();
    expect(JSON.stringify([...out.rules.values(), ...out.skips.values()])).not.toContain('org-default-secret-name');
    expect(JSON.stringify([...out.rules.values(), ...out.skips.values()])).not.toContain(orgTemplate);
  });

  it('an org admin (who manages the template\'s owner) gets the id, the name and the deleted flag; a missing template is null for everyone', async () => {
    const out = await read(as(admin));
    expect(out.rules.get('spec')).toEqual({ sourceTemplateId: orgTemplate, sourceTemplate: { id: orgTemplate, name: 'org-default-secret-name', deleted: false } });
    expect(out.skips.get('spec')).toEqual({ id: orgTemplate, name: 'org-default-secret-name', deleted: false });
    expect(out.rules.get('note')!.sourceTemplate).toEqual({ id: deletedOrgTemplate, name: 'deleted-org-template', deleted: true });
    expect(out.rules.get('plain')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    expect(out.rules.get('gone')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
  });

  it('a USER template applied by its owner: a co-manager of the memory gets null, the template\'s own owner gets it', async () => {
    expect(await ownRead(as(coManager), userTemplate)).toBeNull();
    const co = await read(as(coManager));
    expect(co.rules.get('task')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    expect(co.skips.get('task')).toBeNull();
    expect((await ownRead(as(userTemplateOwner), userTemplate))?.id).toBe(userTemplate);
    const applier = await read(as(userTemplateOwner));
    expect(applier.rules.get('task')).toEqual({ sourceTemplateId: userTemplate, sourceTemplate: { id: userTemplate, name: 'user-template-name', deleted: false } });
    expect(applier.skips.get('task')).toEqual({ id: userTemplate, name: 'user-template-name', deleted: false });
  });

  it('a server template: a platform admin gets it, an org admin does not', async () => {
    expect(await ownRead(as(admin), serverTemplate)).toBeNull();
    expect((await read(as(admin))).rules.get('server')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    const pa = await read(as(platformAdmin, { roles: ['ADMIN'] as never }));
    expect(pa.rules.get('server')).toEqual({ sourceTemplateId: serverTemplate, sourceTemplate: { id: serverTemplate, name: 'server-template', deleted: false } });
  });

  it('an impersonating caller is judged as the template\'s own read judges it: an org template stays visible to an impersonated org admin, a USER template is null', async () => {
    const asAdmin = impersonating(admin);
    expect((await ownRead(asAdmin, orgTemplate))?.id).toBe(orgTemplate);
    const out = await read(asAdmin);
    expect(out.rules.get('spec')).toEqual({ sourceTemplateId: orgTemplate, sourceTemplate: { id: orgTemplate, name: 'org-default-secret-name', deleted: false } });
    expect(out.skips.get('spec')).toEqual({ id: orgTemplate, name: 'org-default-secret-name', deleted: false });
    expect(out.rules.get('task')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    expect(out.skips.get('task')).toBeNull();
    const asApplier = impersonating(userTemplateOwner);
    expect(await ownRead(asApplier, userTemplate)).toBeNull();
    expect((await read(asApplier)).rules.get('task')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
    expect((await read(asApplier)).skips.get('task')).toBeNull();
  });

  it('two callers reading in the same tick each get their own answer (the batch is keyed per request)', async () => {
    const [a, b] = await Promise.all([read(as(admin)), read(as(coManager))]);
    expect(a.rules.get('spec')!.sourceTemplateId).toBe(orgTemplate);
    expect(b.rules.get('spec')!.sourceTemplateId).toBe(orgTemplate);
    expect(a.rules.get('task')!.sourceTemplateId).toBeNull();
    const [applier, other] = await Promise.all([read(as(userTemplateOwner)), read(as(coManager))]);
    expect(applier.rules.get('task')!.sourceTemplateId).toBe(userTemplate);
    expect(other.rules.get('task')!.sourceTemplateId).toBeNull();
  });

  it('a deleted template is shown with deleted: true to a manager of its owner and is null to a caller who does not manage it', async () => {
    expect((await read(as(admin))).rules.get('note')!.sourceTemplate).toEqual({ id: deletedOrgTemplate, name: 'deleted-org-template', deleted: true });
    expect(await ownRead(as(admin), deletedOrgTemplate)).toBeNull(); // memoryConfigTemplate withholds it: the one deliberate difference
    expect((await read(as(owner), ownMemory)).rules.get('spec')!.sourceTemplate).toBeNull();
  });

  it('a list of rules reads the templates in one query per tick, not one per rule', async () => {
    const many = await memory({ organizationId: org, createdBy: admin });
    const config = await db.memoryConfig.create({ data: { memoryId: many } });
    for (let i = 0; i < 12; i += 1) await db.nodeRoleRule.create({ data: { configId: config.id, role: `r${i}`, sourceTemplateId: i % 2 ? orgTemplate : userTemplate } });
    const spy = vi.spyOn(db.memoryConfigTemplate, 'findMany');
    try {
      await read(as(admin), many);
      expect(spy, 'one read of the named templates for the twelve rules').toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });
});

describe('#198: a server template\'s manager is never an impersonator', () => {
  it('an impersonated platform admin is shown no server template, as memoryConfigTemplate shows none', async () => {
    const ctx = impersonating(platformAdmin);
    expect(await ownRead(ctx, serverTemplate)).toBeNull();
    const out = await read(as(platformAdmin, { roles: ['ADMIN'] as never, impersonation: (impersonating(platformAdmin) as any).impersonation }));
    expect(out.rules.get('server')).toEqual({ sourceTemplateId: null, sourceTemplate: null });
  });
});

describe('#198: RULE_LOCKED names the source template only to a caller who may see it', () => {
  const codeOf = (r: Awaited<ReturnType<typeof gql>>) => (r.errors?.[0] as any)?.extensions;
  it('a co-manager of the memory refused on a rule locked by a template they do not manage: no template id in the refusal', async () => {
    const r = await gql(as(coManager), UPDATE, { r: ruleIds.task });
    expect(codeOf(r)?.code).toBe('RULE_LOCKED');
    expect(codeOf(r)?.sourceTemplateId).toBeNull();
    expect(JSON.stringify(r.errors)).not.toContain(userTemplate);
  });
  it('the template\'s manager is refused the same, with the id', async () => {
    const r = await gql(as(userTemplateOwner), UPDATE, { r: ruleIds.task });
    expect(codeOf(r)?.code).toBe('RULE_LOCKED');
    expect(codeOf(r)?.sourceTemplateId).toBe(userTemplate);
  });
  it('an org admin refused on the rule locked by the org template gets its id; the code and the text are as before for every caller', async () => {
    const r = await gql(as(admin), UPDATE, { r: ruleIds.spec });
    expect(codeOf(r)?.code).toBe('RULE_LOCKED');
    expect(codeOf(r)?.sourceTemplateId).toBe(orgTemplate);
    expect(r.errors?.[0]?.message).toContain('is locked by a required template');
  });
  it('the delete refusal names the template only to a caller who may see it', async () => {
    const co = await gql(as(coManager), DELETE, { r: ruleIds.task });
    expect(codeOf(co)?.code).toBe('RULE_LOCKED');
    expect(codeOf(co)?.sourceTemplateId).toBeNull();
    const applier = await gql(as(userTemplateOwner), DELETE, { r: ruleIds.task });
    expect(codeOf(applier)?.sourceTemplateId).toBe(userTemplate);
  });
  // The unlock refusal (`assertLockAuthority`) is reached only by a caller who manages the config without being an org admin, which no
  // fixture of a live org memory yields (chk_memory_owner_xor); it builds its refusal with the same helper, so the helper is pinned here.
  it('the helper every refusal site uses (update, delete, unlock) names the template to a manager of its owner only', async () => {
    const rule = { id: ruleIds.task, role: 'task', sourceTemplateId: userTemplate };
    const asOwner = await ruleLockedFor({ ...(as(userTemplateOwner) as any), db } as any, rule, 'Only an org admin can unlock the rule for role "task".');
    expect((asOwner.extensions as any).sourceTemplateId).toBe(userTemplate);
    const asOther = await ruleLockedFor({ ...(as(coManager) as any), db } as any, rule, 'Only an org admin can unlock the rule for role "task".');
    expect((asOther.extensions as any).sourceTemplateId).toBeNull();
    expect(asOther.message).toBe('Only an org admin can unlock the rule for role "task".');
  });
});
