/**
 * The error envelope of the scope tools (#7499). Shared by `core`'s own tools (`scopeTools.ts`, `coreTools.ts`) and by the
 * composition's `src/composition/mcp/channelTools.ts`, `registerTools.ts` and `server.ts`.
 */
import { GraphQLError } from 'graphql';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { AgentNotFoundError, AppNotFoundError, OrganizationNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { MemoryNotFoundError } from '../lib/asset/gate.js';
import { refusalResult } from './toolError.js';

/** A resolver refusal as `[<code>] <message>` text, the app-selection envelope convention. */
export const scopeErrorResult = (e: unknown) => {
  if (e instanceof GraphQLError) {
    return refusalResult(`[${String(e.extensions?.code ?? 'ERROR').toLowerCase()}] ${e.message}`);
  }
  // A ref that names nothing is the caller's input, not a server fault
  // (Copilot on PR #1160): keep it inside the `[code]` envelope.
  if (
    e instanceof AppNotFoundError ||
    e instanceof AgentNotFoundError ||
    e instanceof OrganizationNotFoundError ||
    e instanceof MemoryNotFoundError
  ) {
    return refusalResult('[not_found] No match for the given ref.');
  }
  if (e instanceof UrnNotQualifiedError) return refusalResult(`[bad_user_input] ${refusalText(e)}`);
  throw e;
};
