/**
 * #1077 / hrn:node:hadronmemory.com:specs:cor:agt:020:02: how much history a worker has, the numbers a client shows before
 * `renameWorker` (records already written keep the old name). Server-counted, so every client shows the same numbers;
 * nothing is enforced on them. In `team` because the work records are this module's; the sessions and the posts are below it.
 */
import { resolveReadableWorkerRef } from '../../../../platform/api/graphql/schema/resolvers.worker.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { WORKLOG_OBJECT_TYPE } from './resolvers.teamWork.js';

export type WorkerHistoryCounts = { workerId: string; sessions: number; chatMessages: number; workRecords: number };

export const workerHistoryQueries = {
  /**
   * Whoever may read the App's workers; to anyone else the worker does not exist. Counts only: no text, channel or ref.
   *
   * Messages are counted by the server-stamped author column, which an encrypted channel keeps too (and which has an index on
   * chat messages), plus, for posts older than the column, by the envelope's author in this App's own memories (a node elsewhere can
   * carry any envelope). UNION, not OR, so each arm uses its index and a message both arms find counts once.
   */
  workerHistoryCounts: async (
    _: unknown,
    { workerRef }: { workerRef: string },
    ctx: Context,
  ): Promise<WorkerHistoryCounts> => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);
    const [sessions, [{ n: chatMessages }], [{ n: workRecords }]] = await Promise.all([
      ctx.db.session.count({ where: { workerId: worker.id } }),
      ctx.db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM (
          SELECT n.id FROM nodes n
          WHERE n.node_type = 'chat-message' AND n.created_by_worker_id = ${worker.id} AND n.deleted_at IS NULL
          UNION
          SELECT n.id FROM nodes n JOIN memories m ON m.id = n.memory_id AND m.app_id = ${app.id}
          WHERE n.node_type = 'chat-message' AND n.created_by_worker_id IS NULL AND n.deleted_at IS NULL
            AND n.data @> jsonb_build_object('authorWorkerId', ${worker.id}::text)
        ) messages`,
      ctx.db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM nodes n JOIN memories m ON m.id = n.memory_id AND m.app_id = ${app.id}
        WHERE n.object_type = ${WORKLOG_OBJECT_TYPE} AND n.deleted_at IS NULL
          AND n.properties @> jsonb_build_object('workerId', ${worker.id}::text)`,
    ]);
    return { workerId: worker.id, sessions, chatMessages, workRecords };
  },
};
