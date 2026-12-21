/**
 * #7312 (P3 follow-ups of #7298's seats; cor:api:010:02 "Previewing it" and "The preview"): the platform collision rows of the
 * merge preview.
 *
 * - Item 1 (LOCAL F1): a read of the reviewer arm that fails for any reason but "the caller may not manage this App" rejects
 *   the preview; it never drops the row silently.
 * - Item 2 (BLIND F4, the test half): a deleted App lists no `app-security-reviewer` and no `app-memory-link` row.
 * - Item 4 (BLIND F2): the record gates run in bounded batches, so the reads in flight do not grow with the number of
 *   collisions a pair has. The rows listed, their fields and the error a failing read produces stay as they were (the
 *   gate's acceptance condition on the issue).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import { GATE_BATCH, readableUserMergeCollisions } from './userMergeCollisions.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';

let n: string;
let admin: string;
let source: string;
let target: string;
let org: { id: string; urn: string };

const person = async (h: string, roles: Array<'ADMIN' | 'READER'> = ['READER']) =>
  (await db.user.create({ data: { handle: `${h}-${n}`, roles } })).id;

beforeEach(async () => {
  await cleanDb(db);
  n = generateId().slice(-8);
  admin = await person('m7312-admin', ['ADMIN']);
  source = await person('m7312-source');
  target = await person('m7312-target');
  org = await db.organization.create({ data: { name: 'M7312', urn: `m7312-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'OWNER' } });
  for (const userId of [source, target]) await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'READER' } });
});

type Failure = (model: string, method: string, args: unknown[]) => boolean;

/**
 * The shared client behind a proxy that counts the model and raw reads in flight and fails the ones `fail` names. Only
 * this test's own caller context goes through it; the fixtures use the plain client. `latencyMs` holds every read that
 * long before it runs (#7423 F6), so reads that may overlap do overlap and the peak is the code's, not the timing's.
 */
function instrumented(fail: Failure = () => false, latencyMs = 0) {
  let inFlight = 0;
  let peak = 0;
  const track = (run: () => PromiseLike<unknown>) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    const held = latencyMs > 0 ? new Promise(resolve => setTimeout(resolve, latencyMs)) : Promise.resolve();
    return held.then(run).finally(() => { inFlight -= 1; });
  };
  const call = (model: string, method: string, fn: (...args: unknown[]) => PromiseLike<unknown>, self: object) =>
    (...args: unknown[]) => track(() => (fail(model, method, args) ? Promise.reject(new Error(`injected: ${model}.${method}`)) : fn.apply(self, args)));
  const proxy = new Proxy(db, {
    get(client, prop) {
      const value: unknown = Reflect.get(client, prop, client);
      if (typeof prop !== 'string') return value;
      if (prop === '$queryRaw') return call('$', prop, value as (...args: unknown[]) => PromiseLike<unknown>, client);
      if (typeof value === 'function') return (value as (...args: unknown[]) => unknown).bind(client);
      if (value === null || typeof value !== 'object' || prop.startsWith('$') || prop.startsWith('_')) return value;
      return new Proxy(value, {
        get(delegate, method) {
          const fn: unknown = Reflect.get(delegate, method, delegate);
          return typeof fn === 'function' && typeof method === 'string'
            ? call(prop, method, fn as (...args: unknown[]) => PromiseLike<unknown>, delegate)
            : fn;
        },
      });
    },
  });
  return { db: proxy as typeof db, peak: () => peak };
}

const asAdmin = (client: typeof db = db, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ db: client, userId: admin, roles: ['ADMIN'], ...extra } as AuthRequest);
const rows = (ctx: AuthRequest = asAdmin()) => readableUserMergeCollisions(ctx, source, target);

