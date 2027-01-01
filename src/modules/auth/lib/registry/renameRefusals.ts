/**
 * amalit-server#8926 (S4 of the registry epic) — the refusals of a rename in registry mode. In `auth` so that `auth`'s own doors can
 * name them; `fed` raises them. The codes are a Choice (not in the plan). None of them says whether anything was written: a rename
 * that was refused changed nothing.
 */
import { GraphQLError } from 'graphql';

/** A server that holds a name's receipt, as a person can be told where to go (cor:urn:010:06; Victor's FIT on #8926). */
export interface RootHolder {
  readonly id: string;
  /** The holder's address in the directory this server last stored; null when the directory does not list it. */
  readonly url: string | null;
  /** The holder's state at the registry; `unknown` when the directory does not list it. A `revoked` holder cannot rename anything until `rehome`. */
  readonly state: 'joined' | 'suspended' | 'revoked' | 'unknown';
}

/**
 * Only the server that holds a name's receipt may rename it (D-2026-12-25-008): this is not that server. Raised before any registry call.
 *
 * `extensions.homeServerState` is lowercase on purpose (`joined`, `suspended`, `revoked`, `unknown`), beside the uppercase
 * `RenameServerState` enum that `RenameServer.state` answers in the schema (amalit-server#9650). It is a deployed wire value a client may
 * match on, so it is not remapped to the enum's words; one spelling would be a wire change, a question for Holger first.
 */
export class RenameNotOnHolder extends GraphQLError {
  constructor(holder: RootHolder) {
    super(
      holder.state === 'revoked'
        ? 'This name can only be renamed on its home server, and that server is no longer in the registry. It cannot be renamed until it has been re-homed.'
        : 'This name can only be renamed on its home server.',
      { extensions: { code: 'RENAME_ON_HOME_SERVER', homeServer: holder.id, homeServerUrl: holder.url, homeServerState: holder.state } },
    );
  }
}

/** The name has no stored receipt yet, or a claim of it is still open: it cannot be renamed until that is settled (S3a's rule). */
export class RenameClaimOpen extends GraphQLError {
  constructor() {
    super('This name is still being registered. Try again later.', { extensions: { code: 'REGISTRY_CLAIM_OPEN' } });
  }
}

/** The registry refused the previous receipt of a rename: it is stale (the old name is no longer active) or invalid. */
export class RegistryReceiptRefused extends GraphQLError {
  constructor() {
    super('The registry does not accept the receipt of the current name, so it cannot be renamed.', { extensions: { code: 'REGISTRY_RECEIPT_REFUSED' } });
  }
}

/** The account or organization was renamed by someone else between the read and the lock: nothing was changed. */
export class RenameRaced extends GraphQLError {
  constructor() {
    super('The name was changed meanwhile. Read it again and retry.', { extensions: { code: 'CONFLICT' } });
  }
}

/** The registry's confirm of a rename answered an identity id other than the one this server stores for the account: the rename is undone with the transaction. */
export class RenameIdentityMismatch extends GraphQLError {
  constructor() {
    super('The registry answered with another identity for this account, so it was not renamed.', { extensions: { code: 'REGISTRY_IDENTITY_MISMATCH' } });
  }
}
