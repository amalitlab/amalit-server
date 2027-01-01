/**
 * What `platform` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3a): the owner-root
 * handlers and the slots of `auth`, `core` and the database client that `platform` fills, under the composition's names
 * (`src/composition/hooks.ts`). A filler belongs to the module that PROVIDES it, so the slots `platform` itself asks of
 * `proj`, `team` and the rest are not here: those are the providers' own.
 *
 * **Order:** every `platform` filler runs first, as one block, before the fillers of the modules above it (`fillAboveCore.ts`
 * calls `fillPlatformForTests()` ahead of them). Before #6897 these fillers sat among the other modules' in that file, so
 * `platform`'s slots were filled in that interleaved order. The set of `provide` calls is the same, and a slot with one provider
 * has the same provider. A `several: true` slot (`urnKinds`, `ownerKinds`, `nodesUsed`, ...) lists its providers in the order they
 * are filled in; `platform`'s was already first in that list, and filling its block first keeps it there. A `beforeAll` here
 * (`nodeFamilies`) registers earlier than it did.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because
 * a module a setup file imports is evaluated before a test's `vi.mock` calls take effect. This file imports only
 * `platform` modules whose imports no test mocks (each such import says why where it is used). It imports no module
 * above `platform`.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../../shared/test/coldImportHookTimeout.js';
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../auth/lib/hooks/ownerRoot.js';
import { authNeeds } from '../../auth/needs.js';
import { coreNeeds, type CoreNeeds, type OwnedNodeFamily } from '../../core/needs.js';
import { dbClientNeeds } from '../../../shared/integrations/db/needs.js';
import { refuseReservedTeamHandle } from '../lib/teamTagSnapshot.js';
import { workerReferenceError } from '../lib/workerReferenceError.js';
import { platformUrnKindList } from '../lib/urnKinds.js';
import { platformOwnerKindList } from '../lib/ownerKinds.js';
import { platformAccessRules } from '../lib/auth/memoryAccessRules.js';
import { registerOwnRightReader } from '../lib/appMemoryLinks.js';
import { agentBaseInheritance } from '../lib/agentBaseInheritance.js';
import { skillExportMergedKeys } from '../lib/skilldoc/exportsMerge.js';
import { agentTaskCreateExtras } from '../lib/taskCreateExtras.js';
import { appInstallTargetWrites } from '../lib/installTarget.js';
import { platformActorGates } from '../lib/actorGates.js';
import { platformChannelsOfMemory } from '../lib/channelsOfMemory.js';

export function fillPlatformForTests(): void {
  const handlers = () => import('../lib/ownerRootHandlers.js');

  registerOwnerRootRenamedHandler('platform', async (tx, fact) => (await handlers()).platformOwnerRootRenamed(tx, fact));
  registerUsersMergedHandler('platform', async (tx, fact) => (await handlers()).platformUsersMerged(tx, fact));

  // `auth`'s two slots (`auth/needs.ts`), under the composition's names. The alias lookup loads `core` when it is first
  // called, like the handlers above: tests mock `core/lib/urnAlias.js`. The handle check is synchronous, so it cannot
  // load its module on the call; `platform/lib/teamTagSnapshot.ts` imports only `graphql` and the mention token, and no
  // test mocks either.

  authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
  authNeeds.provide('userMergeCollisions', 'platform', async (ctx, sourceId, targetId) => (await import('../lib/userMergeCollisions.js')).readableUserMergeCollisions(ctx, sourceId, targetId));

  const erasure = () => import('../controller/operations/erasePersonData.js');
  const agentMemoryLinks = () => import('../lib/agentMemoryLinkCascade.js');

  authNeeds.provide('erasePersonOwnedData', 'platform', async (tx, userId) => (await erasure()).erasePersonOwnedData(tx, userId));
  authNeeds.provide('releasePersonHoldsAndSessions', 'platform', async (tx, userId) => (await erasure()).releasePersonHoldsAndSessions(tx, userId));
  authNeeds.provide('erasePersonConnections', 'platform', async (tx, userId) => (await erasure()).erasePersonConnections(tx, userId));
  authNeeds.provide('erasePersonMemberships', 'platform', async (tx, userId) => (await erasure()).erasePersonMemberships(tx, userId));
  // #6332: the chatbot values about the person. Loaded on the call, like the rest.
  authNeeds.provide('erasePersonChatbotValues', 'platform', async (tx, userId) => (await import('../lib/chatbotValues/store.js')).eraseChatbotValuesAboutPerson(tx, userId));
  authNeeds.provide('deleteOwnerSecrets', 'platform', async (tx, ownerType, ownerId) => (await erasure()).deleteOwnerSecrets(tx, ownerType, ownerId));

  authNeeds.provide('endPersonGrants', 'platform', async (tx, userId) => (await erasure()).endPersonGrants(tx, userId));
  authNeeds.provide('removeOrganizationAgentMemoryLinks', 'platform', async (tx, organizationId) => { await (await agentMemoryLinks()).removeAgentLinksOfOrganization(tx, organizationId); });
  authNeeds.provide('removeOrganizationChatTools', 'platform', async (tx, organizationId, deletedBy) => (await erasure()).removeOrganizationChatTools(tx, organizationId, deletedBy));

  // `auth`'s slot for a member who leaves an organization. Loaded on the call, like the rest.
  const departure = () => import('../lib/grants/departure.js');

  authNeeds.provide('endDepartedMemberGrants', 'platform', async (tx, organizationId, userId, how) => (await departure()).endDepartedMemberGrants(tx, organizationId, userId, how));

  // `auth`'s slot for a person whose access is reduced. Loaded on the call, like the rest.
  const sessionCredential = () => import('../lib/workerSessionCredential.js');

  authNeeds.provide('personAccessReduced', 'platform', async (tx, client, userId, organizationId) => (await sessionCredential()).personAccessReduced(tx, client, userId, organizationId));

  // `auth`'s slot for a worker session's credential at the token step (#1880). Loaded on the call, like the rest.
  authNeeds.provide('checkWorkerSessionCredential', 'platform', async (client, raw) => (await sessionCredential()).acceptWorkerSessionCredential(client, raw));
  authNeeds.provide('workerSessionCredentialLiveInTx', 'platform', async (tx, credentialId, lock) => (await sessionCredential()).workerSessionCredentialLiveInTx(tx, credentialId, lock));

  // `core`'s two slots of a memory's change (`core/needs.ts`), under the composition's names. Loaded on the call, like
  // the rest. No test mocks the fillers' file or `platform/lib/questions/index.js`, which it imports.
  const containment = () => import('../lib/questions/memoryContainment.js');

  coreNeeds.provide('beforeMemoryRemoved', 'platform', async (tx, removal) => (await containment()).questionsBeforeMemoryRemoved(tx, removal));
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', async (tx, reconfiguration) => (await containment()).questionLogBeforeMemoryReconfigured(tx, reconfiguration));

  // `core`'s slot `ownedNodeFamilies`, under the composition's name. `core`'s doors call it inside loops and it answers
  // at once, so it cannot load its module on the call; and it must not be imported here either, because two test files
  // replace `platform/lib/bootPrompt.js` with `vi.mock` and a module this file imports is evaluated before a test's
  // mocks apply. So the families are loaded before the first test of each file, when the file's mocks are in place.
  // A door called earlier than that (while a test file is being collected) is refused, never answered with no family.
  let nodeFamilies: readonly OwnedNodeFamily[] | null = null;

  beforeAll(async () => {
    nodeFamilies = (await import('../lib/ownedNodeFamilies.js')).platformNodeFamilies;
  }, COLD_IMPORT_HOOK_TIMEOUT_MS);

  coreNeeds.provide('ownedNodeFamilies', 'platform', () => {
    if (nodeFamilies === null) {
      throw new Error(
        "core's slot ownedNodeFamilies was read before the test setup loaded the families (src/modules/platform/test/fill.ts " +
          'loads them before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
      );
    }
    return nodeFamilies;
  });

  // `core`'s answer slot `urnKinds`, the composition's lists under its names and in its order (`platform`, then `proj`).
  // Each list states its kinds' type words and `#data` acceptance and loads a kind's resolver only when a URN of the kind
  // is resolved (`platform/lib/urnKinds.ts`), so importing the lists here loads no resolver graph, and a test's `vi.mock`
  // of a module a resolver calls still applies when the resolver is loaded.
  coreNeeds.provide('urnKinds', 'platform', platformUrnKindList);

  // `core`'s answer slot `ownerKinds`, the composition's list under its name. The list states each kind's word, column and
  // parts and loads a kind's body only when a door asks one of its members (`platform/lib/ownerKinds.ts`), so importing
  // it here loads no body, and a test's `vi.mock` of a module a body calls still applies when the body is loaded.
  coreNeeds.provide('ownerKinds', 'platform', platformOwnerKindList);

  // `core`'s answer slot `sharedDataFields`, under the composition's name. Loaded on the call, like the slots of a deletion:
  // the reads await it, and a module this file imports is evaluated before a test's mocks apply.
  const sharedFields = () => import('../lib/declaredMemoryWideFields.js');

  coreNeeds.provide('sharedDataFields', 'platform', async (db, memory) => (await sharedFields()).declaredMemoryWideFields(db, memory));

  // `core`'s required slot `memoryAccessRules`, the composition's record under its name. The record states each rule's key
  // and loads the body of an answer when it is asked (`platform/lib/auth/memoryAccessRules.ts` imports only types), so
  // importing it here loads none of `platform`'s modules, and a test's `vi.mock` of a module a body uses (the
  // installations of an App, the authority anchors) still applies when the body is loaded. Every member it answers on
  // the call is awaited by the gate; the one synchronous read, the record itself, answers at once.
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);

  // `core`'s slots of what a module above writes inside its memory doors (`core/needs.ts`), under the composition's names.
  // The four that are awaited load their module on the call, like the slots of a deletion: a test mocks
  // `core/lib/nodeCrypto.js`, which the chat fillers' file imports. The refusal is synchronous, so it cannot load its
  // module on the call; like the families above, it is loaded before the first test of each file, when that file's mocks
  // are in place, and a refusal asked earlier is refused, never swallowed.
  const chatEncryption = () => import('../lib/chatEncryption.js');
  const agentLinks = () => import('../lib/agentPublicCongruence.js');
  let encryptionHeldBack: CoreNeeds['memoryEncryptionHeldBack'] | null = null;

  beforeAll(async () => {
    encryptionHeldBack = (await chatEncryption()).chatEncryptionHeldBack;
  }, COLD_IMPORT_HOOK_TIMEOUT_MS);

  coreNeeds.provide('memoryEncryptedOnPromotion', 'platform', async (tx, promotion) => (await chatEncryption()).chatsEncryptedOnPromotion(tx, promotion));
  coreNeeds.provide('memoryNodeEncrypted', 'platform', async (tx, node) => (await chatEncryption()).chatOfNodeEncrypted(tx, node));
  coreNeeds.provide('memoryRowsEncrypted', 'platform', async (tx, rows) => (await import('../lib/chatbotValues/store.js')).sealChatbotValuesOfMemory(tx, rows));
  coreNeeds.provide('memoryEncryptionHeldBack', 'platform', (report) => {
    if (encryptionHeldBack === null) {
      throw new Error(
        "core's slot memoryEncryptionHeldBack was asked before the test setup loaded platform's filler (src/modules/platform/test/fill.ts " +
          'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
      );
    }
    encryptionHeldBack(report);
  });
  coreNeeds.provide('beforeMemoryVisibilityChange', 'platform', async (db, change) => (await agentLinks()).agentLinksBeforeVisibilityChange(db, change));
  coreNeeds.provide('memoryVisibilityChanged', 'platform', async (tx, change) => (await agentLinks()).agentLinksOnVisibilityChanged(tx, change));
  coreNeeds.provide('afterMemorySoftDeleted', 'platform', async (tx, deletion) => (await import('../lib/memorySoftDeleted.js')).platformAfterMemorySoftDeleted(tx, deletion));
  coreNeeds.provide('channelsOfMemory', 'platform', () => platformChannelsOfMemory);

  // `core`'s answer slot `memoryInheritance`, `platform`'s record under the composition's name. The record imports only
  // types at load and loads `platform/lib/effectiveSystemMemory.ts` when a member is asked, so importing it here loads
  // none of `platform`'s modules, and a test's `vi.mock` of that file (the race tests of #1885 mock it) still applies.
  coreNeeds.provide('memoryInheritance', 'platform', () => agentBaseInheritance);

  // `core`'s answer slot `mergedPropertyKeys`, `platform`'s function under the composition's name. Its file imports one
  // constant of the skill declaration (no I/O, no module of `platform` beside the declaration reader), and the answer is
  // synchronous, asked under a node's lock, so it cannot be loaded on the call.
  coreNeeds.provide('mergedPropertyKeys', 'platform', skillExportMergedKeys);

  // `core`'s answer slot `taskCreateExtras`, `platform`'s record under the composition's name. The record imports only
  // types at load and loads `platform/lib/taskIndexEdge.ts` when a member is asked, so importing it here loads none of
  // `platform`'s GraphQL helpers, and a test's `vi.mock` of anything they import still applies.
  coreNeeds.provide('taskCreateExtras', 'platform', () => agentTaskCreateExtras);

  // `core`'s answer slot `agentListsTask`, under the composition's name, loaded on the call (a test mocks `platform`'s files).
  coreNeeds.provide('agentListsTask', 'platform', async (...args) => (await import('../lib/agentListsTask.js')).agentListsTask(...args));
  // `core`'s answer slot `installTarget`, `platform`'s record under the composition's name. The record imports only types at
  // load and loads `platform/api/graphql/schema/installMemory.ts` when it is asked, so importing it here loads none of
  // `platform`'s GraphQL helpers, and a test's `vi.mock` of anything they import still applies.
  coreNeeds.provide('installTarget', 'platform', () => appInstallTargetWrites);
  coreNeeds.provide('actorGates', 'platform', () => platformActorGates);

  // The own-right reader of `platform`'s link and read-grant judges (`platform/lib/appMemoryLinks.ts`), as the composition
  // registers it (`registerLinkReader` in `src/composition/hooks.ts`). It loads `core`'s GraphQL helpers on the call, not
  // here: they import much of the tree, and a test's `vi.mock` of any of it must still apply (the header above). A test that
  // loads the composition's resolver map, or the composition itself, registers the helpers' function directly.
  registerOwnRightReader(async (ctx, memoryId) =>
    (await import('../../core/api/graphql/schema/resolvers.helpers.js')).holdsContentReadIndependently(ctx as never, memoryId));

  // The database client's two slots (`shared/integrations/db/needs.ts`), under the composition's names. Both are called
  // inside a statement and answer at once, so neither can load its module on the call. Neither needs to:
  // `platform/lib/workerReferenceError.ts` imports only `graphql` and the generated client, and no test mocks it
  // (`core`'s own slot of the two is filled in `core/test/fill.ts`).
  dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);
}
