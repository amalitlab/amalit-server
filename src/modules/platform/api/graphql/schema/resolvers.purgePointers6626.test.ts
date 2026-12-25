/**
 * #6626 — the Agent purge refuses a target that live configuration points into, instead of clearing the pointer
 * through its `SetNull` foreign key and reporting `purgeable: true` with no blocker. Governing rule:
 * hrn:node:hadronmemory.com:specs:cor:dmo:010:04 ("a live Agent or memory is never removed; one that live data still
 * refers to is refused, with nothing removed for it"); the line between blocking and reporting is the FIT comment on
 * the issue (Victor) and the #5839 gate's split: live CONFIGURATION blocks, HISTORY stays and is stated in `leftInPlace`.
 *
 * Acceptance lines (the FIT's points 1 to 5), each pinned red first:
 *  1. each of four configuration pointers on a live referrer: `purgeable: false`, kind and count; an apply refuses whole;
 *  2. the same referrer purged in the same call: no blocker, and nothing reported as cleared;
 *  3. the same referrer soft-deleted: no blocker; the dry run counts the cleared pointer (`clears`); the apply nulls it;
 *  4. a `UsageEvent` on a node of the purged memory: no blocker; the event survives with `nodeId` null; `leftInPlace` says so;
 *  (Agent index pointers: the cases write the column directly, as a restore or an import could; one pin goes through the
 *  product path, `setAgentIndexRefs`, while the target is live.)
 *  5. a guard: every `SetNull` foreign key into nodes, channels, memories, agents and scopes (a scope cascades from its Agent) (migration-only keys included)
 *     is a blocker kind or a `leftInPlace` line.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { AGENT_PURGE_SETNULL_KEYS } from '../../../lib/agentPurge/purge.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

type Tomb = { id: string; urn: string; systemMemoryId: string };
type Count = { kind: string; count: number };

let org: { id: string; urn: string };
let orgAdmin: Context;
let platformAdmin: Context;

const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => e);
const purge = (refs: string[], apply?: boolean) =>
  M.purgeDeletedAgents({}, { input: { refs, ...(apply === undefined ? {} : { apply }) } }, platformAdmin);
const kinds = (counts: Count[]) => Object.fromEntries(counts.map((c) => [c.kind, c.count]));

let n = 0;
async function tombstone(name = `Doomed ${++n}`): Promise<Tomb> {
  const agent = await M.createAgent({}, { name, orgRef: org.urn }, orgAdmin);
  const row = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
  await M.deleteAgent({}, { ref: agent.id }, orgAdmin);
  return { id: row.id, urn: row.urn, systemMemoryId: row.systemMemoryId! };
}

/** A live Agent with its own (live) system memory. */
async function liveAgent(name: string) {
  const a = await M.createAgent({}, { name, orgRef: org.urn }, orgAdmin);
  return db.agent.findUniqueOrThrow({ where: { id: a.id } });
}

// The loc gets a suffix: a fresh system memory already holds nodes at the obvious addresses (`tasks`, `processes`).
const nodeIn = (memoryId: string, loc: string) => {
  const unique = `${loc}-${generateId().slice(-6).toLowerCase()}`;
  return db.node.create({ data: { id: generateId(), memoryId, loc: unique, name: unique, role: 'info' } });
};

/** The configuration pointers #6626 names. Each `plant` writes ONE live referrer pointing into the target's memory;
 *  `soften` retires that referrer (soft delete); `pointerOf` reads the pointer back. */
interface Case {
  kind: string;
  plant: (t: Tomb) => Promise<string>;
  soften: (referrerId: string) => Promise<void>;
  pointer: (referrerId: string) => Promise<string | null>;
}