async function orgApp(name: string) {
  return db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } });
}
async function reviewedApp(name = 'reviewed') {
  const app = await orgApp(name);
  await db.appSecurityReviewer.createMany({ data: [{ appId: app.id, userId: source }, { appId: app.id, userId: target }] });
  return app;
}
async function knowledge(key: string) {
  return db.memory.create({ data: { name: key, urn: `${org.urn}:${key}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } });
}
async function link(appId: string, memoryId: string) {
  await db.appMemoryLink.createMany({ data: [{ appId, memoryId, attachedBy: source }, { appId, memoryId, attachedBy: target }] });
}

describe('#7312 item 1: a failing reviewer read rejects the preview', () => {
  it('rejects when the read of the App the caller may manage fails, and does not drop the row', async () => {
    const app = await reviewedApp();
    expect(await rows()).toEqual([{ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' }]);
    // Only the reviewer arm reads this App's record: the App arm reads the Apps of `app` and `app-memory-link` rows, here none.
    const failing = instrumented((model, method, [args]) =>
      model === 'app' && method.startsWith('find') && JSON.stringify(args ?? {}).includes(app.id));
    await expect(rows(asAdmin(failing.db))).rejects.toThrow(/^injected: app\.find/);
  });

  it('rejects when the person gate cannot read the caller’s session, and does not drop the row', async () => {
    const app = await reviewedApp();
    const session = await db.session.create({ data: { id: generateId(), userId: admin } });
    // A session with no worker passes the person gate: the row is listed.
    expect(await rows(asAdmin(db, { sessionId: session.id }))).toEqual([{ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' }]);
    const failing = instrumented((model, method) => model === 'session' && method === 'findFirst');
    await expect(rows(asAdmin(failing.db, { sessionId: session.id }))).rejects.toThrow('injected: session.findFirst');
  });
});

describe('#7312 item 4: the reviewer arm keeps the person gate of appSecurityReviewers', () => {
  it('lists no reviewer row to a worker-bound session, and lists it to the same person’s own session', async () => {
    const app = await reviewedApp();
    const sys = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'w-sys', urn: `${org.urn}:w-sys` } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'W', urn: `${org.urn}:w`, systemMemoryId: sys.id } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Wren', slug: 'wren', heldByUserId: admin } });
    const bound = await db.session.create({ data: { id: generateId(), appId: app.id, workerId: worker.id, agentId: agent.id, userId: admin } });
    const own = await db.session.create({ data: { id: generateId(), userId: admin } });
    expect(await rows(asAdmin(db, { sessionId: bound.id }))).toEqual([]);
    expect(await rows(asAdmin(db, { sessionId: own.id }))).toEqual([{ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' }]);
  });
});

describe('#7312 item 4: the batched reviewer gate admits exactly the Apps the caller manages (BLIND F2 of #7384)', () => {
  // Not a platform ADMIN: that role manages every organization App (planManagesApp), which would hide a gate that admits too much.
  async function orgAdmin() {
    const id = await person('m7312-orgadmin');
    await db.orgMember.create({ data: { organizationId: org.id, userId: id, role: 'ADMIN' } });
    return id;
  }
  async function strangersApp() {
    const stranger = await person('m7312-stranger');
    const app = await db.app.create({ data: { name: 'theirs', urn: `m7312-stranger-${n}:theirs`, ownerUserId: stranger } });
    // Both accounts are eligible reviewers of a person's App as its members (eligibleReviewers).
    await db.appMember.createMany({ data: [{ appId: app.id, userId: source, role: 'member' }, { appId: app.id, userId: target, role: 'member' }] });
    await db.appSecurityReviewer.createMany({ data: [{ appId: app.id, userId: source }, { appId: app.id, userId: target }] });
    return { app, stranger };
  }
  const reviewerRows = async (ctx: AuthRequest) => (await rows(ctx)).filter(r => r.kind === 'app-security-reviewer');

  it('lists the row of the App the caller manages and not that of a person’s App they do not, in one batch', async () => {
    const managed = await reviewedApp('managed');
    const { app: theirs, stranger } = await strangersApp();
    const caller = await orgAdmin();
    const asCaller = { db, userId: caller, roles: ['READER'] } as AuthRequest;
    expect(await reviewerRows(asCaller)).toEqual([{ kind: 'app-security-reviewer', resourceId: managed.id, rule: 'target-wins' }]);
    // The stranger's row is there to be withheld: its owner sees it.
    expect(await reviewerRows({ db, userId: stranger, roles: ['READER'] } as AuthRequest))
      .toEqual([{ kind: 'app-security-reviewer', resourceId: theirs.id, rule: 'target-wins' }]);
  });

  it('lists no reviewer row to an organization member without a manage role', async () => {
    await reviewedApp();
    const member = await person('m7312-member');
    await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'CONTRIBUTOR' } });
    expect(await reviewerRows({ db, userId: member, roles: ['READER'] } as AuthRequest)).toEqual([]);
  });

  it.each([
    ['an impersonated session', { impersonation: { adminUserId: 'x', targetUserId: 'y', orgId: 'z' } }],
    ['an App key', { appKeyId: 'k' }],
  ] as const)('lists no reviewer row to %s of a caller who manages the App', async (_label, extra) => {
    await reviewedApp();
    const caller = await orgAdmin();
    const asCaller = { db, userId: caller, roles: ['READER'] } as AuthRequest;
    expect(await reviewerRows(asCaller)).toHaveLength(1);
    expect(await reviewerRows({ ...asCaller, ...extra } as AuthRequest)).toEqual([]);
  });
});

describe('#7312 item 2: a deleted App lists no reviewer and no memory-link row', () => {
  it('drops the app-security-reviewer row once the App is deleted', async () => {
    const app = await reviewedApp();
    expect(await rows()).toEqual([{ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' }]);
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['uninstalled', async (appId: string) => { await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } }); }],
    ['in a deleted organization', async () => { await db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } }); }],
  ] as const)('drops the app-security-reviewer row once the App is %s (Riana, #7384)', async (_label, retire) => {
    const app = await reviewedApp();
    expect((await rows()).some(r => r.kind === 'app-security-reviewer')).toBe(true);
    await retire(app.id);
    expect((await rows()).some(r => r.kind === 'app-security-reviewer')).toBe(false);
  });

  it('drops the app-memory-link row once the App is deleted', async () => {
    const app = await orgApp('linked');
    const memory = await knowledge('linked-k');
    await link(app.id, memory.id);
    expect(await rows()).toEqual([{ kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: app.id }]);
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await rows()).toEqual([]);
  });
});

describe('#7312 item 4: the reads in flight do not grow with the collisions', () => {
  type Row = { kind: string; resourceId: string; rule: string; appId?: string };
  /** `count` org Apps, each colliding as an App, a reviewer list and a memory link, and as many Agent subscriptions. */
  async function collisions(count: number, tag: string) {
    const memory = await knowledge(`${tag}-k`);
    const expected: Row[] = [];
    for (let i = 0; i < count; i += 1) {
      const app = await reviewedApp(`${tag}-${i}`);
      await db.appMember.createMany({ data: [{ appId: app.id, userId: source, role: 'member' }, { appId: app.id, userId: target, role: 'member' }] });
      await link(app.id, memory.id);
      const sys = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${tag}-sys-${i}`, urn: `${org.urn}:${tag}-sys-${i}` } });
      const agent = await db.agent.create({ data: { organizationId: org.id, name: `${tag}-a-${i}`, urn: `${org.urn}:${tag}-a-${i}`, systemMemoryId: sys.id } });
      await db.agentSubscription.createMany({ data: [{ userId: source, agentId: agent.id, activatedAt: new Date() }, { userId: target, agentId: agent.id, activatedAt: new Date() }] });
      expected.push(
        { kind: 'app', resourceId: app.id, rule: 'target-wins' },
        { kind: 'agent-subscription', resourceId: agent.id, rule: 'strongest-live-subscription' },
        { kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' },
        { kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: app.id },
      );
    }
    return expected;
  }
  const byKey = (r: Row) => `${r.kind}:${r.resourceId}:${r.appId ?? ''}`;
  const sorted = (list: Row[]) => [...list].sort((a, b) => byKey(a).localeCompare(byKey(b)));

  it('lists every collision of a pair with many, and never has more than GATE_BATCH reads in flight', async () => {
    const few = await collisions(10, 'few');
    expect(sorted(await rows(asAdmin(instrumented().db)))).toEqual(sorted(few));
    const many = [...few, ...await collisions(30, 'many')];
    // #7423 F6 (BLIND of #7384): an absolute ceiling, not one run against another. Each read is held 30 ms, so every read
    // the code lets overlap does overlap: unbatched, the 40 App gates alone would hold 40 reads at once.
    const large = instrumented(() => false, 30);
    expect(sorted(await rows(asAdmin(large.db)))).toEqual(sorted(many));
    expect(many.length / 4).toBeGreaterThan(GATE_BATCH); // CONTROL: more gates per arm than one batch
    expect(large.peak()).toBeLessThanOrEqual(GATE_BATCH);
  });
});
