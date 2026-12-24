/**
 * #7987 (account usage S2) — the account label a session records at its start: the label the host's collector writes on its
 * `account-usage` snapshots, so a session's use and the account's snapshots name the same account. Recorded once, at the
 * start (Holger's QWL answer A, recorded in the DRAFT rule proposed as cor:agt:140:06).
 *
 * The rule is the snapshot label's (hrn:node:hadronmemory.com:specs:cor:agt:140:01: "at most 64 bytes, never an email
 * address"), held exactly as the CLI collector holds it (`validateLabel` in hadron-cli internal/accountusage): not blank, no
 * `@`, no control character, well-formed text, at most 64 bytes in UTF-8. A label the collector could never have written is
 * refused, so a session never records an account no snapshot can name.
 */
import { GraphQLError } from 'graphql';

/** The collector's bound on a label, in UTF-8 bytes (cor:agt:140:01). The `varchar(64)` column holds any such label. */
export const MAX_ACCOUNT_LABEL_BYTES = 64;

// C0 controls and DEL, as the collector's hasControl.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// An unpaired surrogate (in `u` mode a pair is one code point and does not match): text with no UTF-8 form.
const LONE_SURROGATE = /\p{Surrogate}/u;

/** The label trimmed when it meets the rule, else null. Never echoes the value (a refused label may be an email address). */
export function accountLabelOf(given: string): string | null {
  const label = given.trim();
  if (label === '' || label.includes('@') || CONTROL.test(label) || LONE_SURROGATE.test(label)) return null;
  if (Buffer.byteLength(label, 'utf8') > MAX_ACCOUNT_LABEL_BYTES) return null;
  return label;
}

/** The rule in words, for the refusals that name it. */
export const ACCOUNT_LABEL_RULE = `an account label: not blank, no @ (never an email address), no control character, at most ${MAX_ACCOUNT_LABEL_BYTES} bytes`;

/**
 * The label to store, trimmed: null when none was given (null or omitted). A given label that breaks the rule refuses
 * BAD_USER_INPUT, without echoing it; the caller judges it before any write.
 */
export function accountLabelOrThrow(given: string | null | undefined): string | null {
  if (given == null) return null;
  const label = accountLabelOf(given);
  if (label === null) {
    throw new GraphQLError(`accountLabel must be ${ACCOUNT_LABEL_RULE}: omit it to record none.`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return label;
}
