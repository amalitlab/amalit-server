/**
 * #8901: the hand-run rename of the stored node locs that hold white space, through the shared subtree mover.
 * Conditions (gate, CHECKED T3): the move takes a source loc with a space and no raw UPDATE is used; a collision stops
 * and asks (no suffix); soft-deleted rows stay untouched; the dry run writes nothing; the apply runs only the granted
 * mapping. QAHF = A: no node alias, so an old node address stops resolving. Reference scope per the gate's ruling
 * (issuecomment-8106918754).
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { resolveNodeRef } from '../../src/modules/core/lib/entityRef/nodeRef.js';
import { deriveEdgeLoc } from '../../src/modules/core/lib/edgeLoc.js';
import { despace, entryAddress, isMoveRefusal, main, plan, planMoves, respell, sha256, WHITESPACE_SQL } from './rename-space-locs-8901.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const ROOT = 'ren8901.example';
let org: { id: string };
let mem: { id: string; urn: string };
let other: { id: string; urn: string };
let app: { id: string };
let agent: { id: string };
let dir: string;

const node = (loc: string, over: Record<string, unknown> = {}, memoryId = mem.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `name of ${loc}`, content: `body of ${loc}`, ...over } as never });
const edge = (source: { id: string; loc: string }, target: { id: string; loc: string }) =>
  db.edge.create({ data: { id: generateId(), memoryId: mem.id, sourceId: source.id, targetId: target.id, loc: deriveEdgeLoc(source.loc, null, target.loc), locAuthored: false } });
const locOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).loc;

async function run(argv: string[], afterPlan?: () => Promise<void>) {
  const lines: string[] = [];
  const code = await main(argv, { env: process.env, log: (l) => lines.push(l), db: db as never, afterPlan });
  return { code, lines };
}
/** The dry run, writing its mapping; returns the path and the hash the grant would name. */
async function dryRun() {
  const out = join(dir, `m-${generateId()}.json`);
  const r = await run(['--out', out]);
  return { ...r, out, sha: sha256(readFileSync(out, 'utf8')) };
}
/** Every row the run may touch, as one comparable value. */
async function snapshot() {
  return {
    nodes: await db.node.findMany({ orderBy: { id: 'asc' }, select: { id: true, memoryId: true, loc: true, name: true, content: true, deletedAt: true, revSeq: true } }),
    edges: await db.edge.findMany({ orderBy: { id: 'asc' }, select: { id: true, loc: true } }),
    aliases: await db.urnAlias.count(),
    memories: await db.memory.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true, deletedAt: true } }),
    revisions: await db.nodeRevision.count(),
  };
}

