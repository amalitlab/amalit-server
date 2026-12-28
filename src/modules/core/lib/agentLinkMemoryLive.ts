import type { Prisma } from '../../../generated/prisma/index.js';

/**
 * #8736: a memory an Agent's link may lead to is live: not deleted, and not owned by a soft-deleted organization
 * (cor:api:140:03). A memory with no organization is owned by a user (`chk_memory_owner_xor`) and takes the first branch.
 * `Agent.memoryItems` filters on it, and so do the App key's listing, chat retrieval and chat scope (#8847 item 6); so do the
 * installed Apps' Agent links, the upload target and the clone with its blockers (#8988), the Agent-of-a-chat pick, the App's
 * listed memories and the publish guards (#9075): every read that returns a link or judges what an Agent may publish. Locks and
 * revocations see every live link row on purpose. Its own file so a reader in a module above can take it
 * without `core`'s GraphQL helpers.
 */
export const AGENT_LINK_MEMORY_LIVE: Prisma.MemoryWhereInput = {
  deletedAt: null,
  OR: [{ organizationId: null }, { organization: { deletedAt: null } }],
};
