/**
 * #6013 (cor:api:050:02, :050:03 built-as) — `globalSearch` agentTask App admission is direct-first:
 *  1. Apps whose only match is the App part of a task URN (the BROAD tier) never take an admitted-App slot from an App
 *     holding a direct match (title, handle, or a URN that reaches the handle), however many of them sort first.
 *  2. Broad Apps still fill the result budget the direct candidates leave.
 *  3. An App the read gate denies takes no admission slot in either pass and is absent from hits and `total`.
 *  4. The hard scan bound (`maxScanned`) bounds both passes together, so a broad query stays bounded.
 *  5. (#6345 BLIND) An App the direct pass admitted keeps its App-only tasks, and the broad pass never judges or counts it
 *     again: the gate is asked once per App, and the scan bound is not spent twice on one App.
 *  6. (#6345 LOCAL) Both bounds are shared: a search admits at most `admittedApps` Apps across both passes (direct first),
 *     and no page asks the gate about more Apps than the scan bound has left.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { taskSearchLimits } from '../../../../platform/lib/global-search/entities.js';
import { globalSearch } from '../../../../platform/lib/global-search/index.js';
import type { SearchPrincipal } from '../../../../platform/lib/global-search/types.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';


const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let admin: { id: string };

const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id);
/** An App in `org` whose id sorts by `prefix` (the admission walk goes in App-id order) and whose urn ends in `slug`. */
const mkApp = (prefix: string, slug: string) =>
  db.app.create({ data: { id: `${prefix}${generateId()}`.slice(0, 32), organizationId: org.id, name: slug, urn: `${org.urn}:${slug}` } });
const mkTask = (appId: string, title: string) =>
  db.agentTask.create({ data: { id: generateId(), appId, title, createdBy: admin.id, ownerUserId: admin.id } as any, select: { id: true } });
