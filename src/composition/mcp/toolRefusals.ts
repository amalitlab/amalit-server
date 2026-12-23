/**
 * The MCP refusals only a module above `core` can build (#6871): a superseded session (`platform`), a federated URN
 * (`fed`) and an `args` nesting past the limit (`platform`). `core`'s `toolErrorResult` and `withToolErrorBoundary`
 * (`core/mcp/toolError.ts`) ask them through the required slot `toolRefusal` (`core/needs.ts`), which the composition fills
 * with {@link moduleToolRefusal} (`src/composition/hooks.ts`, and the tests' twin). The answers are the ones those two
 * functions gave before the move, word for word (the same answers; the three module refusals are now asked first, and the classes are disjoint).
 */
import type { GraphQLError } from 'graphql';
import { refusalResult, type ToolRefusalResult } from '../../modules/core/mcp/toolError.js';
import { isFederationRefusal } from '../../modules/fed/lib/federationRefusal.js';
import { isSessionSupersededError, sessionSupersededEnvelope } from '../../modules/platform/lib/sessionSuperseded.js';
import { TemplateArgsTooDeepError } from '../../modules/platform/lib/templateArgs.js';
import { refusalText } from '../../shared/lib/refEcho.js';

/**
 * #700: the URN library's federation refusal as a tool result, led by its code `[federation_not_supported]`. #7902: the
 * one tool-facing function is `core`'s `urnRefusalResult` (`core/mcp/toolError.ts`), which asks the slot for this answer.
 */
function federatedUrnResult(error: unknown) {
  return refusalResult(`[federation_not_supported] ${refusalText(error)}`);
}

/** #5750: `args` nested past 32 levels, in the same shape at every run tool, whichever door raised it. */
function templateArgsDepthResult(error: TemplateArgsTooDeepError) {
  return refusalResult(`[bad_user_input] ${error.message}`);
}

function supersededResult(error: GraphQLError) {
  return { ...refusalResult('Session superseded.'), structuredContent: { error: sessionSupersededEnvelope(error) } };
}

/** The slot `toolRefusal` of `core`: the answer for one of the three classes above, or null for any other error. */
export function moduleToolRefusal(error: unknown): ToolRefusalResult | null {
  if (isSessionSupersededError(error)) return supersededResult(error);
  if (isFederationRefusal(error)) return federatedUrnResult(error);
  if (error instanceof TemplateArgsTooDeepError) return templateArgsDepthResult(error);
  return null;
}
