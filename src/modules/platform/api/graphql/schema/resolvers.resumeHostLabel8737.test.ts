/**
 * amalit-server#8737: the host a resume names is an opaque, self-reported label, compared with the one that last drove the
 * session by exact string (after trimming). A label that differs only in case or in a domain suffix is a different host to
 * the guard: a live session last driven from `Box` refuses a resume from `box` and from `box.local` with
 * SESSION_DRIVEN_ELSEWHERE, and `force` is the way through. The decision (Louis, #8737) is to document that, not to
 * normalise: folding case or stripping a suffix would admit a second machine that happens to share the label without `force`.
 * No behaviour change; this file pins the refusal so a normalising change goes red.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string, appId?: string): Context => ({ db, userId, appId, roles: ['READER'] }) as Context;

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return e as GraphQLError;
  }
  throw new Error('expected a refusal');
}

let app: { id: string; urn: string };
let holder: string;
let ada: string;

const start = (userId: string, workerRef: string, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef, plan: 'work', ...extra } }, ctx(userId));
const resume = (c: Context, input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, c);
const row = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const lastDriven = async (id: string): Promise<string | null> =>
  (await db.$queryRaw<Array<{ h: string | null }>>`SELECT last_driven_from_host AS h FROM sessions WHERE id = ${id}`)[0]!.h;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r8737-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(91, 'admin');
  holder = await u(92, 'holder');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r8737-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  ada = await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

describe('a live session last driven from `Box`: a label that differs in case or suffix is another host (#8737)', () => {
  it.each(['box', 'BOX', 'box.local', 'Box.local'])('refuses a resume from %s with SESSION_DRIVEN_ELSEWHERE naming Box, and changes nothing', async (label) => {
    const s = await start(holder, ada, { host: 'Box' });
    const before = await row(s.id);
    const e = await refusal(resume(ctx(holder), { host: label }));
    expect(e.extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: 'Box' });
    expect(await row(s.id)).toEqual(before);
    expect(await lastDriven(s.id)).toBeNull();
  });

  it.each(['box', 'box.local'])('passes from %s with force and records it beside Box; the exact label Box passes unprompted', async (label) => {
    const s = await start(holder, ada, { host: 'Box' });
    expect((await resume(ctx(holder), { host: 'Box' })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('Box');
    expect((await resume(ctx(holder), { host: label, force: true })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe(label);
    expect(await row(s.id)).toMatchObject({ host: 'Box' });
  });

  it('the recorded driver is compared as the last driver, so after a forced takeover to box.local, box.local passes and Box is refused', async () => {
    await start(holder, ada, { host: 'Box' });
    await resume(ctx(holder), { host: 'box.local', force: true });
    expect((await resume(ctx(holder), { host: 'box.local' })).outcome).toBe('RESUMED');
    expect((await refusal(resume(ctx(holder), { host: 'Box' }))).extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: 'box.local' });
  });

  it('a label with only surrounding whitespace around the same text is the same host (the one normalisation that exists: trim)', async () => {
    const s = await start(holder, ada, { host: 'Box' });
    expect((await resume(ctx(holder), { host: '  Box  ' })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('Box');
  });
});