const CASES: Case[] = [
  {
    kind: 'AGENT_INDEX_REF',
    plant: async (t) => {
      const other = await liveAgent('Index Agent');
      const node = await nodeIn(t.systemMemoryId, 'tasks');
      await db.agent.update({ where: { id: other.id }, data: { tasksIndexRef: node.id } });
      return other.id;
    },
    soften: async (id) => { await db.agent.update({ where: { id }, data: { deletedAt: new Date() } }); },
    pointer: async (id) => (await db.agent.findUniqueOrThrow({ where: { id } })).tasksIndexRef,
  },
  {
    kind: 'APP_DEFAULT_CHANNEL',
    plant: async (t) => {
      const root = await nodeIn(t.systemMemoryId, 'chats:team');
      const ch = await db.channel.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: root.loc, name: 'team', chatRootNodeId: root.id } });
      const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Chat App', urn: `${org.urn}:chat-${generateId().slice(-5).toLowerCase()}`, defaultChannelId: ch.id } });
      return app.id;
    },
    soften: async (id) => { await db.app.update({ where: { id }, data: { deletedAt: new Date() } }); },
    pointer: async (id) => (await db.app.findUniqueOrThrow({ where: { id } })).defaultChannelId,
  },
  {
    kind: 'ROLE_RULE_POINTER',
    plant: async (t) => {
      const other = await liveAgent('Rulebook Agent');
      const cfg = await db.memoryConfig.create({ data: { memoryId: other.systemMemoryId! } });
      const node = await nodeIn(t.systemMemoryId, 'author-task');
      const rule = await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec', authorTaskId: node.id, authorTaskRequired: true } });
      return rule.id;
    },
    // The rule is not itself soft-deletable: it is judged by the memory whose config holds it.
    soften: async (id) => {
      const rule = await db.nodeRoleRule.findUniqueOrThrow({ where: { id }, include: { config: true } });
      await db.memory.update({ where: { id: rule.config.memoryId }, data: { deletedAt: new Date() } });
    },
    pointer: async (id) => (await db.nodeRoleRule.findUniqueOrThrow({ where: { id } })).authorTaskId,
  },
  {
    kind: 'TEMPLATE_RULE_POINTER',
    plant: async (t) => {
      const tpl = await db.memoryConfigTemplate.create({ data: { name: `tpl-${generateId().slice(-5)}`, organizationId: org.id } });
      const node = await nodeIn(t.systemMemoryId, 'validation-task');
      const rule = await db.memoryConfigTemplateRule.create({ data: { templateId: tpl.id, role: 'spec', validationTaskId: node.id, validationTaskRequired: true } });
      return rule.id;
    },
    soften: async (id) => {
      const rule = await db.memoryConfigTemplateRule.findUniqueOrThrow({ where: { id } });
      await db.memoryConfigTemplate.update({ where: { id: rule.templateId }, data: { deletedAt: new Date() } });
    },
    pointer: async (id) => (await db.memoryConfigTemplateRule.findUniqueOrThrow({ where: { id } })).validationTaskId,
  },
];

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(-6).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `purge6626-${s}.example` }, select: { id: true, urn: true } });
  const owner = await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  orgAdmin = { db, userId: owner.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  const admin = await db.user.create({ data: { id: generateId(), name: 'pa', handle: `pa-${s}`, roles: ['ADMIN'] } });
  platformAdmin = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
});

describe('#6626 acceptance 1: a live configuration pointer refuses the purge', () => {
  for (const c of CASES) {
    it(`${c.kind}: the dry run reports it, the apply refuses whole, the pointer survives`, async () => {
      const t = await tombstone();
      const referrer = await c.plant(t);
      const before = await c.pointer(referrer);
      expect(before).not.toBeNull();

      const dry = await purge([t.id]);
      const target = dry.targets[0];
      expect(target.purgeable).toBe(false);
      expect(kinds(target.blockers)[c.kind]).toBe(1);
      expect(JSON.stringify(target.blockers)).not.toContain(referrer); // kind and count only, never the referrer

      const err = await refusal(purge([t.id], true));
      expect(err?.extensions?.code).toBe('AGENT_PURGE_REFUSED');
      expect(await db.agent.count({ where: { id: t.id } })).toBe(1);
      expect(await db.memory.count({ where: { id: t.systemMemoryId } })).toBe(1);
      expect(await c.pointer(referrer)).toBe(before);
    });
  }

  it('counts per referrer: two role rules pointing into the memory read 2', async () => {
    const t = await tombstone();
    await CASES[2].plant(t);
    await CASES[2].plant(t);
    expect(kinds((await purge([t.id])).targets[0].blockers).ROLE_RULE_POINTER).toBe(2);
  });

  it('a rule pointing through its description node blocks as well (all three pointer columns are judged)', async () => {
    const t = await tombstone();
    const other = await liveAgent('Rulebook Agent');
    const cfg = await db.memoryConfig.create({ data: { memoryId: other.systemMemoryId! } });
    const node = await nodeIn(t.systemMemoryId, 'describes');
    await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec', descriptionNodeId: node.id } });
    const tpl = await db.memoryConfigTemplate.create({ data: { name: 'tpl-desc', organizationId: org.id } });
    await db.memoryConfigTemplateRule.create({ data: { templateId: tpl.id, role: 'spec', descriptionNodeId: node.id } });
    const k = kinds((await purge([t.id])).targets[0].blockers);
    expect(k.ROLE_RULE_POINTER).toBe(1);
    expect(k.TEMPLATE_RULE_POINTER).toBe(1);
  });

  it('the second Agent index pointer (processes) blocks the same way', async () => {
    const t = await tombstone();
    const other = await liveAgent('Index Agent');
    const node = await nodeIn(t.systemMemoryId, 'processes');
    await db.agent.update({ where: { id: other.id }, data: { processesIndexRef: node.id } });
    expect(kinds((await purge([t.id])).targets[0].blockers).AGENT_INDEX_REF).toBe(1);
  });
});

