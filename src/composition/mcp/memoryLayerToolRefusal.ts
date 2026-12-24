/**
 * The MCP refusal of `core`'s slot `toolRefusal` that a server of `auth` and `core` alone can meet (hadron-server#6899,
 * pull request 4): the URN library's federation refusal (#700). The full server's answer (`toolRefusals.ts`) asks the same
 * function for it, after `platform`'s superseded session and before `platform`'s `args` nesting; the three classes are
 * disjoint, so the order changes no answer.
 *
 * This file loads nothing of a module above `core` (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import { refusalResult, type ToolRefusalResult } from '../../modules/core/mcp/toolError.js';
import { isFederationRefusal } from '../../shared/lib/urnFederation.js';
import { refusalText } from '../../shared/lib/refEcho.js';

/**
 * #700: the URN library's federation refusal as a tool result, led by its code `[federation_not_supported]`. #7902: the
 * one tool-facing function is `core`'s `urnRefusalResult` (`core/mcp/toolError.ts`), which asks the slot for this answer.
 */
export function federatedUrnResult(error: unknown): ToolRefusalResult {
  return refusalResult(`[federation_not_supported] ${refusalText(error)}`);
}

/** The memory-only server's slot `toolRefusal`: the federation refusal's answer, or null for any other error. */
export function memoryLayerToolRefusal(error: unknown): ToolRefusalResult | null {
  return isFederationRefusal(error) ? federatedUrnResult(error) : null;
}