/** `n` Apps that sort before every other App, each matching `term` on its urn only (an unrelated task title). */
async function broadCrowd(term: string, n: number): Promise<Array<{ appId: string; taskId: string }>> {
  const out: Array<{ appId: string; taskId: string }> = [];
  for (let i = 0; i < n; i++) {
    const a = await mkApp(`0000000${i}`, `${term}-crowd${i}`);
    out.push({ appId: a.id, taskId: (await mkTask(a.id, `unrelated filler ${i}`)).id });
  }
  return out;
}
const gateOnly = (gate: (appId: string) => Promise<boolean>): SearchPrincipal => ({
  viewerUserId: admin.id,
  isPlatformAdmin: false,
  accessibleMemoryIds: [],
  orgIds: [],
  viewerOrgIds: [],
  taskReadGate: gate,
});
async function withLimits<T>(limits: Partial<typeof taskSearchLimits>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...taskSearchLimits };
  Object.assign(taskSearchLimits, limits);
  try {
    return await fn();
  } finally {
    Object.assign(taskSearchLimits, saved);
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const sfx = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'adm-org', urn: `adm-org-${sfx}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 96_013, githubUsername: `admin6013-${sfx}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

describe('#6013 item 1: App-only URN matches never displace a direct match from admission', () => {
  it('a crowd of broad Apps that sorts first does not shut out a later App with a direct title match (the reported case)', async () => {
    await withLimits({ page: 2, admittedApps: 2 }, async () => {
      const crowd = await broadCrowd('quartzneedle', 3);
      const later = await mkApp('ffffffff', 'later');
      const direct = await mkTask(later.id, 'quartzneedle direct title');
      const r = await Q.globalSearch({}, { query: 'quartzneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, { db, userId: admin.id, roles: ['READER'] } as Context);
      expect(ids(r)).toContain(direct.id);
      expect(r.hits.find((h: any) => h.id === direct.id).matchedField).toBe('name');
      // Broad hits still fill the room the direct App left, from the Apps the broad pass admitted: one, the first in App-id
      // order, since the direct App took one of the two admission slots (#6345 LOCAL F1), and nothing else.
      expect(ids(r).sort()).toEqual([direct.id, crowd[0]!.taskId].sort());
    });
  });

  it('the same holds for a direct HANDLE match, against Apps whose urn holds the handle text', async () => {
    await withLimits({ page: 2, admittedApps: 2 }, async () => {
      // Crowd urns end in `…:at7-crowd<i>`: a broad (App-only) match for the term `AT7`; their tasks carry no handle.
      await broadCrowd('at7', 3);
      const later = await mkApp('ffffffff', 'later');
      const t = await db.agentTask.create({
        data: { id: generateId(), appId: later.id, title: 'no term in title', handle: 'AT7', taskNumber: 7, createdBy: admin.id, ownerUserId: admin.id } as any,
        select: { id: true },
      });
      const r = await globalSearch(db, { query: 'AT7', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(async () => true));
      expect(ids(r)).toContain(t.id);
      // The exact handle ranks first (cor:api:050:02).
      expect(r.hits[0]!.id).toBe(t.id);
    });
  });
});

describe('#6013 item 2: broad Apps fill only what direct candidates leave', () => {
  it('with no direct match at all, broad Apps are admitted and their tasks are hits', async () => {
    await withLimits({ page: 2, admittedApps: 2 }, async () => {
      const crowd = await broadCrowd('onlybroad', 3);
      const r = await globalSearch(db, { query: 'onlybroad', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(async () => true));
      // Two Apps admitted by the broad pass (the bound), in App-id order.
      expect(ids(r).sort()).toEqual(crowd.slice(0, 2).map((c) => c.taskId).sort());
      expect(r.hits.every((h) => h.matchedField === 'urn')).toBe(true);
    });
  });
});

describe('#6013 item 3: a denied App takes no admission slot and contributes nothing', () => {
  it('a denied direct App that sorts first takes no slot from a readable direct App, and is in neither hits nor total', async () => {
    await withLimits({ page: 1, admittedApps: 1 }, async () => {
      const denied = await mkApp('00000000', 'denied');
      const tDenied = await mkTask(denied.id, 'gatedneedle denied');
      const ok = await mkApp('ffffffff', 'ok');
      const tOk = await mkTask(ok.id, 'gatedneedle readable');
      const gate = async (appId: string) => appId !== denied.id;
      const r = await globalSearch(db, { query: 'gatedneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      expect(ids(r)).toEqual([tOk.id]);
      expect(ids(r)).not.toContain(tDenied.id);
      expect(r.total).toBe(1);
    });
  });

  it('a denied broad App takes no broad slot: the next readable broad App fills it, and the denied one is in neither hits nor total', async () => {
    await withLimits({ page: 1, admittedApps: 1 }, async () => {
      const crowd = await broadCrowd('deniedbroad', 2);
      const gate = async (appId: string) => appId !== crowd[0]!.appId;
      const r = await globalSearch(db, { query: 'deniedbroad', entityTypes: ['agentTask'], fields: ['urn'], limit: 200 }, gateOnly(gate));
      expect(ids(r)).toEqual([crowd[1]!.taskId]);
      expect(r.total).toBe(1);
    });
  });
});

describe('#6013 item 4: the scan bound covers both passes together', () => {
  it('the gate is asked about at most maxScanned App rows across the direct and the broad pass', async () => {
    await withLimits({ page: 1, admittedApps: 5, maxScanned: 3 }, async () => {
      // Two denied direct Apps that sort LAST, and four broad Apps that sort first: with a bound per pass, the broad walk
      // would ask about three fresh Apps after the direct walk asked about two.
      for (let i = 0; i < 2; i++) await mkTask((await mkApp(`fffffff${i}`, `scanneedle-d${i}`)).id, 'scanneedle direct');
      await broadCrowd('scanneedle', 4);
      let asked = 0;
      const gate = async () => {
        asked++;
        return false;
      };
      const r = await globalSearch(db, { query: 'scanneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      expect(r.total).toBe(0);
      // Two in the direct walk; the broad walk skips both and spends the one row left on the first crowd App.
      expect(asked).toBe(3);
    });
  });
});

describe('#6345 BLIND: an App matched by both passes', () => {
  it('an App admitted by the direct pass keeps its App-only tasks, though the broad pass admits its bound of other Apps first', async () => {
    await withLimits({ page: 2, admittedApps: 2 }, async () => {
      const crowd = await broadCrowd('bothneedle', 3);
      // Its urn holds the term too, so its second task matches on the App part of the URN only.
      const both = await mkApp('ffffffff', 'bothneedle-both');
      const direct = await mkTask(both.id, 'bothneedle direct title');
      const appOnly = await mkTask(both.id, 'unrelated sibling');
      const r = await globalSearch(db, { query: 'bothneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(async () => true));
      expect(ids(r)).toContain(appOnly.id);
      expect(ids(r).sort()).toEqual([direct.id, appOnly.id, crowd[0]!.taskId].sort());
    });
  });

  it('the broad pass does not spend the scan bound on an App the direct pass judged, and the gate is asked once per App', async () => {
    await withLimits({ page: 1, admittedApps: 5, maxScanned: 2 }, async () => {
      // Sorts first and matches both ways; the broad-only App sorts after it.
      const both = await mkApp('00000000', 'onceneedle-both');
      const tBoth = await mkTask(both.id, 'onceneedle direct title');
      const broadOnly = await mkApp('ffffffff', 'onceneedle-broad');
      const tBroad = await mkTask(broadOnly.id, 'unrelated filler');
      const asked = new Map<string, number>();
      const gate = async (appId: string) => {
        asked.set(appId, (asked.get(appId) ?? 0) + 1);
        return true;
      };
      const r = await globalSearch(db, { query: 'onceneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      // Counted twice, the both-ways App would spend the whole bound and the broad-only App would never be judged.
      expect(ids(r).sort()).toEqual([tBoth.id, tBroad.id].sort());
      expect(Object.fromEntries(asked)).toEqual({ [both.id]: 1, [broadOnly.id]: 1 });
    });
  });
});

describe('#6345 LOCAL: both bounds are shared by the two passes', () => {
  it('a search admits at most admittedApps Apps in all: direct Apps that fill it leave no slot for a broad App', async () => {
    await withLimits({ page: 2, admittedApps: 2 }, async () => {
      const crowd = await broadCrowd('sharedneedle', 2);
      const d1 = await mkTask((await mkApp('fffffff1', 'd1')).id, 'sharedneedle direct one');
      const d2 = await mkTask((await mkApp('fffffff2', 'd2')).id, 'sharedneedle direct two');
      const asked: string[] = [];
      const gate = async (appId: string) => {
        asked.push(appId);
        return true;
      };
      const r = await globalSearch(db, { query: 'sharedneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      expect(ids(r).sort()).toEqual([d1.id, d2.id].sort());
      // The broad walk never runs: no crowd App is asked about.
      expect(asked.filter((a) => crowd.some((c) => c.appId === a))).toEqual([]);
    });
  });

  it('a partial direct page leaves the broad walk only what is left of the scan bound', async () => {
    await withLimits({ page: 2, admittedApps: 5, maxScanned: 2 }, async () => {
      await broadCrowd('partialneedle', 2);
      await mkTask((await mkApp('ffffffff', 'direct')).id, 'partialneedle direct');
      let asked = 0;
      const gate = async () => {
        asked++;
        return true;
      };
      const r = await globalSearch(db, { query: 'partialneedle', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      // One in the direct walk (a partial page), one in the broad walk: never a full page of two past the bound.
      expect(asked).toBe(2);
      expect(r.total).toBe(2);
    });
  });

  it('an App the direct pass DENIED is not asked about again by the broad pass', async () => {
    await withLimits({ page: 1, admittedApps: 5, maxScanned: 2 }, async () => {
      const denied = await mkApp('00000000', 'deniedtwice-both');
      await mkTask(denied.id, 'deniedtwice direct title');
      const broadOnly = await mkApp('ffffffff', 'deniedtwice-broad');
      const tBroad = await mkTask(broadOnly.id, 'unrelated filler');
      const asked = new Map<string, number>();
      const gate = async (appId: string) => {
        asked.set(appId, (asked.get(appId) ?? 0) + 1);
        return appId !== denied.id;
      };
      const r = await globalSearch(db, { query: 'deniedtwice', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, gateOnly(gate));
      expect(ids(r)).toEqual([tBroad.id]);
      expect(Object.fromEntries(asked)).toEqual({ [denied.id]: 1, [broadOnly.id]: 1 });
    });
  });
});