beforeEach(async () => {
  await cleanDb(db);
  dir = mkdtempSync(join(tmpdir(), 'ren8901-'));
  org = await db.organization.create({ data: { id: generateId(), name: 'Rename Org', urn: ROOT } });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:m`, name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } });
  other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:o`, name: 'o', class: 'knowledge', visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:app`, name: 'App' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'ag', urn: `${ROOT}:agent`, organizationId: org.id, systemMemoryId: other.id } });
});

describe('#8901 the loc rule', () => {
  it('removes every white-space code point and nothing else', () => {
    expect(despace('my notes:sub\tpage')).toBe('mynotes:subpage');
    expect(despace('a\u00a0b:c\u3000d:e\ufefff')).toBe('ab:cd:ef');
    expect(despace('plain:loc-1.x_y')).toBe('plain:loc-1.x_y');
  });

  it("PostgreSQL's class is JavaScript's \\s, code point for code point", async () => {
    const js: number[] = [];
    for (let c = 1; c <= 0xffff; c++) if (!(c >= 0xd800 && c <= 0xdfff) && /\s/u.test(String.fromCharCode(c))) js.push(c);
    const rows = await db.$queryRaw<Array<{ c: number }>>`
      SELECT c FROM generate_series(1, 65535) c WHERE c NOT BETWEEN 55296 AND 57343 AND chr(c) ~ ${WHITESPACE_SQL} ORDER BY c`;
    expect(rows.map((r) => r.c)).toEqual(js);
  });

  it('plans shallowest first, each move from where its ancestors left it', () => {
    const rows = [
      { id: 'c', memoryId: 'm', memoryUrn: 'r:m', loc: 'a b:c d' },
      { id: 'a', memoryId: 'm', memoryUrn: 'r:m', loc: 'a b' },
      { id: 'k', memoryId: 'm', memoryUrn: 'r:m', loc: 'a b:k' },
      { id: 'x', memoryId: 'm', memoryUrn: 'r:m', loc: 'x:y z' },
    ];
    const { nodes, moves } = planMoves(rows);
    expect(moves).toEqual([
      { nodeId: 'a', memoryId: 'm', fromLoc: 'a b', toLoc: 'ab' },
      { nodeId: 'c', memoryId: 'm', fromLoc: 'ab:c d', toLoc: 'ab:cd' },
      { nodeId: 'x', memoryId: 'm', fromLoc: 'x:y z', toLoc: 'x:yz' },
    ]);
    expect(nodes.find((n) => n.nodeId === 'k')).toMatchObject({ newLoc: 'ab:k', move: false });
  });

  it('reads an entry URN in every spelling and rewrites it in the one it was written in', () => {
    for (const urn of ['hrn:node:r:m:a b:c', 'ama:node:r:m:a b:c', 'r:m:a b:c', 'hrn:node:r::m::a b::c']) expect(entryAddress(urn)).toBe('r:m:a b:c');
    expect(respell('hrn:node:r:m:a b:c', 'a b:c', 'ab:c')).toBe('hrn:node:r:m:ab:c');
    expect(respell('hrn:node:r::m::a b::c', 'a b:c', 'ab:c')).toBe('hrn:node:r::m::ab::c');
  });
});

describe('#8901 the dry run', () => {
  it('plans every renamed node, performs the moves in a transaction it rolls back, and writes nothing', async () => {
    const p = await node('my notes');
    await node('my notes:sub page');
    await node('my notes:keep');
    await node('tab\there');
    const before = await snapshot();
    const r = await dryRun();
    expect(r.code).toBe(0);
    expect(await snapshot()).toEqual(before);
    const mapping = JSON.parse(readFileSync(r.out, 'utf8'));
    expect(mapping.nodes.map((n: { oldLoc: string; newLoc: string }) => [n.oldLoc, n.newLoc])).toEqual([
      ['my notes', 'mynotes'], ['my notes:keep', 'mynotes:keep'], ['my notes:sub page', 'mynotes:subpage'], ['tab\there', 'tabhere'],
    ]);
    expect(mapping.refusals).toEqual([]);
    expect(r.lines[0]).toContain(`sha256=${r.sha}`);
    expect(r.lines.join('\n')).toContain(`node ${p.id} "my notes" -> "mynotes"`);
  });

  it('is deterministic: a second dry run of the same data hashes the same', async () => {
    await node('a b');
    await node('c d:e f');
    expect((await dryRun()).sha).toBe((await dryRun()).sha);
  });
});

describe('#8901 stop and ask: the plan refuses, and the apply writes nothing', () => {
  const refused = async (kind: string) => {
    const r = await dryRun();
    expect(r.code).toBe(3);
    expect(JSON.parse(readFileSync(r.out, 'utf8')).refusals.map((x: { kind: string }) => x.kind)).toContain(kind);
    const before = await snapshot();
    const a = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha]);
    expect(a.code).toBe(3);
    expect(await snapshot()).toEqual(before);
  };

  it('a live node already holds the new loc', async () => {
    await node('a b');
    await node('ab');
    await refused('occupied');
  });

  it('a soft-deleted node holds the new loc (it is left alone, not evicted)', async () => {
    await node('a b');
    await node('ab', { deletedAt: new Date() });
    await refused('occupied');
  });

  it('two renamed nodes would land on one loc', async () => {
    await node('a b');
    await node('a  b');
    await refused('duplicate-target');
  });

  it('the new loc is still not a valid loc', async () => {
    await node('a: :b');
    await refused('invalid-loc');
  });

  it('the move is under a Channel (the mover refuses a protected loc)', async () => {
    const root = await node('chats:team room');
    await db.channel.create({ data: { id: generateId(), memoryId: mem.id, loc: 'chats:team room', name: 'Team', chatRootNodeId: root.id } });
    await refused('move-refused');
  });

  it('node content cites an old address', async () => {
    await node('a b');
    await node('cites', { content: `see hrn:node:${ROOT}:m:a b for more` });
    await refused('citation');
  });

  it('node content cites an old address in the doubled-colon spelling (BLIND F4)', async () => {
    await node('a b:c');
    await node('cites', { content: `see hrn:node:${ROOT}::m::a b::c for more` });
    await refused('citation');
  });

  it('node content cites an old address with the memory root in another case (BLIND delta F2)', async () => {
    await node('a b');
    await node('cites', { content: `see hrn:node:${ROOT.toUpperCase()}:m:a b for more` });
    await refused('citation');
  });

  it('an automation pin names an old address', async () => {
    await node('a b');
    await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT}:m:other`, automationPin: { entry: `${ROOT}:m:a b` } } as never });
    await refused('citation');
  });

  it('an include reference targets an old loc', async () => {
    await node('a b');
    const includer = await node('includer', { content: '{{> a b}}' });
    await db.includeReference.create({ data: { includerId: includer.id, ordinal: 0, kind: 'loc', reference: 'a b', targetMemoryId: mem.id, targetLoc: 'a b', metadataGeneration: 1 } as never });
    await refused('citation');
  });
});

