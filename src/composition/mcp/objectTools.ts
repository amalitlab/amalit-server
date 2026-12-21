/**
 * #46 seam B: the object tools (#745): create / get / update / delete / find, moved out of `server.ts` with no change
 * of behavior. Each delegates to a GraphQL object resolver, so auth, encryption, schema conformance, revisions and the
 * atomic merge have one implementation.
 *
 * `objectCtx` stays defined in `createMcpServerInstance`: the node tools and the edge tools share it, so it arrives
 * through `deps` rather than being copied.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import type { NodeWhere } from '../../modules/core/lib/retrieval/nodeWhere.js';
import { encryptedNoticeOf } from '../../modules/core/lib/retrieval/encryptedDataNotice.js';
import {
  SHAPE_HADRON_CREATE_OBJECT,
  SHAPE_HADRON_GET_OBJECT,
  SHAPE_HADRON_UPDATE_OBJECT,
  SHAPE_HADRON_DELETE_OBJECT,
  SHAPE_HADRON_FIND_OBJECTS,
} from '../../modules/core/mcp/coreToolShapes.js';

export function registerObjectTools(server: McpServer, deps: { objectCtx: () => Context }): void {
  const { objectCtx } = deps;

  server.tool(
    'hadron_create_object',
    'Create a structured object (record) in a collection — the object store\'s legible surface over structured storage. `type` is the collection (e.g. "competitor"); `fields` are the flat, typed properties. On a memory with a declared schema for the collection, the fields are validated against it (an error is returned on a violation). The node loc/name are auto-derived and hidden; pass `key` for a human-meaningful id. Returns the flat object { id, type, ...fields }. "id" and "type" are reserved and cannot be field names.',
    SHAPE_HADRON_CREATE_OBJECT,
    async ({ memoryUrn, type, fields, key, name }) => {
      try {
        const obj = await resolvers.Mutation.createObject(
          {},
          { memoryRef: memoryUrn, type, fields: fields ?? {}, key, name },
          objectCtx(),
        );
        return textResult(JSON.stringify(obj, null, 2));
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'create failed'}`, 'hadron_create_object:resolver');
      }
    },
  );

  server.tool(
    'hadron_get_object',
    'Read one object by id (or node URN) from the object store, as a flat JSON record { id, type, ...fields }. Returns "Object not found." when it does not exist, is inaccessible, or the node is not an object (has no collection).',
    SHAPE_HADRON_GET_OBJECT,
    async ({ ref }) => {
      try {
        const obj = await resolvers.Query.object({}, { ref }, objectCtx());
        return obj ? textResult(JSON.stringify(obj, null, 2)) : refusalResult('Object not found.');
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'read failed'}`, 'hadron_get_object:resolver');
      }
    },
  );

  server.tool(
    'hadron_update_object',
    'Merge fields into an existing object (server-side ATOMIC shallow merge — the patch wins on key collision, unmentioned fields preserved). On a schema-governed collection the merged result is validated. Returns the updated flat object. "id" and "type" are reserved and cannot be field names.',
    SHAPE_HADRON_UPDATE_OBJECT,
    async ({ ref, fields, reason }) => {
      try {
        const obj = await resolvers.Mutation.updateObject({}, { ref, fields: fields ?? {}, reason }, objectCtx());
        return textResult(JSON.stringify(obj, null, 2));
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'update failed'}`, 'hadron_update_object:resolver');
      }
    },
  );

  server.tool(
    'hadron_delete_object',
    'Delete an object (soft by default — it disappears from reads/queries; pass hard:true to permanently remove the row).',
    SHAPE_HADRON_DELETE_OBJECT,
    async ({ ref, hard }) => {
      try {
        await resolvers.Mutation.deleteObject({}, { ref, hard }, objectCtx());
        return textResult(`Object deleted${hard ? ' (hard)' : ''}: ${ref}`);
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'delete failed'}`, 'hadron_delete_object:resolver');
      }
    },
  );

  server.tool(
    'hadron_find_objects',
    'Query a collection in a memory. Returns { objects, total } — objects of `type` as flat records, plus the full match count for paging with limit/offset. A `where` on `data` over an ENCRYPTED memory cannot be answered (its data is ciphertext): the result is empty and adds `degraded: "encrypted_data_left_out"` and `encryptedLeftOut: [the memory URN]` instead of a silent empty; `match`, `sort` and a `where` on properties are unaffected. `match` is an equality shorthand ({ field: value }) with each field\'s cast inferred from the memory schema; `where` is the full #719 structured predicate (ANDed with match; same grammar as hadron_find_nodes\' where); `sort` is a single-field shorthand ({ field: "asc" | "desc" }).',
    SHAPE_HADRON_FIND_OBJECTS,
    async ({ memoryUrn, type, match, where, sort, limit, offset }) => {
      try {
        const result = await resolvers.Query.findObjects(
          {},
          { memoryRef: memoryUrn, type, match: match ?? undefined, where: (where ?? undefined) as NodeWhere | undefined, sort: sort ?? undefined, limit, offset },
          objectCtx(),
        );
        // Return { objects, total } so agents can page deterministically with limit/offset; #5650: plus the encrypted-data notice when there is one,
        // read through encryptedNoticeOf as the GraphQL resolver reads it (#5676), so the rule changes in one place.
        return textResult(JSON.stringify({
          objects: result.objects,
          total: result.total,
          ...(encryptedNoticeOf(result) ?? {}),
        }, null, 2));
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'query failed'}`, 'hadron_find_objects:resolver');
      }
    },
  );
}
