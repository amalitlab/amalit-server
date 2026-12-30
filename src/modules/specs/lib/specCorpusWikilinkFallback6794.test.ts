/**
 * #6794: what the read-side wikilink scan costs for bare targets that miss the corpus, and that bounding it changes no answer.
 *
 * Each distinct miss goes through the caller's resolver (`resolveNodeRefForCaller`): the bare loc in the corpus first, then the
 * node aliases, then the colon-qualified fallback. Measured on the code before this change, on a corpus of 200 distinct dangling
 * links: 4 statements per link for a short loc, 8 for a colon-qualified one (817 and 1617 in all). The scan now reads the
 * corpus's own facts once, not per link, and resolves the distinct links four at a time:
 *
 *   short loc          2 statements per distinct link   (was 4)
 *   colon-qualified    6 statements per distinct link   (was 8)
 *
 * The cost is still linear in the distinct links: what is left per link depends on the link (its own aliases, its own prefix).
 * The pins below are budgets, the measured numbers: a change that raises them is seen and argued for. They are upper bounds, not
 * equalities, because Prisma batches `findUnique` calls of one shape issued in the same tick, so a run may send fewer, and a batch could hide an added read of that kind.
 *
 * The three protections are checked with more targets of each kind than the scan resolves at once, and all in one scan:
 * the bare loc of a corpus node wins over a node alias at the same address (the scan answers it in its first pass, before any
 * lookup, and the resolver holds it too: a regression check, it does not exercise the bounded resolution); an address with two live
 * alias targets is not chosen; a target in a memory the caller cannot read reads exactly as one that is missing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { QueryCount3638 } from '../../../shared/test/diagnostics/queryCount3638.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { specBacklinksOf, specUnresolvedReferencesOf, WIKILINK_FALLBACK_CONCURRENCY } from '../api/graphql/schema/resolvers.specCorpus.js';

const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
const counter = new QueryCount3638();
(logged as unknown as { $on: (e: 'query', f: (q: { query: string }) => void) => void }).$on('query', (q) => counter.record(q.query));

let admin: { id: string };
let outsider: { id: string };
let org: { id: string; urn: string };
let draft: { id: string; urn: string };

const as = (client: unknown = db): Context => ({ workerCredential: null, db: client as Context['db'], userId: admin.id, roles: [] });
const spec = (loc: string, name: string, content: string | null) => db.node.create({
  data: { id: generateId(), memoryId: draft.id, loc, name, content, role: 'spec', nodeType: 'info' },
});
const N = WIKILINK_FALLBACK_CONCURRENCY * 2 + 1; // more targets of one kind than are resolved at once

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Fallback Org', urn: 'fallback6794.example' } });
  admin = await db.user.create({ data: { githubId: 679401, githubUsername: 'fb-admin', roles: [] } });
  outsider = await db.user.create({ data: { githubId: 679402, githubUsername: 'fb-outsider', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs-draft', draftCorpus: true }, as());
});

/** A corpus of one node per entry of `links`, each holding that link. */
async function corpusOf(links: string[]) {
  await spec('cor:a:010', 'Target', 'The target.');
  for (const [i, link] of links.entries()) await spec(`src:${String(i).padStart(3, '0')}:010`, `Source ${i}`, link);
}

/** Statements one `specUnresolvedReferencesOf` sends through the logged client, warm. */
async function statements(): Promise<number> {
  await specUnresolvedReferencesOf(as(logged), draft.id);
  counter.begin();
  await specUnresolvedReferencesOf(as(logged), draft.id);
  return counter.end().sqlCount;
}

describe('#6794 what a dangling bare link costs', () => {
  const marginal = async (link: (k: number) => string, from: number, to: number) => {
    await corpusOf(Array.from({ length: from }, (_, k) => `[[${link(k)}]]`));
    const few = await statements();
    for (let k = from; k < to; k++) await spec(`src:${String(k).padStart(3, '0')}:010`, `Source ${k}`, `[[${link(k)}]]`);
    const many = await statements();
    return (many - few) / (to - from);
  };
  // Each added source is a node too, and a node costs the scan nothing but its row in the corpus page: the marginal figure is per distinct link.

  it('a short loc costs at most 2 statements per distinct link', async () => {
    expect(await marginal((k) => `dangling-${k}`, 6, 12)).toBeLessThanOrEqual(2);
  });

  it('a colon-qualified loc costs at most 6 statements per distinct link', async () => {
    expect(await marginal((k) => `cor:gone${k}:010:01`, 6, 12)).toBeLessThanOrEqual(6);
  });

  it('a link cited by many nodes is resolved once', async () => {
    await corpusOf(['[[dangling-x]]']);
    const once = await statements();
    for (let k = 0; k < 8; k++) await spec(`dup:${k}:010`, `Dup ${k}`, '[[dangling-x]]');
    expect(await statements()).toBeLessThanOrEqual(once);
  });
});

