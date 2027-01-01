/**
 * hadron-server#46 seam D: the MCP input shapes (SHAPE_HADRON_*) and their shared constants moved out of
 * src/composition/mcp/toolShapes.ts to sit beside their tools, one file per owning module, unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule (the seam A rule): no shape file depends on server.ts through any chain of relative
 *     imports, type-only edges included; unresolved and computed specifiers fail the test.
 * (2) Presence and absence: every moved name is an export of exactly its destination file, and is bound again neither
 *     in server.ts nor in another shape file; the old toolShapes.ts is gone.
 * Behaviour is pinned by the tool-surface golden (__golden__/toolSurface2260.json) and the existing MCP suites, which
 * this move leaves unchanged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { chainTo, topLevelBindings } from '../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(resolve(HERE, p), 'utf8');

/** Each moved name, by the shape file it moved to (relative to src/composition/mcp). */
const MOVED: Record<string, string[]> = {
  '../../modules/core/mcp/coreToolShapes.ts': [
    'EDGE_DESCRIPTION_DOC',
    'AUTHORED_WITH_ARG',
    'RENAME_AUTHORED_WITH_ARG',
    'SHAPE_HADRON_SET_ACTIVE_MEMORY',
    'SHAPE_HADRON_RECORD_CONTENT_VALIDATION',
    'SHAPE_HADRON_CREATE_MEMORY',
    'SHAPE_HADRON_GET_RECOVERY_NODE',
    'SHAPE_HADRON_RESTORE_NODE',
    'SHAPE_HADRON_LIST_SCOPES',
    'SHAPE_HADRON_CREATE_SCOPE',
    'SHAPE_HADRON_UPDATE_SCOPE',
    'SHAPE_HADRON_DELETE_SCOPE',
    'SHAPE_HADRON_SCOPE_EXPLAIN',
    'SHAPE_HADRON_SET_ACTIVE_SCOPE',
    'SHAPE_HADRON_CREATE_PARENT_NODE',
    'SHAPE_HADRON_FIND_NODES',
    'SHAPE_HADRON_GET_NODE',
    'SHAPE_HADRON_GET_NODES',
    'SHAPE_HADRON_GET_NEXT_NODE',
    'SHAPE_HADRON_LIST_NODES',
    'SHAPE_HADRON_UNLOCK_MEMORY',
    'SHAPE_HADRON_LOCK_MEMORY',
    'SHAPE_HADRON_CREATE_NODE',
    'UPDATE_NODE_EDGE_LIST_MAX',
    'SHAPE_HADRON_UPDATE_NODE',
    'SHAPE_HADRON_UPDATE_NODE_DATA',
    'SHAPE_HADRON_CREATE_OBJECT',
    'SHAPE_HADRON_GET_OBJECT',
    'SHAPE_HADRON_UPDATE_OBJECT',
    'SHAPE_HADRON_DELETE_OBJECT',
    'SHAPE_HADRON_FIND_OBJECTS',
    'SHAPE_HADRON_REPLACE_TEXT',
    'SHAPE_HADRON_CREATE_EDGE',
    'SHAPE_HADRON_UPDATE_EDGE',
    'SHAPE_HADRON_DELETE_EDGE',
    'SHAPE_HADRON_DELETE_NODE',
    'SHAPE_HADRON_MOVE_NODE',
    'SHAPE_HADRON_VALIDATE',
    'SHAPE_HADRON_CHECK_NODE_SCHEMA',
    'SHAPE_HADRON_SYNC_GRAPH',
  ],
  '../../modules/platform/mcp/platformToolShapes.ts': [
    'TEAM_CHAT_MONITOR_MAX_TARGETS',
    'SHAPE_HADRON_SEARCH',
    'SHAPE_HADRON_CREATE_APP_MEMORY',
    'SHAPE_HADRON_SET_ACTIVE_APP',
    'SHAPE_HADRON_SET_ACTIVE_ORG',
    'SHAPE_HADRON_LIST_CHANNELS',
    'SHAPE_HADRON_CREATE_CHANNEL',
    'SHAPE_HADRON_RUN_ACTION',
    'SHAPE_HADRON_GET_RUN',
    'SHAPE_HADRON_RUN_TASK',
    'SHAPE_HADRON_START_SESSION',
    'SHAPE_HADRON_CREATE_RESUME_CLAIM',
    'SHAPE_HADRON_RESUME_SESSION',
    'SHAPE_HADRON_END_SESSION',
    'SHAPE_HADRON_WHOAMI',
    'SHAPE_HADRON_CAST_WORKER',
    'SHAPE_HADRON_CHANNEL_POST',
    'SHAPE_HADRON_CHANNEL_READ',
    'SHAPE_HADRON_TEAM_CHAT_POST',
    'SHAPE_HADRON_TEAM_CHAT_READ',
    'SHAPE_HADRON_TEAM_CHAT_SEARCH',
    'SHAPE_HADRON_TEAM_CHAT_MARK_READ',
    'SHAPE_HADRON_LIST_WORKERS',
    'SHAPE_HADRON_GET_WORKER',
    'SHAPE_HADRON_DELETE_WORKER',
    'SHAPE_HADRON_UPDATE_WORKER',
    'SHAPE_HADRON_CHANGE_WORKER_AGENT',
    'SHAPE_HADRON_SET_WORKER_REPORTS_TO',
    'SHAPE_HADRON_RECORD_WORK',
    'SHAPE_HADRON_TEAM_WORK_ITEMS',
  ],
  '../../modules/team/mcp/teamToolShapes.ts': [
    'SHAPE_HADRON_REGISTER_LIST',
    'SHAPE_HADRON_REGISTER_ADD',
    'SHAPE_HADRON_REGISTER_REMOVE',
  ],
};

describe('hadron-server#46 seam D', () => {
  it.each(Object.keys(MOVED))('%s: no import chain reaches server.ts; every relative import resolves; no import() is computed', (f) => {
    const { chain, unresolved, computed } = chainTo(resolve(HERE, f));
    expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
    expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
    expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
  }, 120_000);

  it('the old composition/mcp/toolShapes.ts is gone', () => {
    expect(existsSync(resolve(HERE, 'toolShapes.ts'))).toBe(false);
  });

  it('each shape and shared constant is a top-level binding of its destination file only', () => {
    const files = Object.keys(MOVED);
    const bindings = new Map(files.map((f) => [f, topLevelBindings(read(f), f)]));
    const serverBindings = topLevelBindings(read('server.ts'), 'server.ts');
    for (const [file, names] of Object.entries(MOVED)) {
      for (const name of names) {
        expect(bindings.get(file)!.has(name), `${name} is not a top-level binding of ${file}`).toBe(true);
        expect(serverBindings.has(name), `${name} is bound again in server.ts`).toBe(false);
        for (const other of files.filter((o) => o !== file)) {
          expect(bindings.get(other)!.has(name), `${name} is also bound in ${other}`).toBe(false);
        }
      }
    }
  });
});
