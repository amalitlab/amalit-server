/**
 * hadron-server#6899 (pull request 4; slice 35 of #6864): what a server of `auth` and `core` alone answers for every required
 * slot of `auth`, `core` and the database client that a module above `core` fills on the full server. With these and the
 * memory-only answers written earlier (`../memoryOnly*.ts`), no required slot is left empty at that level
 * (`src/composition/test/fillerLevel6897.test.ts`). No new slot is declared.
 *
 * Each answer follows from what the memory-only server has, and lacks:
 *
 * | Slot | Answer | Why |
 * |---|---|---|
 * | `auth.erasePersonOwnedData` | `core`'s own part of `platform`'s filler: collect the file keys of the person's memories, delete the memories; return the purge of the files | `platform`'s filler deletes the person's Apps, runs and Agents first, and calls `core` for the memories. A filler that did nothing would report the person erased and keep their memories |
 * | `auth.erasePersonMemberships` | `core`'s own part again: the person's memory shares and memberships, then their configuration templates | as above: `platform`'s filler calls these two of `core` between its own tables |
 * | `auth.ownerLedgerSnapshotFresh`, `detachOwnerFromLedger` (the credit ledger, `billing`), `releasePersonHoldsAndSessions`, `erasePersonConnections`, `deleteOwnerSecrets`, `endPersonGrants`, `removeOrganizationChatTools`, `removeOrganizationAgentMemoryLinks`, `endDepartedMemberGrants`, `personAccessReduced` (`platform`) | nothing to do | the tables they write belong to modules this server lacks, and are empty: the record of installed modules (`auth/lib/installedModules.ts`) refuses this server on a database that a server with those modules has used |
 * | `auth.erasePersonChatbotValues` | `{ removed: 0 }` | no `platform`, so no table of chatbot values to erase from (amalit-server#6332) |
 * | `auth.checkWorkerSessionCredential` | not live, reason `unknown` (the answer `auth/needs.ts` names for a server without worker sessions) | there are no worker sessions; the credential is refused as any unknown key is |
 * | `auth.workerSessionCredentialLiveInTx` | `false` | it is asked only for a credential the token step accepted, which never happens here; `false` refuses, never admits |
 * | `core.beforeMemoryRemoved`, `core.beforeMemoryReconfigured` | nothing | nothing holds a memory: the question logs are `platform`'s |
 * | `core.afterMemorySoftDeleted` | nothing | the links to a deleted memory are the Agents' (`agent_memory_items`), `platform`'s; there is no Agent |
 * | `core.channelsOfMemory` | a record that finds no Channel (`memoryOnlyChannelsOfMemory`) | Channels are `platform`'s; this server writes none |
 * | `core.ownedNodeFamilies` | the empty list | the node families above `core` (boot prompts, questions, messages, chat roots) are `platform`'s, and their nodes are not in a database this server may serve (the start check) |
 * | `core.agentListsTask` | `false` | there is no Agent |
 * | `core.clientErrorMappings` | `../api/graphql/memoryOnlyErrorMappings.ts`: the entries of `shared`, `auth`, `core` and the composition, in the full list's order; the full list is built from the same entries | the classes of a module above `core` are never thrown here |
 * | `core.toolRefusal` | the federated URN's refusal (`../mcp/memoryOnlyToolRefusal.ts`), else `null` | the URN library in `shared` raises it, so it can occur here; the superseded session and the `args` nesting are `platform`'s |
 * | `shared/db.refusalOfDatabaseError` | `null` | the one error it recognises names a worker, and there are none |
 *
 * The test setup fills these slots too, at the `core` level (`test/fillMemoryOnly.ts`), and a module a setup file imports is
 * evaluated before a test's `vi.mock` applies. So this file imports no code of `core`'s erasure or of the error lists: they
 * are handed in (`MemoryOnlyParts`). The server's `fill.ts` hands in the functions themselves; the test setup hands in ones
 * that load them when first called, as `core`'s own test filler does (`core/test/fill.ts`).
 *
 * This file loads nothing of a module above `core` (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import { authNeeds, type AfterCommit } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import type { Prisma } from '../../generated/prisma/index.js';
import type { SlotFunction } from '../../shared/lib/needs.js';
import type { CoreNeeds } from '../../modules/core/needs.js';
import type { CollectedAssetKeys } from '../../modules/core/lib/asset/purge.js';
import { memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { memoryOnlyAppRowActs } from '../memoryOnlyAppRowActs.js';
import { memoryOnlyGitFields } from '../memoryOnlyGitFields.js';
import {
  memoryOnlyBeforeVisibilityChange,
  memoryOnlyEncryptedOnPromotion,
  memoryOnlyEncryptionHeldBack,
  memoryOnlyNodeEncrypted,
  memoryOnlyRowsEncrypted,
  memoryOnlyVisibilityChanged,
  memoryOnlyChannelsOfMemory,
} from '../memoryOnlyMemoryChanges.js';

/** The provider name every answer here is registered under. */
export const MEMORY_ONLY_PROVIDER = 'memory-only';

/** `core`'s erasure of a person's memories, handed in (`core/controller/operations/erasePersonMemories.ts`, `core/lib/asset/purge.ts`). */
export interface PersonMemoryErasure {
  readonly collectPersonMemoryAssetKeys: (tx: Prisma.TransactionClient, userId: string) => Promise<CollectedAssetKeys>;
  readonly erasePersonMemories: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  readonly erasePersonMemoryLinks: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  readonly erasePersonConfigTemplates: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  readonly purgeCollectedAssetObjects: (collected: CollectedAssetKeys, reason: string) => Promise<void>;
}

