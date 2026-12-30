/**
 * #1620 — the worker's own working memory in its boot prompt (QHT = A, cor:dmo:150:08) and the case warning in the cast
 * preview (QHU = B, cor:agt:020:02). Readings marked Proposed in the issue: the value is the memory's v2 URN; a read
 * never creates the memory; a start that cannot create it refuses with WORKER_MEMORY_UNAVAILABLE.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { emitEntityUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { composeWorkerPrompt, ensureWorkerMemoryForBind } from './resolvers.worker.js';
import { applyPlatformVariables, applyRecordedVariables, type PlatformVariableValues } from '../../../lib/personaDescription.js';
import { agentPlatformValues, noWorkerVariables } from '../../../lib/bootPrompt/variables.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { castNameCaseWarning } from '../../../lib/workerName.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let userId: string;
let appId: string;
let agentId: string;
let orgUrn: string;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'wm-org', urn: `wm-org-${suffix}.com` } });
  orgUrn = org.urn;
  const user = await db.user.create({ data: { id: generateId(), githubId: 98620, githubUsername: `wm-${suffix}`, roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'WM Agent', personaRole: 'engineer' }, ctx(userId));
  agentId = agent.id;
  await serveAgentBootPrompt(db, agentId, 'Write to {{worker.memory}}. You are {{worker.name}}.');
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'WM App', urn: `${org.urn}:team` } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  // #8882: this file pins a Worker with its own working memory, so the App has no main Agent (a main Agent's Workers work
  // in the App's shared memory; src/modules/team/test/mainAgentSharedMemory8882.test.ts).
  await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
});
afterEach(() => vi.restoreAllMocks());

const cast = (name: string) => M.castWorker({}, { appRef: appId, agentRef: agentId, name }, ctx(userId));
const start = (workerId: string) => M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, ctx(userId));
const memoryUrnOf = async (workerId: string) => {
  const w = await db.worker.findUniqueOrThrow({ where: { id: workerId }, select: { memoryId: true } });
  const m = await db.memory.findUniqueOrThrow({ where: { id: w.memoryId! }, select: { urn: true } });
  return emitEntityUrnV2('memory', m.urn);
};
const recordedValues = async (sessionId: string) =>
  (await db.servedPrompt.findFirstOrThrow({ where: { sessionId }, orderBy: { ordinal: 'desc' } })).variables as Record<string, string>;

describe('slice 1 — {{worker.memory}}', () => {
  it('1. fills with the bound worker\'s working memory, read from Worker.memoryId', async () => {
    const w = await cast('Ada');
    const row = await db.worker.findUniqueOrThrow({ where: { id: w.id } });
    const text = (await composeWorkerPrompt(ctx(userId), row)).text!;
    expect(text).toContain(`Write to ${await memoryUrnOf(w.id)}.`);
  });

  it('2. an aliased (collision-suffixed) memory renders its real URN, never a name-derived one', async () => {
    const w = await cast('Bea');
    const row = await db.worker.findUniqueOrThrow({ where: { id: w.id } });
    const aliased = await db.memory.create({
      data: {
        id: generateId(), organizationId: row.appId ? (await db.app.findUniqueOrThrow({ where: { id: appId } })).organizationId : null,
        urn: `${orgUrn}:wm-app-bea-abcd1234`, name: 'aliased', class: 'app', visibility: null, appId, userId: null,
      },
    });
    await db.worker.update({ where: { id: w.id }, data: { memoryId: aliased.id } });
    const text = (await composeWorkerPrompt(ctx(userId), await db.worker.findUniqueOrThrow({ where: { id: w.id } }))).text!;
    expect(text).toContain(`Write to ${emitEntityUrnV2('memory', `${orgUrn}:wm-app-bea-abcd1234`)}.`);
  });

  it('3. a worker with no memory gets one when its session starts, before the prompt is filled', async () => {
    const w = await cast('Cy');
    await db.worker.update({ where: { id: w.id }, data: { memoryId: null } });
    const session = await start(w.id);
    const urn = await memoryUrnOf(w.id);
    expect((await recordedValues(session.id))['worker.memory']).toBe(urn);
  });

  it('4. if creating the memory fails at start, the start refuses and leaves no session open', async () => {
    const w = await cast('Dee');
    await db.worker.update({ where: { id: w.id }, data: { memoryId: null } });
    vi.spyOn(db, '$transaction').mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(start(w.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' } });
    vi.restoreAllMocks();
    expect(await db.session.count({ where: { workerId: w.id } })).toBe(0);
    expect((await db.worker.findUniqueOrThrow({ where: { id: w.id } })).memoryId).toBeNull();
  });

  it('5. the bind records worker.memory and a later read shows the value it was served', async () => {
    const w = await cast('Eli');
    const session = await start(w.id);
    const urn = await memoryUrnOf(w.id);
    expect((await recordedValues(session.id))['worker.memory']).toBe(urn);
    await db.worker.update({ where: { id: w.id }, data: { memoryId: null } });
    expect((await recordedValues(session.id))['worker.memory']).toBe(urn);
  });

  it('6. the briefing carries a working-memory line even when the prompt never mentions the memory', async () => {
    await serveAgentBootPrompt(db, agentId, 'You are {{worker.name}}.');
    const w = await cast('Fay');
    const text = (await composeWorkerPrompt(ctx(userId), await db.worker.findUniqueOrThrow({ where: { id: w.id } }))).text!;
    expect(text).toContain(`## Working memory\n${await memoryUrnOf(w.id)}`);
  });

  it('6b. a read of a worker with no memory writes nothing: the line says it is created at start, the variable stays as written', async () => {
    const w = await cast('Gus');
    await db.worker.update({ where: { id: w.id }, data: { memoryId: null } });
    const text = (await composeWorkerPrompt(ctx(userId), await db.worker.findUniqueOrThrow({ where: { id: w.id } }))).text!;
    expect(text).toContain('Write to {{worker.memory}}.');
    expect(text).toMatch(/## Working memory\n.*created when .*session starts/i);
    expect((await db.worker.findUniqueOrThrow({ where: { id: w.id } })).memoryId).toBeNull();
  });

  it('7. controls: no-worker surfaces fill the variable empty; the other variables are unchanged', () => {
    const agent = { name: 'Juno', urn: 'acme.com:juno', personaRole: 'mentor' };
    expect(agentPlatformValues(agent)['worker.memory']).toBe('');
    expect(noWorkerVariables(agent, 'm-1')['worker.memory']).toBe('');
    expect(applyPlatformVariables('{{worker.name}}|{{worker.memory}}|{{session.llmModel}}', noWorkerVariables(agent, 'm-1'))).toBe('Juno||m-1');
    const values: PlatformVariableValues = { ...noWorkerVariables(agent, ''), 'worker.memory': 'hrn:mem:x:y' };
    expect(applyPlatformVariables('{{worker.memory}} {{ worker.memory }}', values)).toBe('hrn:mem:x:y {{ worker.memory }}');
  });
});

describe('review findings on the first head', () => {
  it('a record from before the key joined the set leaves {{worker.memory}} as written, never "undefined"', () => {
    const legacy = { 'worker.name': 'Ada', 'worker.role': 'eng', 'agent.name': 'A', 'worker.reportsTo.name': '', 'worker.signature': '', 'worker.trailer': '', 'worker.url': '', 'session.llmModel': '' } as unknown as PlatformVariableValues;
    expect(applyRecordedVariables('{{worker.name}} {{worker.memory}}', legacy)).toBe('Ada {{worker.memory}}');
  });

  it('the bound session replays a record without worker.memory with the token as served, not the current URN', async () => {
    const w = await cast('Jo');
    const session = await start(w.id);
    const rec = await db.servedPrompt.findFirstOrThrow({ where: { sessionId: session.id } });
    const { 'worker.memory': _drop, ...old } = rec.variables as Record<string, string>;
    // served_prompts is immutable: a second session of the same worker carries the record as an older server wrote it.
    const legacy = await db.session.create({ data: { id: generateId(), appId, agentId, workerId: w.id, userId, type: 'DEVELOPER' as any } });
    const { id: _id, sessionId: _sid, ...rest } = rec;
    await db.servedPrompt.create({ data: { ...rest, provenance: rest.provenance as object, id: generateId(), sessionId: legacy.id, variables: old } });
    const c = { ...ctx(userId), sessionId: legacy.id } as Context;
    const text = (await composeWorkerPrompt(c, await db.worker.findUniqueOrThrow({ where: { id: w.id } }))).text!;
    expect(text).toContain('Write to {{worker.memory}}.');
    expect(text).not.toContain(`Write to ${await memoryUrnOf(w.id)}.`);
  });

  it('two concurrent starts create one memory and both see the same one', async () => {
    const w = await cast('Hal');
    await db.worker.update({ where: { id: w.id }, data: { memoryId: null } });
    await db.memory.deleteMany({ where: { appId, class: 'app', name: { contains: 'working memory' } } });
    await Promise.all([ensureWorkerMemoryForBind(ctx(userId), w.id), ensureWorkerMemoryForBind(ctx(userId), w.id)]);
    expect(await db.memory.count({ where: { appId, name: { contains: 'Hal — working memory' } } })).toBe(1);
    const row = await db.worker.findUniqueOrThrow({ where: { id: w.id } });
    expect(row.memoryId).toBeTruthy();
  });

  it('a caller outside the worker-internals gate gets no briefing, so no Working memory block or URN', async () => {
    const w = await cast('Ivy');
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 98621, githubUsername: `wm-out-${Date.now()}`, roles: ['READER'] } });
    const out = await composeWorkerPrompt(ctx(outsider.id), await db.worker.findUniqueOrThrow({ where: { id: w.id } }));
    expect(out.text).toBeNull();
    expect(JSON.stringify(out)).not.toContain(await memoryUrnOf(w.id));
  });
});

describe('slice 2 — the case warning in the cast preview', () => {
  it.each(['steve', 'STEVE', 'A', 'a1', 'ÉLISE'])('%s warns', (name) => {
    expect(castNameCaseWarning(name)).toMatch(/all (lower|upper) case/i);
  });
  it.each(['Steve', 'McKay', 'de Vries', '123', '山田', ''])('%s does not warn', (name) => {
    expect(castNameCaseWarning(name)).toBeNull();
  });

  it('8. the preview returns the name exactly as typed with the warning; the cast stores it unchanged', async () => {
    for (const name of ['steve', 'STEVE']) {
      const p = await Q.castWorkerPreview({}, { appRef: appId, agentRef: agentId, name, noTeam: true }, ctx(userId));
      expect(p.name).toBe(name);
      expect(p.nameWarning).toMatch(/all (lower|upper) case/i);
    }
    const mixed = await Q.castWorkerPreview({}, { appRef: appId, agentRef: agentId, name: 'McKay', noTeam: true }, ctx(userId));
    expect(mixed.nameWarning).toBeNull();
    const w = await M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'steve', noTeam: true }, ctx(userId));
    expect(w.name).toBe('steve');
    expect((await db.worker.findUniqueOrThrow({ where: { id: w.id } })).name).toBe('steve');
  });
});