/** Resolves when `active()` has read 0 at three turns of the event loop in a row; fails after 10 s rather than hang. */
async function untilIdle(active: () => number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (let idle = 0; idle < 3;) {
    if (Date.now() > deadline) throw new Error('the scan did not go idle within 10 s');
    await new Promise((resolve) => setImmediate(resolve));
    idle = active() === 0 ? idle + 1 : 0;
  }
}


describe('#6794 the distinct links are resolved a few at a time', () => {
  it(`at most ${WIKILINK_FALLBACK_CONCURRENCY} at once, and more than one`, async () => {
    await corpusOf(Array.from({ length: N * 2 }, (_, k) => `[[dangling-${k}]]`));
    let inFlight = 0, peak = 0;
    const slow = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== 'node') return value;
        return new Proxy(value as object, {
          get(delegate, method) {
            if (method !== 'findUnique') return Reflect.get(delegate, method);
            return async (args: unknown) => {
              inFlight += 1; peak = Math.max(peak, inFlight);
              await new Promise((resolve) => setTimeout(resolve, 15));
              try { return await (delegate as { findUnique: (a: unknown) => Promise<unknown> }).findUnique(args); } finally { inFlight -= 1; }
            };
          },
        });
      },
    });
    const rows = await specUnresolvedReferencesOf(as(slow), draft.id);
    expect(rows).toHaveLength(N * 2);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(WIKILINK_FALLBACK_CONCURRENCY);
  });

  it('a failing lookup surfaces, and no new lookups start after it', async () => {
    const TARGETS = 40;
    await corpusOf(Array.from({ length: TARGETS }, (_, k) => `[[dangling-${k}]]`));
    let calls = 0;
    // Every model call the scan makes through this client, in flight now. A lookup is a few such calls one after the other with only
    // microtasks between them, so when none is in flight at a turn of the event loop, nothing of the scan is running.
    let active = 0;
    const tracked = async <T>(run: () => Promise<T>): Promise<T> => { active += 1; try { return await run(); } finally { active -= 1; } };
    const fails = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof prop !== 'string' || prop.startsWith('$') || typeof value !== 'object' || value === null) return value;
        return new Proxy(value as object, {
          get(delegate, method) {
            const original = Reflect.get(delegate, method) as unknown;
            if (typeof original !== 'function') return original;
            const call = (args: unknown[]) => (original as (...a: unknown[]) => Promise<unknown>).apply(delegate, args);
            if (prop === 'node' && method === 'findUnique') {
              return (...args: unknown[]) => tracked(async () => {
                calls += 1;
                if (calls === 2) throw new Error('injected lookup failure');
                await new Promise((resolve) => setTimeout(resolve, 5));
                return call(args);
              });
            }
            return (...args: unknown[]) => tracked(() => call(args));
          },
        });
      },
    });
    await expect(specUnresolvedReferencesOf(as(fails), draft.id)).rejects.toThrow('injected lookup failure');
    // The workers that were in flight when the second lookup failed have finished (the scan waits for them), so this is every
    // lookup that was ever started. Then wait until the scan is idle: a pool that keeps taking items after the failure (the old
    // `Promise.all`) always has a call in flight until the 40 are done, so `calls` has grown by then; this one has not.
    const atRejection = calls;
    // Stopped early, whatever a lookup reads: a pool that goes on after the failure has started a call for nearly every target by now.
    // (The scan waits for the workers in flight, so this is the pin for a pool that keeps going; the wait below for one that rejects early.)
    expect(atRejection).toBeLessThan(TARGETS / 2);
    await untilIdle(() => active);
    expect(calls).toBe(atRejection);
  });
});