describe('#8901 the apply', () => {
  it('renames through the mover: descendants and derived edges follow, names and other rows stay, no node alias', async () => {
    const p = await node('my notes');
    const c = await node('my notes:sub page');
    const k = await node('my notes:keep');
    const o = await node('plain');
    const e = await edge(o, p);
    const elsewhere = await node('a b', {}, other.id);
    const gone = await node('dead one', { deletedAt: new Date() });
    const goneUnder = await node('my notes:old', { deletedAt: new Date() });
    const goneMemory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:x y`, name: 'xy', class: 'knowledge', visibility: 'ORGANIZATION', deletedAt: new Date() } });
    const before = await snapshot();
    const r = await dryRun();
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(r.out, 'utf8')).softDeletedUnderRenamed).toEqual([{ nodeId: goneUnder.id, memoryId: mem.id, loc: 'my notes:old' }]);
    const a = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha]);
    expect(a.code).toBe(0);

    expect([await locOf(p.id), await locOf(c.id), await locOf(k.id), await locOf(elsewhere.id)]).toEqual(['mynotes', 'mynotes:subpage', 'mynotes:keep', 'ab']);
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).name).toBe('name of my notes:sub page');
    expect((await db.edge.findUniqueOrThrow({ where: { id: e.id } })).loc).toBe('plain:rel:mynotes');
    expect(await db.urnAlias.findMany({ where: { entityType: 'EDGE', entityId: e.id }, select: { urn: true } })).toEqual([{ urn: `${ROOT}:m:plain:rel:my notes` }]);
    expect(await db.urnAlias.count({ where: { entityType: 'NODE' } })).toBe(0);
    // QAHF = A: the old address no longer resolves; the new one does.
    await expect(resolveNodeRef(db, `hrn:node:${ROOT}:m:my notes`)).rejects.toThrow();
    await expect(resolveNodeRef(db, `hrn:node:${ROOT}:m:mynotes:subpage`)).resolves.toEqual({ id: c.id });

    // Untouched: the unrenamed node, the soft-deleted rows (condition 3), the soft-deleted memory.
    const after = await snapshot();
    const unchanged = (s: typeof before) => s.nodes.filter((n) => [o.id, gone.id, goneUnder.id].includes(n.id));
    expect(unchanged(after)).toEqual(unchanged(before));
    expect(after.memories).toEqual(before.memories);
    expect(after.memories.find((m) => m.id === goneMemory.id)?.urn).toBe(`${ROOT}:x y`);
    // Every moved node got a revision, written as the script.
    expect(await db.nodeRevision.count({ where: { nodeId: { in: [p.id, c.id, k.id, elsewhere.id] }, editedByInfo: 'script:rename-space-locs-8901' } })).toBeGreaterThanOrEqual(4);

    const receipt = JSON.parse(a.lines.at(-1)!);
    expect(receipt).toMatchObject({ issue: 8901, mappingSha256: r.sha, before: { liveSpacedNodes: 4, softDeletedSpacedNodes: 2 }, after: { liveSpacedNodes: 0 } });
    expect(receipt.before.softDeletedSpacedNodes).toBe(receipt.after.softDeletedSpacedNodes);
    expect(receipt.after.nodes).toBe(receipt.before.nodes);
    expect(receipt.after.edges).toBe(receipt.before.edges);
  });

  it('writes the pointer references and only reports the records', async () => {
    const p = await node('flow start');
    const unstamped = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's1', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT}:m:flow start` } });
    const stamped = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's2', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT}:m:flow start`, entryNodeId: p.id } });
    const hook = await db.agentWebhook.create({ data: { id: generateId(), secret: generateId(), organizationId: org.id, appId: app.id, name: 'w', entryNodeUrn: `ama:node:${ROOT}::m::flow start` } });
    const run0 = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: `hrn:node:${ROOT}:m:flow start`, status: 'COMPLETED' } as never });
    const poll = await db.webFetchPollBinding.create({ data: { jobId: generateId(), sourceRunId: run0.id, organizationId: org.id, appId: app.id, entryNodeUrn: `hrn:node:${ROOT}:m:flow start`, url: 'https://example.test/w' } });
    const rev = await node('rev 1', {}, other.id);
    await db.agent.update({ where: { id: agent.id }, data: { publishedRevisionLoc: 'rev 1' } });

    const r = await dryRun();
    expect(r.code).toBe(0);
    const a = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha]);
    expect(a.code).toBe(0);

    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: unstamped.id } }))).toMatchObject({ entryNodeId: p.id, entryNodeUrn: `hrn:node:${ROOT}:m:flow start` });
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: stamped.id } }))).toMatchObject({ entryNodeId: p.id, entryNodeUrn: `hrn:node:${ROOT}:m:flow start` });
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: hook.id } })).entryNodeId).toBe(p.id);
    expect((await db.webFetchPollBinding.findUniqueOrThrow({ where: { jobId: poll.jobId } })).entryNodeUrn).toBe(`hrn:node:${ROOT}:m:flowstart`);
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).publishedRevisionLoc).toBe('rev1');
    expect(await locOf(rev.id)).toBe('rev1');
    expect((await db.appRun.findUniqueOrThrow({ where: { id: run0.id } })).entryNodeUrn).toBe(`hrn:node:${ROOT}:m:flow start`);

    const receipt = JSON.parse(a.lines.at(-1)!);
    expect(receipt.rewritten.map((w: { table: string; column: string }) => `${w.table}.${w.column}`).sort()).toEqual([
      'agent_schedules.entry_node_id', 'agent_webhooks.entry_node_id', 'agents.published_revision_loc', 'webfetch_poll_bindings.entry_node_urn',
    ]);
    expect(receipt.reportedCounts).toEqual({ 'app_runs.entry_node_urn': 1 });
  });

  it('finds an entry URN written in another case than the stored memory URN (BLIND F1)', async () => {
    const p = await node('flow start');
    const upper = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's', cron: '0 * * * *', entryNodeUrn: `HRN:node:${ROOT.toUpperCase()}:M:flow start` } });
    const r = await dryRun();
    expect(JSON.parse(readFileSync(r.out, 'utf8')).rewrites).toEqual([{ table: 'agent_schedules', id: upper.id, column: 'entry_node_id', from: null, to: p.id }]);
    expect((await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha])).code).toBe(0);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: upper.id } })).entryNodeId).toBe(p.id);
  });

  it('a pointer row changed after the re-plan stops the run, and nothing is written (BLIND F2)', async () => {
    const p = await node('flow start');
    const sched = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT}:m:flow start` } });
    const r = await dryRun();
    const before = await snapshot();
    const elsewhere = await node('elsewhere', {}, other.id);
    const a = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha], async () => {
      await db.agentSchedule.update({ where: { id: sched.id }, data: { entryNodeId: elsewhere.id } });
    });
    expect(a.code).toBe(3);
    expect(a.lines.join('\n')).toMatch(/refusal drift .*agent_schedules row/);
    expect(await locOf(p.id)).toBe('flow start');
    const after = await snapshot();
    expect(after.nodes.filter((n) => n.id !== elsewhere.id)).toEqual(before.nodes);
    expect(after.edges).toEqual(before.edges);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: sched.id } })).entryNodeId).toBe(elsewhere.id);
  });

  it('only the mover refusals stop and ask: a database fault fails the run instead (BLIND F3)', () => {
    expect(isMoveRefusal(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isMoveRefusal(Object.assign(new Error('deadlock detected'), { code: 'P2034' }))).toBe(false);
  });

  it('a database fault inside the run fails it (exit by throw), writes nothing and is no refusal (BLIND delta F1)', async () => {
    await node('a b');
    const r = await dryRun();
    const before = await snapshot();
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      // A fault the mover does not raise: any UPDATE of a node raises a plain PL/pgSQL error (SQLSTATE P0001).
      await pg.query(`CREATE FUNCTION ren8901_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$`);
      await pg.query('CREATE TRIGGER ren8901_fault BEFORE UPDATE ON nodes FOR EACH ROW EXECUTE FUNCTION ren8901_fault()');
      await expect(run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha])).rejects.toThrow(/injected fault/);
    } finally {
      await pg.query('DROP TRIGGER IF EXISTS ren8901_fault ON nodes').catch(() => undefined);
      await pg.query('DROP FUNCTION IF EXISTS ren8901_fault()').catch(() => undefined);
      await pg.end();
    }
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a mapping whose hash is not the granted one', async () => {
    await node('a b');
    const r = await dryRun();
    const before = await snapshot();
    expect((await run(['--apply', '--mapping', r.out, '--mapping-sha256', '0'.repeat(64)])).code).toBe(4);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses when the database no longer plans the granted mapping', async () => {
    await node('a b');
    const r = await dryRun();
    await node('c d');
    const before = await snapshot();
    expect((await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha])).code).toBe(4);
    expect(await snapshot()).toEqual(before);
  });

  it('a change after the re-plan rolls the whole run back', async () => {
    await node('a b');
    const second = await node('c d');
    const r = await dryRun();
    const before = await snapshot();
    const a = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha], async () => {
      await db.node.update({ where: { id: second.id }, data: { loc: 'c d2' } });
    });
    expect(a.code).toBe(3);
    const after = await snapshot();
    expect(after.nodes.filter((n) => n.id !== second.id)).toEqual(before.nodes.filter((n) => n.id !== second.id));
    expect(after.edges).toEqual(before.edges);
  });

  it('runs once: a second apply of the same mapping writes nothing', async () => {
    await node('a b');
    const r = await dryRun();
    expect((await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha])).code).toBe(0);
    const before = await snapshot();
    const again = await run(['--apply', '--mapping', r.out, '--mapping-sha256', r.sha]);
    expect(again.code).toBe(0);
    expect(again.lines.join('\n')).toContain('already applied');
    expect(await snapshot()).toEqual(before);
  });

  it('usage: refuses an argument it does not know, and an apply without its mapping and hash', async () => {
    expect((await run(['--force'])).code).toBe(2);
    expect((await run(['--apply'])).code).toBe(2);
    expect((await run(['--apply', '--mapping', 'x.json'])).code).toBe(2);
  });
});

