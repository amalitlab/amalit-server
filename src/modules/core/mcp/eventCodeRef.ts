/**
 * The two register spellings a node read answers before its URN shape test (#2610, #3669). #7499: moved from the
 * composition's MCP server with `hadron_get_node`; `hadron_move_node`, still there, reads them from here.
 */
import { anyUrnTypePrefixPattern } from '../../../shared/lib/urnScheme.js';

/** An event code URN — a register entry's second address (#2610, #3669, cor:urn:010:01). */
export const EVENT_CODE_REF_RE = anyUrnTypePrefixPattern('eventcode', '');
/**
 * #3669 (ruling 0251): the retired `hrn:action` register spelling. It answers exactly as a URN that names
 * nothing, here the same `Node not found.` a missing code gets, for as long as no grant-action URN can take that
 * shape; it is never normalized to `eventcode` and never reaches the node-qualification refusal, which would name
 * the type.
 */
export const RETIRED_ACTION_REF_RE = anyUrnTypePrefixPattern('action', '');
