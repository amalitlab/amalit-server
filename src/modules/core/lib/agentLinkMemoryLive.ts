import type { Prisma } from '../../../generated/prisma/index.js';

/**
 * #8736: a memory an Agent's link may lead to is live: not deleted, and not owned by a soft-deleted organization
 * (cor:api:140:03). A memory with no organization is owned by a user (`chk_memory_owner_xor`) and takes the first branch.
 * Every read that walks an Agent's links (`agent_memory_items`) filters on it (#8847 item 6). Its own file so a reader in a
 * module above can take it without `core`'s GraphQL helpers.
 */
export const AGENT_LINK_MEMORY_LIVE: Prisma.MemoryWhereInput = {
  deletedAt: null,
  OR: [{ organizationId: null }, { organization: { deletedAt: null } }],
};
