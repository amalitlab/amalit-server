/**
 * The node type of a parent that holds an Agent's definition nodes (#5453 Ask 8, Holger 2026-11-27: "they should all
 * be system"). Until #5453 these parents were written `info` here and in the skeleton, and `system` by the portal.
 * Kept in its own file so a reader of the constant does not import the whole skeleton (#7234).
 */
export const DEFINITION_PARENT_NODE_TYPE = 'system' as const;
