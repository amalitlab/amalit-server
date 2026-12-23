/**
 * #7987 (account usage S2) — a session records the account it runs on, once, at its start (Holger, QWL answer A, recorded as
 * Decided in the DRAFT rule proposed as cor:agt:140:06, Proposed and unminted). The label follows the collector's own rule
 * (cor:agt:140:01: 1 to 64 characters), trimmed.
 *
 * Pins: startSession writes the label; omitted is null; blank or too long refuses BAD_USER_INPUT before anything is written;
 * a resume of an OPEN session never writes one (S7: it neither overwrites a recorded label nor fills a missing one, so every
 * use of a session stays under its start account); a rotation that STARTS the next session records the label at that start;
 * the label is refused before a resume claim is spent.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let app: { id: string };
let holder: string;
let ada: string;

const start = (extra: Record<string, unknown> = {}, id = generateId()) =>
  M.startSession({}, { input: { id, tool: 'claude-code', appRef: app.id, workerRef: ada, plan: 'work', ...extra } }, ctx(holder));
const claim = (sessionId: string) => M.createResumeClaim({}, { sessionId }, ctx(holder));
const resume = (input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, ctx(holder));
const label = async (id: string) => ((await db.session.findUniqueOrThrow({ where: { id } })) as any).accountLabel as string | null;
const code = (p: Promise<unknown>) => p.then(() => null, (e: any) => e.extensions?.code ?? String(e));

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `l7987-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(71, 'admin');
  holder = await u(72, 'holder');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `l7987-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  ada = (await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } })).id;
  await serveEveryAgent(db);
});

describe('startSession records the account label once, at the start', () => {
  it('records the label, trimmed', async () => {
    const s = await start({ accountLabel: '  team-a ' });
    expect(await label(s.id)).toBe('team-a');
  });

  it('records null when no label is given', async () => {
    const s = await start();
    expect(await label(s.id)).toBeNull();
  });

  it('accepts 64 bytes and refuses 65, a blank label and an empty one, before anything is written', async () => {
    expect(await label((await start({ accountLabel: 'x'.repeat(64) })).id)).toBe('x'.repeat(64));
    await db.session.updateMany({ data: { endedAt: new Date() } });
    for (const bad of ['x'.repeat(65), '   ', '']) {
      const id = generateId();
      expect(await code(start({ accountLabel: bad }, id))).toBe('BAD_USER_INPUT');
      expect(await db.session.findUnique({ where: { id } })).toBeNull();
    }
  });

  it('holds the collector\'s rule: bytes not characters, no @, no control character, no unpaired surrogate (cor:agt:140:01)', async () => {
    // 21 three-byte characters are 63 bytes; 22 are 66 bytes though only 22 characters.
    expect(await label((await start({ accountLabel: '€'.repeat(21) })).id)).toBe('€'.repeat(21));
    await db.session.updateMany({ data: { endedAt: new Date() } });
    for (const bad of ['€'.repeat(22), 'ada@example.com', 'team\ta', 'team\u007fa', 'team\ud800a']) {
      const id = generateId();
      const err = await start({ accountLabel: bad }, id).then(() => null, (e: unknown) => e as { message: string; extensions?: { code?: string } });
      expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
      // The refusal never echoes the value: a refused label may be an email address.
      expect(err?.message).not.toContain(bad);
      expect(await db.session.findUnique({ where: { id } })).toBeNull();
    }
  });
});

describe('a resume never changes the label (S7)', () => {
  it('a resume of the open session carrying another label leaves the start label', async () => {
    const s = await start({ accountLabel: 'team-a' });
    await claim(s.id);
    const r = await resume({ accountLabel: 'team-b' });
    expect(r.outcome).toBe('RESUMED');
    expect(r.session.id).toBe(s.id);
    expect(await label(s.id)).toBe('team-a');
  });

  it('a resume of an open session that recorded no label does not fill one', async () => {
    const s = await start();
    const r = await resume({ accountLabel: 'team-b' });
    expect(r.outcome).toBe('RESUMED');
    expect(await label(s.id)).toBeNull();
  });

  it('a rotation records the label on the session it starts', async () => {
    const s = await start({ accountLabel: 'team-a' });
    await M.endSession({}, { id: s.id, handoff: 'h', resumeClaim: true }, ctx(holder));
    const r = await resume({ accountLabel: 'team-b' });
    expect(r.outcome).toBe('STARTED');
    expect(r.session.id).not.toBe(s.id);
    expect(await label(r.session.id)).toBe('team-b');
    expect(await label(s.id)).toBe('team-a');
  });

  it('an invalid label refuses before the claim is spent', async () => {
    const s = await start({ accountLabel: 'team-a' });
    await claim(s.id);
    expect(await code(resume({ accountLabel: ' ' }))).toBe('BAD_USER_INPUT');
    const c = await db.resumeClaim.findFirstOrThrow({ where: { sessionId: s.id } });
    expect(c.consumedAt).toBeNull();
    expect((await resume()).outcome).toBe('RESUMED');
  });
});
