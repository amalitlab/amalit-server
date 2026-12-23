/**
 * What `chatbot` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3e): `core`'s
 * answer slot `containerParents`, under the composition's name (`src/composition/hooks.ts`). A filler belongs to the
 * module that PROVIDES it. `chatbot` imports `platform` and below, so this file imports no module above `platform`.
 *
 * **Order:** `fillAboveCore.ts` calls `fillChatbotForTests()` after billing's. The slot has no second provider, so the
 * order does not change a result.
 *
 * The rule of the setup holds for what a test mocks: this file imports `chatbot/lib/containerParents.ts` statically, as
 * the setup file did, because the slot is a record that is read at once. That file imports only types at load and loads
 * its bodies when a member is asked, so no module a test mocks is evaluated early.
 */
import { coreNeeds } from '../../core/needs.js';
import { chatbotContainerParents } from '../lib/containerParents.js';

export function fillChatbotForTests(): void {
  // `core`'s answer slot `containerParents`, `chatbot`'s record under the composition's name. The record imports only types
  // at load and loads `chatbot/lib/chatbotAncestors.ts` when a member is asked, so importing it here loads none of
  // `platform`'s Agent reads, and a test's `vi.mock` of anything they import still applies.
  coreNeeds.provide('containerParents', 'chatbot', () => chatbotContainerParents);
}