describe('#6794 the lookup protections hold with more targets than are resolved at once', () => {
  it('the bare loc of a corpus node wins over a node alias at the same address', async () => {
    const rule = await spec('cor:a:020', 'Rule', 'Another spec.');
    const sources: string[] = [];
    for (let k = 0; k < N; k++) {
      const loc = `held:${k}:010`;
      await spec(loc, `Held ${k}`, 'Holds its loc.');
      await db.urnAlias.create({ data: { urn: `${draft.urn}:${loc}`, entityType: 'NODE', entityId: rule.id, reason: 'RENAME' } });
      sources.push(`[[${loc}]]`);
    }
    await corpusOf(sources);
    const toRule = await specBacklinksOf(as(), draft.id, 'cor:a:020');
    expect(toRule.filter((r) => r.kind === 'WIKILINK')).toEqual([]);
    for (let k = 0; k < N; k++) {
      expect((await specBacklinksOf(as(), draft.id, `held:${k}:010`)).filter((r) => r.kind === 'WIKILINK')).toHaveLength(1);
    }
  });

  it('a node alias in the corpus is followed, and an address with two live alias targets is not chosen', async () => {
    const one = await spec('cor:a:030', 'One', 'x');
    const two = await spec('cor:a:040', 'Two', 'y');
    const links: string[] = [];
    for (let k = 0; k < N; k++) {
      await db.urnAlias.create({ data: { urn: `${draft.urn}:moved-${k}`, entityType: 'NODE', entityId: one.id, reason: 'RENAME' } });
      links.push(`[[moved-${k}]]`);
      for (const target of [one, two]) await db.urnAlias.create({ data: { urn: `${draft.urn}:twice-${k}`, entityType: 'NODE', entityId: target.id, reason: 'RENAME' } });
      links.push(`[[twice-${k}]]`);
    }
    await corpusOf(links);
    const followed = (await specBacklinksOf(as(), draft.id, 'cor:a:030')).filter((r) => r.kind === 'WIKILINK');
    expect(followed.map((r) => r.text).sort()).toEqual(Array.from({ length: N }, (_, k) => `[[moved-${k}]]`).sort());
    expect((await specBacklinksOf(as(), draft.id, 'cor:a:040')).filter((r) => r.kind === 'WIKILINK')).toEqual([]);
    const missing = (await specUnresolvedReferencesOf(as(), draft.id)).filter((r) => r.kind === 'WIKILINK');
    expect(missing.map((r) => r.text).sort()).toEqual(Array.from({ length: N }, (_, k) => `[[twice-${k}]]`).sort());
  });

  it('a target in a memory the caller cannot read reads exactly as a missing one, and a readable one does not', async () => {
    const hidden = await db.memory.create({ data: { id: generateId(), urn: `${org.urn}:secret`, name: 'Secret', class: 'private', organizationId: org.id, userId: outsider.id } });
    const open = await db.memory.create({ data: { id: generateId(), urn: `${org.urn}:open`, name: 'Open', class: 'knowledge', organizationId: org.id } });
    const addresses = (memoryUrn: string) => Array.from({ length: N }, (_, k) => `${memoryUrn}:t${k}`);
    await corpusOf([...addresses(hidden.urn), ...addresses(open.urn)].map((a) => `[[${a}]]`));
    const rows = async () => (await specUnresolvedReferencesOf(as(), draft.id)).filter((r) => r.kind === 'WIKILINK').map((r) => [r.targetLoc, r.reason]);
    const absent = await rows();
    for (let k = 0; k < N; k++) {
      await db.node.create({ data: { id: generateId(), memoryId: hidden.id, loc: `t${k}`, name: `Hidden ${k}` } });
      await db.node.create({ data: { id: generateId(), memoryId: open.id, loc: `t${k}`, name: `Open ${k}` } });
    }
    const present = await rows();
    // The hidden memory's rows change nothing; the readable one's now resolve and drop out of the report.
    expect(present.filter(([loc]) => String(loc).startsWith(hidden.urn))).toEqual(absent.filter(([loc]) => String(loc).startsWith(hidden.urn)));
    expect(absent.filter(([loc]) => String(loc).startsWith(hidden.urn))).toHaveLength(N);
    expect(absent.filter(([loc]) => String(loc).startsWith(open.urn))).toHaveLength(N);
    expect(present.filter(([loc]) => String(loc).startsWith(open.urn))).toEqual([]);
    // ...and the N rows are the hidden targets' own: nothing else is reported, so no row comes from a source that cites a readable one.
    expect(present).toHaveLength(N);
  });
});