describe('#6626 more pointer pins', () => {
  it('a role rule through its validation task and a template rule through its author task block as well', async () => {
    const t = await tombstone();
    const other = await liveAgent('Rulebook Agent');
    const cfg = await db.memoryConfig.create({ data: { memoryId: other.systemMemoryId! } });
    const validation = await nodeIn(t.systemMemoryId, 'validates');
    await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec', validationTaskId: validation.id, validationTaskRequired: true } });
    const tpl = await db.memoryConfigTemplate.create({ data: { name: 'tpl-author', organizationId: org.id } });
    const author = await nodeIn(t.systemMemoryId, 'authors');
    await db.memoryConfigTemplateRule.create({ data: { templateId: tpl.id, role: 'spec', authorTaskId: author.id, authorTaskRequired: true } });
    const k = kinds((await purge([t.id])).targets[0].blockers);
    expect(k.ROLE_RULE_POINTER).toBe(1);
    expect(k.TEMPLATE_RULE_POINTER).toBe(1);
  });

  it('an index pointer set through setAgentIndexRefs while the target was live blocks once the target is deleted', async () => {
    const target = await liveAgent('Base Agent');
    const holder = await liveAgent('Role Agent');
    const node = await nodeIn(target.systemMemoryId!, 'tasks-index');
    await M.setAgentIndexRefs({}, { ref: holder.id, tasksIndexRef: node.id }, orgAdmin);
    expect((await db.agent.findUniqueOrThrow({ where: { id: holder.id } })).tasksIndexRef).toBe(node.id);
    await M.deleteAgent({}, { ref: target.id }, orgAdmin);
    const dry = await purge([target.id]);
    expect(dry.targets[0].purgeable).toBe(false);
    expect(kinds(dry.targets[0].blockers).AGENT_INDEX_REF).toBe(1);
  });

  it('a refused target still reports its clears: a live holder blocks and a soft-deleted one is counted beside it', async () => {
    const t = await tombstone();
    await CASES[0].plant(t); // live: blocks
    const soft = await CASES[0].plant(t);
    await CASES[0].soften(soft); // soft-deleted: cleared
    const target = (await purge([t.id])).targets[0];
    expect(target.purgeable).toBe(false);
    expect(kinds(target.blockers).AGENT_INDEX_REF).toBe(1);
    expect(kinds(target.clears).AGENT_INDEX_REF).toBe(1);
  });

  for (const c of CASES) {
    it(`${c.kind}: every holder is live or cleared: two live and one soft-deleted holder read 2 and 1`, async () => {
      const t = await tombstone();
      await c.plant(t);
      await c.plant(t);
      await c.soften(await c.plant(t));
      const target = (await purge([t.id])).targets[0];
      expect(kinds(target.blockers)[c.kind]).toBe(2);
      expect(kinds(target.clears)[c.kind]).toBe(1);
    });
  }

  it('a system memory two named Agents share: clears are counted with the first target only, blockers on both', async () => {
    const a = await tombstone();
    const b = await tombstone();
    await db.agent.update({ where: { id: b.id }, data: { systemMemoryId: a.systemMemoryId } }); // both name one memory
    const soft = await CASES[0].plant(a);
    await CASES[0].soften(soft);
    const dry = await purge([a.id, b.id]);
    expect(kinds(dry.targets[0].clears).AGENT_INDEX_REF).toBe(1);
    expect(dry.targets[1].clears).toEqual([]);

    await CASES[0].plant(a); // a live holder: both targets name the memory, so both are refused with it
    const refusedRun = await purge([a.id, b.id]);
    expect(kinds(refusedRun.targets[0].blockers).AGENT_INDEX_REF).toBe(1);
    expect(kinds(refusedRun.targets[1].blockers).AGENT_INDEX_REF).toBe(1);
  });

  it('an apply records the cleared pointers in its audit row', async () => {
    const t = await tombstone();
    await CASES[0].soften(await CASES[0].plant(t));
    const applied = await purge([t.id], true);
    const audit = await db.agentPurgeAudit.findUniqueOrThrow({ where: { id: applied.auditId } });
    const entry = (audit.removed as Array<{ agentId: string; cleared: Count[] }>).find((e) => e.agentId === t.id)!;
    expect(kinds(entry.cleared).AGENT_INDEX_REF).toBe(1);
  });
});

