/**
 * #6244 — the defect check of the no-agent backstop (cor:agt:050:10, "When no agent runs"), by the issue's cases. Terry
 * (SHORT_LIVED, no host-config entry on orca1) kept an open session for 16 days with availability HOST_DOWN. The check
 * found no defect: the backstop is the host's, and the server judges it only on the host's proof. These pins hold the
 * answer so a later change cannot turn it into one:
 *  1. a worker a host runs, SHORT_LIVED, no open task: the host's proof ends the session, however old and quiet;
 *  2. a worker no host runs: refused HOST_DOES_NOT_RUN_WORKER, the session stays open, the refusal is recorded;
 *  3. HOST_DOWN availability changes nothing in either case (it is not a condition of the backstop);
 *  4. a long-quiet hand-started session is ended by the sole live registration once the worker is registered, and is
 *     still refused while another live host also registers the worker (`sessionRunsOn`, #4294 §10).
 * Kit, the fixture's worker, stands in for Terry throughout. A new end path for a worker no host runs is not built here;
 * it would need a ruling on the spec.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { setUpResetFixture, code, type ResetFixture } from '../../test/contextResetFixture.js';
import { generateId } from '../../../../shared/lib/id.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const DAY = 24 * 3_600_000;

let f: ResetFixture;

const sessionOf = () => db.session.findUniqueOrThrow({ where: { id: f.session.id }, select: { endedAt: true, endReason: true } });
const endAgentless = (key: { id: string } = f.orca1) =>
  M.endAgentlessSession({}, { input: { appRef: f.app.id, workerRef: f.kit.id, sessionId: f.session.id, reason: 'AGENT_ABSENT' } }, f.keyCtx(key));
/** Terry's state: open for 16 days, quiet since, availability HOST_DOWN. */
async function sixteenDaysQuietAndHostDown() {
  const then = new Date(Date.now() - 16 * DAY);
  await db.session.update({ where: { id: f.session.id }, data: { startedAt: then, updatedAt: then } });
  await db.workerAvailability.create({
    data: { workerId: f.kit.id, state: 'unavailable', reason: 'host-down', setAt: new Date(Date.now() - 12 * DAY), setBy: 'app-manager', setByUserId: f.manager.id },
  });
}

beforeEach(async () => {
  f = await setUpResetFixture();
  await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED', resetContextAfterTask: false } });
  await sixteenDaysQuietAndHostDown();
});

describe('#6244 case 1 and 3: a worker the host runs, HOST_DOWN, 16 days quiet', () => {
  it('the host\'s proof ends the session; the availability row is left as it was', async () => {
    expect(await endAgentless()).toEqual({ sessionId: f.session.id, ended: true, handoff: false });
    expect((await sessionOf()).endReason).toBe('agent_absent');
    expect(await db.workerAvailability.findUniqueOrThrow({ where: { workerId: f.kit.id } })).toMatchObject({ state: 'unavailable', reason: 'host-down' });
  });
});

describe('#6244 case 2 and 3: a worker no host runs (Terry), HOST_DOWN, 16 days quiet', () => {
  it('refused HOST_DOES_NOT_RUN_WORKER, the session stays open, the refusal is recorded with its code', async () => {
    // orca1 registers Ada only: no host runs Kit.
    await f.register(f.orca1, { workers: [f.ada.id] });
    expect(await code(endAgentless())).toBe('HOST_DOES_NOT_RUN_WORKER');
    expect((await sessionOf()).endedAt).toBeNull();
    expect(await db.hostKeyUse.count({ where: { appKeyId: f.orca1.id, action: 'session', refusedCode: 'HOST_DOES_NOT_RUN_WORKER' } })).toBe(1);
  });

  /** A worker.end of Kit's session issued to orca1 and collected, then reported FAILED AGENT_ABSENT by orca1. */
  const reportAgentAbsent = async () => {
    const opId = generateId();
    await db.hostOperation.create({
      data: { id: opId, appId: f.app.id, hostId: 'orca1', type: 'worker.end', args: { workerId: f.kit.id, sessionId: f.session.id }, workerId: f.kit.id, issuedBy: 'platform' },
    });
    await M.collectHostOperations({}, { appRef: f.app.id }, f.keyCtx(f.orca1));
    return { opId, report: () => M.reportHostOperation({}, { input: { appRef: f.app.id, id: opId, outcome: 'FAILED', failureReason: 'AGENT_ABSENT' } }, f.keyCtx(f.orca1)) };
  };

  it('the same through a worker.end reported FAILED AGENT_ABSENT: the op stays failed, the session open (a positive control below ends it)', async () => {
    const { opId, report } = await reportAgentAbsent();
    await f.register(f.orca1, { workers: [f.ada.id] });
    expect(await report()).toMatchObject({ status: 'failed' });
    expect((await sessionOf()).endedAt).toBeNull();
    expect((await db.hostOperation.findUniqueOrThrow({ where: { id: opId } })).status).toBe('failed');
  });

  it('control: the same report from a host that still registers Kit ends the session agent_absent and the op succeeds', async () => {
    const { opId, report } = await reportAgentAbsent();
    expect(await report()).toMatchObject({ status: 'succeeded' });
    expect(await sessionOf()).toMatchObject({ endReason: 'agent_absent' });
    expect((await sessionOf()).endedAt).not.toBeNull();
    expect((await db.hostOperation.findUniqueOrThrow({ where: { id: opId } })).status).toBe('succeeded');
  });
});

describe('#6244 case 4: a long-quiet hand-started session and sessionRunsOn', () => {
  it('refused while no host registers the worker; once one does (Terry given a host entry), that sole live host ends it', async () => {
    await f.register(f.orca1, { workers: [f.ada.id] });
    expect(await code(endAgentless())).toBe('HOST_DOES_NOT_RUN_WORKER');
    await f.register(f.orca1, { workers: [f.ada.id, f.kit.id] });
    expect(await endAgentless()).toMatchObject({ ended: true });
  });

  it('still refused for both hosts while a second live host also registers the worker (age does not change that)', async () => {
    const orca2 = await f.hostKey('orca2');
    await f.register(orca2, { workers: [f.kit.id] });
    expect(await code(endAgentless(f.orca1))).toBe('HOST_DOES_NOT_RUN_WORKER');
    expect(await code(endAgentless(orca2))).toBe('HOST_DOES_NOT_RUN_WORKER');
    expect((await sessionOf()).endedAt).toBeNull();
  });
});
