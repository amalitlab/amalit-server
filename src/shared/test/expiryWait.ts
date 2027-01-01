/**
 * The one place for the numbers of a test that waits out a DB-clock expiry (#9283, follow-up to #9239 / #9229).
 *
 * A test that sets a grant or a client to expire a few seconds ahead, then waits past it by the database clock, needs a
 * budget of its own: the default 5 s would leave the work either side of the wait about 1 s. The budget is the expiry
 * margin plus an allowance for that work, so a change to the margin moves the budget with it.
 */

/** Seconds ahead of the DB clock that setup sets the expiry: room to sign and read once before the window ends. */
export const EXPIRY_MARGIN_SECONDS = 4;

/** What a test needs on top of the wait itself, for the setup and the assertions either side of it (on a slow runner). */
export const EXPIRY_WORK_ALLOWANCE_MS = 11_000;

/** The `timeout` of a test that waits out an expiry set `EXPIRY_MARGIN_SECONDS` ahead: the margin plus the allowance. */
export const EXPIRY_WAIT_BUDGET_MS = EXPIRY_MARGIN_SECONDS * 1000 + EXPIRY_WORK_ALLOWANCE_MS;