/**
 * `auth.erasePersonOwnedData`: the asset keys of the person's memories are collected before anything is deleted (the
 * order of `platform`'s filler, which collects them before its App delete), then the memories go, with their nodes, shares
 * and members by the cascade. The purge of the file bytes runs after the commit.
 */
export function memoryOnlyErasePersonOwnedData(core: PersonMemoryErasure) {
  return async (tx: Prisma.TransactionClient, userId: string): Promise<AfterCommit> => {
    const assetKeys = await core.collectPersonMemoryAssetKeys(tx, userId);
    await core.erasePersonMemories(tx, userId);
    // Never an unhandled rejection: the erasure is committed, and a purge that rejects (it catches every object delete
    // itself, so only its own audit line could) is logged, never rethrown.
    return () => {
      core.purgeCollectedAssetObjects(assetKeys, `deleteUserAccount(${userId})`)
        .catch((err: unknown) => { console.error(`[after-commit] purge of the erased person's file objects failed (user ${userId}): ${err instanceof Error ? err.name : typeof err}`); });
    };
  };
}

/** `auth.erasePersonMemberships`: what links the person to memories that survive, then the person's own templates. */
export function memoryOnlyErasePersonMemberships(core: PersonMemoryErasure) {
  return async (tx: Prisma.TransactionClient, userId: string): Promise<void> => {
    await core.erasePersonMemoryLinks(tx, userId);
    await core.erasePersonConfigTemplates(tx, userId);
  };
}

const nothingToDo = async (): Promise<void> => {};
const nothingAfterCommit = async (): Promise<AfterCommit> => () => {};

/**
 * What is handed in: the two answers that name every error class (`../api/graphql/memoryOnlyErrorMappings.ts`,
 * `../mcp/memoryOnlyToolRefusal.ts`), and `core`'s erasure of a person's memories.
 */
export interface MemoryOnlyParts {
  readonly clientErrorMappings: SlotFunction<CoreNeeds['clientErrorMappings']>;
  readonly toolRefusal: SlotFunction<CoreNeeds['toolRefusal']>;
  readonly erasure: PersonMemoryErasure;
}

/** Fills every slot this file answers, and the `core` slots the earlier memory-only files answer, under `memory-only`. */
export function provideMemoryOnlyAnswers(parts: MemoryOnlyParts): void {
  const p = MEMORY_ONLY_PROVIDER;
  // `auth`, deleting an owner, in the order of a person's erasure (`auth/needs.ts`).
  authNeeds.provide('ownerLedgerSnapshotFresh', p, nothingToDo);
  // No `fed` here, so no registry rows (amalit-server#8921). The optional registry slots keep their island defaults.
  authNeeds.provide('erasePersonRegistryRows', p, async () => ({ linkedServers: [], hadReceipt: false }));
  authNeeds.provide('erasePersonOwnedData', p, memoryOnlyErasePersonOwnedData(parts.erasure));
  authNeeds.provide('releasePersonHoldsAndSessions', p, nothingToDo);
  authNeeds.provide('erasePersonConnections', p, nothingAfterCommit);
  authNeeds.provide('erasePersonMemberships', p, memoryOnlyErasePersonMemberships(parts.erasure));
  authNeeds.provide('erasePersonChatbotValues', p, async () => ({ removed: 0 }));
  authNeeds.provide('deleteOwnerSecrets', p, nothingToDo);
  authNeeds.provide('detachOwnerFromLedger', p, nothingToDo);
  authNeeds.provide('endPersonGrants', p, nothingToDo);
  authNeeds.provide('removeOrganizationChatTools', p, nothingAfterCommit);
  authNeeds.provide('removeOrganizationAgentMemoryLinks', p, nothingToDo);
  // `auth`: a member leaves an organization; a person's access is reduced; a worker session's credential.
  authNeeds.provide('endDepartedMemberGrants', p, nothingToDo);
  authNeeds.provide('personAccessReduced', p, nothingToDo);
  authNeeds.provide('checkWorkerSessionCredential', p, async () => ({ live: false, reason: 'unknown' }));
  authNeeds.provide('workerSessionCredentialLiveInTx', p, async () => false);
  // `core`.
  coreNeeds.provide('beforeMemoryRemoved', p, nothingToDo);
  coreNeeds.provide('beforeMemoryReconfigured', p, nothingToDo);
  coreNeeds.provide('ownedNodeFamilies', p, () => []);
  coreNeeds.provide('agentListsTask', p, async () => false);
  coreNeeds.provide('clientErrorMappings', p, parts.clientErrorMappings);
  coreNeeds.provide('toolRefusal', p, parts.toolRefusal);
  coreNeeds.provide('memoryAccessRules', p, memoryOnlyAccessRules);
  coreNeeds.provide('appRowActs', p, memoryOnlyAppRowActs);
  coreNeeds.provide('memoryGitFields', p, memoryOnlyGitFields);
  coreNeeds.provide('memoryEncryptedOnPromotion', p, memoryOnlyEncryptedOnPromotion);
  coreNeeds.provide('memoryNodeEncrypted', p, memoryOnlyNodeEncrypted);
  coreNeeds.provide('memoryRowsEncrypted', p, memoryOnlyRowsEncrypted);
  coreNeeds.provide('memoryEncryptionHeldBack', p, memoryOnlyEncryptionHeldBack);
  coreNeeds.provide('beforeMemoryVisibilityChange', p, memoryOnlyBeforeVisibilityChange);
  coreNeeds.provide('memoryVisibilityChanged', p, memoryOnlyVisibilityChanged);
  coreNeeds.provide('afterMemorySoftDeleted', p, nothingToDo);
  coreNeeds.provide('channelsOfMemory', p, () => memoryOnlyChannelsOfMemory);
  // The database client.
  dbClientNeeds.provide('refusalOfDatabaseError', p, () => null);
}
