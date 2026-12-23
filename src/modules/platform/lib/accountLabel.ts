/**
 * #7987 (account usage S2) — the account label a session records at its start: the label the host's collector writes on its
 * `account-usage` snapshots (hrn:node:hadronmemory.com:specs:cor:agt:140:01: a string of 1 to 64 characters), so a session's
 * use and the account's snapshots name the same account. Recorded once, at the start (Holger's QWL answer A, recorded in
 * the DRAFT rule proposed as cor:agt:140:06).
 */
import { GraphQLError } from 'graphql';

/** The collector's own bound on a label (and the projection's `MAX_LABEL`). */
export const MAX_ACCOUNT_LABEL = 64;

/**
 * The label to store, trimmed: null when none was given (null or omitted). A given label that is empty or blank after
 * trimming, or longer than {@link MAX_ACCOUNT_LABEL}, refuses BAD_USER_INPUT; the caller judges it before any write.
 */
export function accountLabelOrThrow(given: string | null | undefined): string | null {
  if (given == null) return null;
  const label = given.trim();
  if (label === '' || label.length > MAX_ACCOUNT_LABEL) {
    throw new GraphQLError(`accountLabel is an account label of 1 to ${MAX_ACCOUNT_LABEL} characters: omit it to record none.`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return label;
}