describe('#6626 acceptance 2: a referrer purged in the same call does not block', () => {
  it('a role rule on the config of a system memory the same call removes: both go, nothing reported as cleared', async () => {
    const a = await tombstone();
    const b = await tombstone();
    const cfg = await db.memoryConfig.create({ data: { memoryId: b.systemMemoryId } });
    const node = await nodeIn(a.systemMemoryId, 'author-task');
    await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec', authorTaskId: node.id, authorTaskRequired: true } });

    const dry = await purge([a.id, b.id]);
    expect(dry.targets.map((t: any) => t.purgeable)).toEqual([true, true]);
    for (const t of dry.targets) expect(t.clears).toEqual([]); // it is removed, not cleared

    const applied = await purge([a.id, b.id], true);
    expect(applied.applied).toBe(true);
    expect(await db.agent.count({ where: { id: { in: [a.id, b.id] } } })).toBe(0);
    expect(await db.nodeRoleRule.count()).toBe(0);
  });

  it('an Agent in the same call that points its index into the target: both go, nothing reported as cleared', async () => {
    const a = await tombstone();
    const b = await tombstone();
    const node = await nodeIn(a.systemMemoryId, 'tasks');
    await db.agent.update({ where: { id: b.id }, data: { tasksIndexRef: node.id } });
    const dry = await purge([a.id, b.id]);
    expect(dry.targets.map((t: any) => t.purgeable)).toEqual([true, true]);
    for (const t of dry.targets) expect(t.clears).toEqual([]); // it is removed, not cleared
    expect((await purge([a.id, b.id], true)).applied).toBe(true);
  });
});

describe('#6626 acceptance 3: a soft-deleted referrer does not block, and the report counts what the apply clears', () => {
  for (const c of CASES) {
    it(`${c.kind}: purgeable, counted in clears, nulled by the apply`, async () => {
      const t = await tombstone();
      const referrer = await c.plant(t);
      await c.soften(referrer);

      const dry = await purge([t.id]);
      const target = dry.targets[0];
      expect(target.purgeable).toBe(true);
      expect(kinds(target.blockers)[c.kind]).toBeUndefined();
      expect(kinds(target.clears)[c.kind]).toBe(1);
      expect(await c.pointer(referrer)).not.toBeNull(); // a dry run changes nothing

      const applied = await purge([t.id], true);
      expect(applied.applied).toBe(true);
      expect(kinds(applied.targets[0].clears)[c.kind]).toBe(1);
      expect(await c.pointer(referrer)).toBeNull();
    });
  }

  it('a target nothing points into reports no clears', async () => {
    const t = await tombstone();
    expect((await purge([t.id])).targets[0].clears).toEqual([]);
  });
});

describe('#6626 acceptance 4: a UsageEvent keeps its record', () => {
  it('does not block; the event survives with nodeId null and its memoryId; leftInPlace says so', async () => {
    const t = await tombstone();
    const node = await nodeIn(t.systemMemoryId, 'used');
    const ev = await db.usageEvent.create({ data: { id: generateId(), type: 'read', nodeLoc: 'used', nodeId: node.id, memoryId: t.systemMemoryId } });

    const dry = await purge([t.id]);
    expect(dry.targets[0].purgeable).toBe(true);
    expect(dry.leftInPlace.some((l: string) => l.includes('usage_events') && l.includes('node_id'))).toBe(true);

    expect((await purge([t.id], true)).applied).toBe(true);
    const after = await db.usageEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(after.nodeId).toBeNull();
    expect(after.memoryId).toBe(t.systemMemoryId);
    expect(after.nodeLoc).toBe('used');
  });
});

