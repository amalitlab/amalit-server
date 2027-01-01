/**
 * `core`'s memory creation over MCP: `amalit_create_memory` (#7499, PR 3 of 4: moved from the composition's MCP server).
 *
 * It calls `core`'s own `createMemory` resolver (the composed map serves the same function, pinned by
 * `moduleResolverMapsMatchComposed.test.ts`).
 */
import { db } from '../../../shared/integrations/db/client.js';
import { unstorableTextText } from '../../../shared/lib/unstorableTextInput.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { memoryMutations } from '../api/graphql/schema/resolvers.mutation.memory.js';
import { SHAPE_HADRON_CREATE_MEMORY } from './coreToolShapes.js';
import { createMemoryRefusalText, toolErrorResult } from './toolError.js';
import { safeEmitEntityUrnV2 } from './urnResolution.js';

export function registerMemoryCreateTools(
  server: AmalitMcpServer,
  { auth }: { auth: AuthContext },
): void {

  // ── amalit_create_memory (#2511) ──────────────────────────────────────────────
  //
  // A thin door onto the createMemory mutation: it calls the resolver, so the
  // class allowlist, the memory.create grant, the live-org-membership rule for
  // org-anchored personal/private, the owner/visibility invariants and the
  // group-owner bootstrap have ONE implementation and MCP can never do what the
  // API refuses. It takes no owner, App or agent argument, selects nothing and
  // is not createMemoryInApp: an App-key caller has no user to own a personal
  // memory, so the mutation refuses it exactly as it does over GraphQL.

  server.tool(
    'amalit_create_memory',
    "Create a memory. `memoryClass` is 'knowledge' (default), 'group', 'personal' or 'private'. knowledge and group are shared with an organization, so they need `org` and the organization's memory.create permission (a group's creator becomes its first owner). personal and private are owner-only: omit `org` to create one in your own namespace, or pass `org` to create it in an organization you belong to (reusing the name of a deleted organization-owned memory there also needs memory.create). Exactly the same rules as the createMemory GraphQL mutation. System and App memories are not created here. This does not select the new memory: pass its URN to amalit_set_active_memory.",
    SHAPE_HADRON_CREATE_MEMORY,
    async ({ name, memoryClass, org, shortDescription, description, tags, visibility }) => {
      const ctx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      };
      try {
        const created = await memoryMutations.createMemory(
          {},
          { name, memoryClass, orgRef: org, shortDescription, description, tags, visibility },
          ctx,
        );
        return textResult(
          `Memory created: ${safeEmitEntityUrnV2('memory', created.urn)} (class: ${created.class}, id: ${created.id}). ` +
            'Use amalit_set_active_memory to work in it.',
        );
      } catch (e) {
        return toolErrorResult(e, () => unstorableTextText(e) ?? createMemoryRefusalText(e), 'amalit_create_memory:resolver');
      }
    },
  );
}
