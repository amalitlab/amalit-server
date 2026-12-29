/**
 * #9336 (B2 of #2252) — `reportHostSessionModel`: a host says which model a worker's session really runs
 * (hrn:node:hadronmemory.com:specs:cor:agt:070:04). Metadata only: the model, its family and when the host saw it. It
 * cannot start, end, revive or read a session or its transcript, and `updateSession` stays closed to host keys.
 *
 * THE NEWEST INFORMATION COUNTS (hrn:node:hadronmemory.com:specs:cor:agt:060:04, QANZ). The host takes the session's
 * `modelReportVersion` BEFORE it reads the session's file and sends it back. A report is discarded (`applied: false`,
 * nothing written) when that version has moved since, or when it is about a moment before the report that stands.
 *
 * An accepted report is not session activity: `updatedAt` stays as it was.
 */
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { normalizeFamily } from '../../../../platform/lib/family.js';
import { modelFamilyRefresh } from '../../../../platform/lib/agentTasks/modelReport.js';
import { recordModelReport } from '../../../../platform/lib/agentTasks/runSettings.js';
import { taskError } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { refHasUnstorableChars } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { lockHostSetup } from '../../../lib/hostOperations/assignments.js';
import { recordHostKeyUse } from '../../../lib/hostOperations/hostKey.js';
import { reportableSessionIds } from '../../../lib/hostOperations/modelReport.js';
import { asHost, recordingRefusal } from './resolvers.hostOperation.js';

/** A model name is a short token; this bounds what a host key can put on a session and a worker's record. */
const MODEL_MAX = 200;

/** One answer for a session that is missing, ended, not this App's and not this host's: no oracle. */
const sessionNotFound = () => taskError('SESSION_NOT_FOUND', 'Session not found');
const badInput = (message: string) => taskError('BAD_USER_INPUT', message);

type ReportHostSessionModelInput = {
  appRef: string; sessionId: string; llmModel: string; family?: string | null; observedAt: Date | string; observedVersion?: string | null;
};

export const hostModelReportMutations = {
  reportHostSessionModel: (_: unknown, { input }: { input: ReportHostSessionModelInput }, ctx: Context) =>
    recordingRefusal(ctx, 'session', null, () => asHost(ctx, input.appRef, async (tx, app, host) => {
      const llmModel = input.llmModel;
      if (!llmModel.trim() || llmModel.length > MODEL_MAX || refHasUnstorableChars(llmModel)) {
        throw badInput(`llmModel must not be blank, holds no NUL or unpaired surrogate, and is at most ${MODEL_MAX} characters.`);
      }
      const family = input.family != null ? normalizeFamily(input.family) : null;
      if (input.family != null && !family) throw badInput('family must be a valid model-family token.');
      const observed = new Date(input.observedAt);
      if (Number.isNaN(observed.getTime())) throw badInput('observedAt must be a date and time.');

      const open = { id: input.sessionId, appId: app.id, endedAt: null, deletedAt: null };
      const found = await tx.session.findFirst({ where: open, select: { workerId: true } });
      if (!found?.workerId) throw sessionNotFound();
      // The order a bind and a resume take them in (recordRunSettings, LOCK ORDER; assignments.ts, THE LOCK): the
      // worker row, the App's host setup, then the session. Then read and judge, so nothing moves under the proof.
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${found.workerId} FOR UPDATE`;
      await lockHostSetup(tx, app.id, 'shared');
      await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${input.sessionId} FOR UPDATE`;
      const session = await tx.session.findFirst({
        where: { ...open, workerId: found.workerId },
        select: { id: true, workerId: true, launchHostId: true, tool: true, updatedAt: true, modelReportedAt: true, modelReportVersion: true },
      });
      if (!session || !(await reportableSessionIds(tx, app.id, host.hostId, [session])).has(session.id)) throw sessionNotFound();

      // A time ahead of the server is the host's clock, not the future; stored as given it would shut out later reports.
      const observedAt = new Date(Math.min(observed.getTime(), Date.now()));
      const stale = session.modelReportVersion !== (input.observedVersion ?? null)
        || (session.modelReportedAt !== null && observedAt < session.modelReportedAt);
      let version = session.modelReportVersion;
      if (!stale) {
        const refresh = modelFamilyRefresh(family, llmModel, session.tool);
        version = refresh.modelReportVersion!;
        await tx.session.update({ where: { id: session.id }, data: { ...refresh, modelReportedAt: observedAt, updatedAt: session.updatedAt } });
        await recordModelReport(tx, session.id);
      }
      await recordHostKeyUse(tx, host, 'session', { count: stale ? 0 : 1 });
      return { applied: !stale, modelReportVersion: version };
    })),
};