describe('#6626 scope triggers: a live schedule or webhook on the Agent\'s scope', () => {
  /** A scope of the target Agent, and a schedule or webhook of another Agent that carries it (NULL scope means app). */
  async function trigger(t: Tomb, kind: 'schedule' | 'webhook', deletedAt: Date | null = null) {
    const scope = await db.scope.create({ data: { name: `scope-${generateId().slice(-5)}`, agentId: t.id } });
    const other = await liveAgent('Trigger Agent');
    if (kind === 'schedule') {
      const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Sched App', urn: `${org.urn}:s-${generateId().slice(-5).toLowerCase()}` } });
      const row = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: other.id, name: 'nightly', cron: '0 0 * * *', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', scopeId: scope.id, deletedAt } });
      return { id: row.id, scopeOf: async () => (await db.agentSchedule.findUniqueOrThrow({ where: { id: row.id } })).scopeId };
    }
    const row = await db.agentWebhook.create({ data: { id: generateId(), organizationId: org.id, appId: (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Hook App', urn: `${org.urn}:h-${generateId().slice(-5).toLowerCase()}` } })).id, agentId: other.id, name: 'hook', secret: 's', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', scopeId: scope.id, deletedAt } });
    return { id: row.id, scopeOf: async () => (await db.agentWebhook.findUniqueOrThrow({ where: { id: row.id } })).scopeId };
  }

  for (const kind of ['schedule', 'webhook'] as const) {
    it(`a live ${kind} blocks (SCOPE_TRIGGER): refused whole, its scope survives`, async () => {
      const t = await tombstone();
      const trig = await trigger(t, kind);
      const dry = await purge([t.id]);
      expect(dry.targets[0].purgeable).toBe(false);
      expect(kinds(dry.targets[0].blockers).SCOPE_TRIGGER).toBe(1);
      const err = await refusal(purge([t.id], true));
      expect(err?.extensions?.code).toBe('AGENT_PURGE_REFUSED');
      expect(await trig.scopeOf()).not.toBeNull();
    });

    it(`a soft-deleted ${kind} does not block; the dry run counts it in clears and the apply nulls its scope`, async () => {
      const t = await tombstone();
      const trig = await trigger(t, kind, new Date());
      const dry = await purge([t.id]);
      expect(dry.targets[0].purgeable).toBe(true);
      expect(kinds(dry.targets[0].clears).SCOPE_TRIGGER).toBe(1);
      expect((await purge([t.id], true)).applied).toBe(true);
      expect(await trig.scopeOf()).toBeNull();
    });
  }

  it('a schedule and a webhook on the same scope read 2', async () => {
    const t = await tombstone();
    await trigger(t, 'schedule');
    await trigger(t, 'webhook');
    expect(kinds((await purge([t.id])).targets[0].blockers).SCOPE_TRIGGER).toBe(2);
  });

  for (const kind of ['schedule', 'webhook'] as const) {
    it(`a live ${kind} on the scope of an Agent with NO system memory still blocks (the blocker is not tied to a memory)`, async () => {
      const t = await tombstone();
      await db.agent.update({ where: { id: t.id }, data: { systemMemoryId: null } });
      const trig = await trigger(t, kind);
      const dry = await purge([t.id]);
      expect(dry.targets[0].systemMemoryId).toBeNull();
      expect(dry.targets[0].purgeable).toBe(false);
      expect(kinds(dry.targets[0].blockers).SCOPE_TRIGGER).toBe(1);
      expect((await refusal(purge([t.id], true)))?.extensions?.code).toBe('AGENT_PURGE_REFUSED');
      expect(await trig.scopeOf()).not.toBeNull();
    });
  }

  it('a target with no scoped trigger reports no SCOPE_TRIGGER', async () => {
    const t = await tombstone();
    const target = (await purge([t.id])).targets[0];
    expect(kinds(target.blockers).SCOPE_TRIGGER).toBeUndefined();
    expect(kinds(target.clears).SCOPE_TRIGGER).toBeUndefined();
  });
});

describe('#6626 acceptance 5: no SetNull key into nodes, channels, memories, agents or scopes is unaccounted for', () => {
  it('every one is a blocker kind or a leftInPlace line in AGENT_PURGE_SETNULL_KEYS, and no entry is stale', async () => {
    // The live catalog, so a key declared only in migration SQL (never in schema.prisma) is seen too.
    const rows = await db.$queryRaw<Array<{ key: string }>>`
      SELECT child.relname || '.' || a.attname AS key
      FROM pg_constraint c
      JOIN pg_class child ON child.oid = c.conrelid
      JOIN pg_namespace cn ON cn.oid = child.relnamespace AND cn.nspname = current_schema()
      JOIN pg_class parent ON parent.oid = c.confrelid
      JOIN pg_namespace pn ON pn.oid = parent.relnamespace AND pn.nspname = current_schema()
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.confdeltype = 'n'
        AND parent.relname IN ('nodes', 'channels', 'memories', 'agents', 'scopes')`;
    const live = rows.map((r) => r.key).sort();
    expect(Object.keys(AGENT_PURGE_SETNULL_KEYS).sort()).toEqual(live);
  });
});