describe('#8901 condition 1: no raw UPDATE of a loc', () => {
  it('the script moves through the mover and never writes nodes.loc or edges.loc itself', () => {
    const src = readFileSync(new URL('./rename-space-locs-8901.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/moveNodeSubtree\(tx, \{/);
    expect(src).not.toMatch(/UPDATE\s+"?(nodes|edges)"?\s/i);
    expect(src).not.toMatch(/\.(node|edge)\.update(Many)?\(/);
  });

  it("takes moveNode's locks first, in its order: memory structures, then the whole loc set, then each move (BLIND F5)", () => {
    const src = readFileSync(new URL('./rename-space-locs-8901.ts', import.meta.url), 'utf8');
    const at = (needle: string) => src.indexOf(needle);
    expect(at('await lockMemoryStructures(tx, memoryIds)')).toBeGreaterThan(0);
    expect(at('await lockMemoryStructures(tx, memoryIds)')).toBeLessThan(at('await acquireLockSet(tx, keys)'));
    expect(at('await acquireLockSet(tx, keys)')).toBeLessThan(at('for (const m of p.moves)'));
    expect(at('await lockAncestorsForCreate(tx, m.memoryId, m.toLoc)')).toBeLessThan(at('await moveNodeSubtree(tx, {'));
    // The key set holds, for every move, the destination ancestors, the source ancestors and the source itself.
    expect(src).toMatch(/ancestorLocs\(m\.toLoc\)[\s\S]{0,120}ancestorLocs\(m\.fromLoc\)[\s\S]{0,120}\{ memoryId: m\.memoryId, loc: m\.fromLoc \}/);
  });
});

describe('#8901 the production preflight (scripts/db/preflight/8901-space-loc-rename.sql)', () => {
  const SQL = readFileSync(new URL('./preflight/8901-space-loc-rename.sql', import.meta.url), 'utf8');
  /** Run the file as psql would (one simple-protocol batch) on the per-worker database. */
  async function preflight() {
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      const results = (await pg.query(SQL)) as unknown as Array<{ command: string; rows: Array<Record<string, unknown>> }>;
      return results.filter((r) => r.command === 'SELECT').map((r) => r.rows);
    } finally {
      await pg.end();
    }
  }

  it('is read-only: its transaction refuses a write, and it changes nothing', async () => {
    expect(SQL).toMatch(/^BEGIN TRANSACTION READ ONLY;$/m);
    expect(SQL.trimEnd().endsWith('ROLLBACK;')).toBe(true);
    expect(SQL.replace(/--.*$/gm, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|COPY)\b/i);
    await node('a b');
    const before = await snapshot();
    await preflight();
    expect(await snapshot()).toEqual(before);
  });

  it('uses the script white-space class, verbatim', () => {
    const literal = WHITESPACE_SQL.replace(/\\\\/g, '\\');
    const classes = [...SQL.matchAll(/'(\[\\t[^']*\])'/g)].map((m) => m[1]);
    expect(classes.length).toBeGreaterThan(5);
    expect(new Set(classes)).toEqual(new Set([literal]));
  });

  it('lists the same rows, stops and references the script plans', async () => {
    const p = await node('flow start');
    await node('flow start:sub page');
    const ab = await node('a b');
    await node('ab');
    await node('cites2', { content: `the doubled spelling hrn:node:${ROOT}::m::a b (BLIND F4)` });
    const cites3 = await node('cites3', { content: `the root in upper case: ${ROOT.toUpperCase()}:m:a b (BLIND delta F2)` });
    const gone = await node('flow start:old', { deletedAt: new Date() });
    const sched0 = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 's', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT}::m::flow start` } });
    await node('cites', { content: `see ${ROOT}:m:flow start:sub page` });
    const upper = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 'u', cron: '0 * * * *', entryNodeUrn: `hrn:node:${ROOT.toUpperCase()}:m:flow start` } });
    const [rows, softDeleted, references, [summary]] = await preflight();
    const script = await plan(db as never);
    expect(rows!.map((r) => [r.node_id, r.loc, r.new_loc])).toEqual(
      [...script.nodes].sort((x, y) => (x.oldLoc < y.oldLoc ? -1 : 1)).map((n) => [n.nodeId, n.oldLoc, n.newLoc]));
    expect(rows!.find((r) => r.loc === 'a b')!.stop).toMatch(/^STOP: occupied by live /);
    expect(rows!.find((r) => r.loc === 'flow start')).toMatchObject({ stop: 'ok', live_descendants: '1', deleted_descendants: '1', depth: 1 });
    expect(softDeleted).toEqual([{ kind: 'node', id: gone.id, memory_id: mem.id, address: 'flow start:old', under_a_renamed_node: true }]);
    // A citation is matched as text, so one that names `flow start:sub page` also names `flow start`: both stop.
    const sub = script.nodes.find((n) => n.oldLoc === 'flow start:sub page')!.nodeId;
    expect(references!.filter((r) => r.table === 'agent_schedules').map((r) => r.id).sort()).toEqual([upper.id, sched0.id].sort());
    expect(new Set(references!.map((r) => JSON.stringify([r.table, r.column, r.node_id, r.action])))).toEqual(new Set([
      JSON.stringify(['agent_schedules', 'entry_node_urn', p.id, 'rewrite: stamp entry_node_id']),
      JSON.stringify(['nodes', 'content', p.id, 'STOP']),
      JSON.stringify(['nodes', 'content', ab.id, 'STOP']),

      JSON.stringify(['nodes', 'content', sub, 'STOP']),
    ]));
    // The script stops on the same rows (two citations, one occupied target).
    expect(script.refusals.map((r) => r.kind).sort()).toEqual(['citation', 'citation', 'citation', 'citation', 'occupied']);
    expect(references!.filter((r) => r.table === 'nodes' && r.id === cites3.id).map((r) => r.node_id)).toEqual([ab.id]);
    expect(summary).toMatchObject({ live_spaced_nodes: '3', soft_deleted_spaced_nodes: '1' });
  });
});
