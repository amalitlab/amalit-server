/**
 * #7448 — the measurement behind the acceptance: how long `createRegisterEntry` for an organization-owned "everyone" entry takes at N workers, and
 * the longest of the posts on that channel that overlapped the write (a post waits for the channel lock). A quiet post is the control.
 *
 * Not part of the suite: it runs only with `HADRON_MEASURE_7448=1` (and `HADRON_MEASURE_WORKERS`, a comma list, default 100,1000,5000), on a quiet host,
 * and writes a table to `HADRON_MEASURE_OUT` (default stdout). The load average at the start of each case is in the table: the numbers of
 * #6786 were taken at 32 to 55 and so are no benchmark.
 */
import { describe, it } from 'vitest';
import { loadavg } from 'node:os';
import { appendFileSync } from 'node:fs';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../platform/lib/channels.js';
import { appendChatMessage } from '../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../core/lib/nodeCrypto.js';

const M = resolvers.Mutation as unknown as {
  createRegisterEntry: (parent: object, args: { input: { ownerRef: string; channelRef: string } }, ctx: Context) => Promise<unknown>;
};
const RUNS = 3;
const SIZES = (process.env.HADRON_MEASURE_WORKERS ?? '100,1000,5000').split(',').map(Number);
const out = (line: string) => (process.env.HADRON_MEASURE_OUT ? appendFileSync(process.env.HADRON_MEASURE_OUT, line + '\n') : console.log(line));
const ms = (a: number, b: number) => Math.round(b - a);

describe.skipIf(!process.env.HADRON_MEASURE_7448)('#7448 measurement', () => {
  it.each(SIZES)('%i workers: createRegisterEntry (everyone, org-owned) against posts on the same channel', async (n) => {
    await cleanDb(db);
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    const org = await db.organization.create({ data: { id: generateId(), name: 'ms', urn: `ms-${t}` } });
    const admin = await db.user.create({ data: { id: generateId(), githubId: 744801, githubUsername: `ms-${t}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const mem = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
    });
    const ids = Array.from({ length: n }, () => generateId());
    await db.worker.createMany({ data: ids.map((id, i) => ({ ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: agent.id, name: `W${i}`, slug: `w${i}` })) });
    const channel = (await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:m', name: 'm', createdBy: admin.id })).channel;
    const ch = await db.channel.findUniqueOrThrow({ where: { id: channel.id } });
    const enc = await getMemoryEncryptionInfo(db, ch.memoryId);
    const post = () => appendChatMessage(db, { id: ch.chatRootNodeId, memoryId: ch.memoryId, loc: ch.loc }, enc,
      ({ tx, seq, msgNum }) => tx.node.create({ data: {
        id: generateId(), memoryId: ch.memoryId, loc: `${ch.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: ch.id,
        content: 'm', data: { mentions: [] },
      } }), { asChannel: true });
    const ctx = { db, userId: admin.id, roles: ['READER'] } as Context;

    const quiet: number[] = [];
    for (let i = 0; i < 10; i += 1) { const a = performance.now(); await post(); quiet.push(ms(a, performance.now())); }
    quiet.sort((a, b) => a - b);
    const quietMedian = (quiet[quiet.length / 2 - 1] + quiet[quiet.length / 2]) / 2; // 10 values: the mean of the two middle ones

    for (let run = 1; run <= RUNS; run += 1) {
      await db.registerEntry.deleteMany({ where: { channelId: ch.id } });
      await db.channelReadState.deleteMany({ where: { channelId: ch.id } });
      await db.channelMember.deleteMany({ where: { channelId: ch.id } }); // #8886: the mark's other home goes too
      const load = loadavg()[0].toFixed(1);
      const posts: Array<{ a: number; b: number }> = [];
      let stop = false;
      let posterError: unknown;
      const poster = (async () => {
        try { while (!stop) { const a = performance.now(); await post(); posts.push({ a, b: performance.now() }); } }
        catch (e) { posterError = e; stop = true; }
      })();
      await new Promise(r => setTimeout(r, 150));
      const w0 = performance.now();
      try { await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: ch.id } }, ctx); }
      catch (e) { stop = true; await poster; throw e; }
      const w1 = performance.now();
      await new Promise(r => setTimeout(r, 150));
      stop = true;
      await poster;
      if (posterError) throw posterError;
      const overlapping = posts.filter(p => p.a < w1 && p.b > w0).map(p => ms(p.a, p.b));
      const seeded = await db.channelReadState.count({ where: { channelId: ch.id } });
      out(`workers=${n} run=${run} load1=${load} write_ms=${ms(w0, w1)} longest_overlapping_post_ms=${overlapping.reduce((m, v) => Math.max(m, v), 0)} overlapping_posts=${overlapping.length} quiet_post_median_ms=${quietMedian} seeded=${seeded}`);
    }
  }, 600_000);
});
