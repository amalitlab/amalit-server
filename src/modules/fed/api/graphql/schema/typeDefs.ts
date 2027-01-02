/**
 * fed's part of the schema text (amalit-server#8931, S7; the plan names no API for it, so this is a choice: `auth` may not import `fed`,
 * and `fed` may import `auth`, so the two fields live here). Served at /fed/v1/graphql, and as one part of /graphql.
 *
 * No backticks inside the text (the file is one template literal); the one placeholder is the shared page-argument text.
 */
import { PAGE_ARGS_TEXT } from '../../../../../shared/api/graphql/schema/typeDefs.js';

export const fedTypeDefs = `#graphql
  "The sign-in the person picks at this server to show it is the same person at the next one."
  enum LinkProof {
    GOOGLE
    GITHUB
    APPLE
    EMAIL
  }

  "A server an account can be taken to: its id in the registry's directory and its address."
  type LinkServer {
    id: String!
    url: String!
  }

  "One page of AccountLinkOptions.servers. 'total' is the whole list; 'hasMore' is whether rows remain past this page."
  type LinkServersPage {
    items: [LinkServer!]!
    total: Int!
    hasMore: Boolean!
  }

  """
  What the signed-in person may do about taking their account to another server (amalit-server#8931). When 'available' is false,
  'reason' says why: ISLAND, REGISTRY_CLAIM_OPEN, ACCOUNT_SUSPENDED, COPIES_STALE or RECEIPT_REPLACED (the registry has replaced the key
  the account's receipt is signed with). For RECEIPT_REPLACED what to do depends on where the account's home is: where another server is
  its home, link it again from there once that server has its new receipt; where this server is its home and the replacement is still
  running, wait; where this server is its home and the receipt was lost, ask this server's admin. The list of reasons grows (a client reads one it does not
  know as 'not available'), and 'servers' and 'proofs' are empty then.
  """
  type AccountLinkOptions {
    available: Boolean!
    reason: String
    "The joined servers but this one, by id. ${PAGE_ARGS_TEXT}"
    servers(limit: Int, offset: Int): LinkServersPage!
    "The sign-ins the person may pick: at most four. EMAIL only for an address this server mailed a code to and saw confirmed."
    proofs: [LinkProof!]!
  }

  """
  A link to the server the person is going to: a bearer credential for five minutes. Open the URL in the person's browser; the token is in
  the fragment, so no server log holds it. It is not stored and not logged here.
  """
  type AccountLink {
    url: String!
    expiresAt: DateTime!
  }

  """
  What deleting the signed-in person's account reaches (amalit-server#8936). Deleting is per server: it never reaches another server, and
  tells the registry nothing (hrn:node:hadronmemory.com:specs:cor:aut:020:03). The server says only what it knows: 'linkedServers' are the
  servers it issued links to, which may never have been used; it does not know of accounts made onward from them.
  """
  type AccountDeletionScope {
    "True on a server that has joined a registry; false on an island, where the account exists nowhere else."
    thisServerOnly: Boolean!
    "The servers this account asked links to, by id with an address when the server is still in the directory copy. Empty on an island. ${PAGE_ARGS_TEXT}"
    linkedServers(limit: Int, offset: Int): LinkedServersPage!
  }

  "One page of AccountDeletionScope.linkedServers. The address is null for a server no longer in the directory copy."
  type LinkedServersPage {
    items: [LinkedServerRef!]!
    total: Int!
    hasMore: Boolean!
  }

  "A server this account asked a link to: its id, and its address when it is still in the directory copy."
  type LinkedServerRef {
    id: String!
    url: String
  }

  """
  An identity's state at the registry (amalit-server#10020): SUSPENDED while any server's or
  the operator's suspension of it stands, ACTIVE when none does, DELETED when Amalit's operator deleted the identity.
  """
  enum IdentitySuspensionState {
    SUSPENDED
    ACTIVE
    DELETED
  }

  "The identity's state at the registry after a suspend or an unsuspend of it."
  type IdentitySuspension {
    userId: ID!
    state: IdentitySuspensionState!
  }

  type HomeServerState {
    "The server that holds this account's name at the registry, as this server last stored it; null where it stored none."
    holderServer: String
    "Whether that server is this one; false where none is stored."
    holderIsThisServer: Boolean!
    "Whether the registry has revoked that server, as this server last read the directory (up to an hour ago)."
    holderRevoked: Boolean!
    "Where the person's request to move stands: none, requested, review, refused or closed."
    rehome: String!
  }

  extend type Query {
    "The signed-in person's home server and any request to move from it (amalit-server#8938)."
    homeServerState: HomeServerState!
    "For the signed-in person, about their own account: where it can be taken, and by which sign-in."
    accountLinkOptions: AccountLinkOptions!
    "For the signed-in person, about their own account: what deleting it reaches, and the servers it asked links to."
    accountDeletionScope: AccountDeletionScope!
  }

  extend type Mutation {
    """
    Tells the Amalit registry that this account exists on this server, so that this server can become its home
    (amalit-server#8938). Only where the account's home server is revoked. Needs a sign-in of the last ten minutes. Answers requested,
    review or done.
    """
    requestRehome: String!
    """
    Issues a link that takes the signed-in person's account to another server (the server id, or an address the person typed that
    matches a joined server of the directory). Needs the portal sign-in of the last ten minutes (hrn:node:hadronmemory.com:specs:cor:aut:020:03), not an API key, an App key
    or a session: FRESH_SIGN_IN_REQUIRED. Refused with LINK_TARGET_UNKNOWN for a server that is not joined, is this one or is not in the
    directory. At most ten links an hour per account (RATE_LIMITED). LINK_INPUT_INVALID when the registry client cannot build a link from the stored receipt. Nothing is sent to the registry.
    """
    issueAccountLink(targetServer: String!, proof: LinkProof!): AccountLink!

    """
    Suspends the user's identity across the network (userRef: the user's id or handle) (amalit-server#8935): the registry tells every joined server, and each decides what a
    suspension does there. It deletes nothing and is reversible. Only a platform admin on a fresh portal sign-in
    (hrn:node:hadronmemory.com:specs:cor:aut:020:03), not an API key or an impersonation. Refused with REGISTRY_NOT_PERMITTED when this
    server has no permission to suspend, REGISTRY_RATE_LIMITED past the registry's hourly limit, REGISTRY_UNAVAILABLE when the registry
    cannot be reached (nothing changes here; the registry may have applied it, and the feed then sets the flag), NO_IDENTITY for a user with no identity at the registry, NOT_FOUND for a user that does not exist (userRef is an id, a handle or an email), BAD_USER_INPUT for yourself, and ISLAND
    on a server with no registry. The user's flag here follows the registry's feed.
    """
    suspendIdentity(userRef: String!): IdentitySuspension!
    """
    Lifts THIS server's suspension of the user's identity. The identity stays suspended while another server's or the operator's stands
    (the answer's state is then SUSPENDED). The same gates and refusals as suspendIdentity.
    """
    unsuspendIdentity(userRef: String!): IdentitySuspension!
  }
`;
