/**
 * #4531 (hrn:node:hadronmemory.com:specs:cor:agt:050:34, QCB = B): an App's own dark-team window, in seconds. The default
 * is 30 minutes; the bounds are 10 minutes and 24 hours, held by the database CHECK `chk_apps_team_dark_window` too. It is
 * not the per-worker dark-alarm window (`App.deliveryDarkAlarmWindowSeconds`, #2755). The evaluator that reads it is
 * team's (`teamDarkWindowSeconds`); the setter, `updateApp`, is platform's, so the bounds live here.
 */
import { GraphQLError } from 'graphql';

/** The column's default (`apps.team_dark_window_seconds`, schema.prisma and the migration repeat it as SQL). */
export const TEAM_DARK_WINDOW_DEFAULT_SECONDS = 30 * 60;
export const TEAM_DARK_WINDOW_MIN_SECONDS = 600;
export const TEAM_DARK_WINDOW_MAX_SECONDS = 86_400;

/** A whole number of seconds within the bounds; anything else, null included, is BAD_USER_INPUT. `undefined` (omitted) passes. */
export function assertTeamDarkWindow(seconds: number | null | undefined): void {
  if (seconds === undefined) return;
  if (seconds === null || !Number.isInteger(seconds) || seconds < TEAM_DARK_WINDOW_MIN_SECONDS || seconds > TEAM_DARK_WINDOW_MAX_SECONDS) {
    throw new GraphQLError(
      `teamDarkWindowSeconds must be a whole number of seconds from ${TEAM_DARK_WINDOW_MIN_SECONDS} to ${TEAM_DARK_WINDOW_MAX_SECONDS}.`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    );
  }
}
