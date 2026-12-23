/**
 * The `scope:` line of a scoped search (plan §2 S3). #7499: moved from the composition's MCP server with
 * `amalit_find_nodes`; `amalit_search` and `amalit_set_active_scope`, still there, print it from here.
 */
import type { SearchScopeResolution } from '../lib/scopes.js';
import { safeEmitEntityUrnV2 } from './urnResolution.js';

/** The `scope:` line every scoped search result starts with (plan §2 S3). */
export const scopeNoteLine = (r: SearchScopeResolution): string => {
  const what =
    r.kind === 'scope'
      ? `scope "${r.label}"${r.ownerUrn ? ` (owned by ${r.ownerUrn})` : ''}`
      : r.kind === 'app'
        ? `app ${safeEmitEntityUrnV2('app', r.label)} — its attached memories`
        : r.kind === 'global'
          ? `global — organization ${safeEmitEntityUrnV2('org', r.label)}`
          : 'your user-owned memories (no organization)';
  const dropped =
    r.droppedCount > 0
      ? ` — ${r.droppedCount} ${r.droppedCount === 1 ? 'memory in this scope is' : 'memories in this scope are'} not readable by you and ${r.droppedCount === 1 ? 'was' : 'were'} dropped. [degraded:scope_narrowed]`
      : '';
  return `scope: ${what} (via ${r.source}). Pass scope: "global" for your whole organization, or a scope id / name.${dropped}`;
};
