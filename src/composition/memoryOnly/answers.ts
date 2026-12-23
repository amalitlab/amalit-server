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
 * | `auth.ownerLedgerSnapshotFresh`, `detachOwnerFromLedger` (the credit ledger, `billing`), `releasePersonHoldsAndSessions`, `erasePersonConnections`, `deleteOwnerSecrets`, `endPersonGrants`, `removeOrganizationChatTools`, `endDepartedMemberGrants`, `personAccessReduced` (`platform`) | nothing to do | the tables they write belong to modules this server lacks, and are empty: the record of installed modules (`auth/lib/installedModules.ts`) refuses this server on a database that a server with those modules has used |
 * | `auth.checkWorkerSessionCredential` | not live, reason `unknown` (the answer `auth/needs.ts` names for a server without worker sessions) | there are no worker sessions; the credential is refused as any unknown key is |
 * | `auth.workerSessionCredentialLiveInTx` | `false` | it is asked only for a credential the token step accepted, which never happens here; `false` refuses, never admits |
 * | `core.beforeMemoryRemoved`, `core.beforeMemoryReconfigured` | nothing | nothing holds a memory: the question logs are `platform`'s |
 * | `core.ownedNodeFamilies` | the empty list | the node families above `core` (boot prompts, questions, messages, chat roots) are `platform`'s, and their nodes are not in a database this server may serve (the start check) |
 * | `core.agentListsTask` | `false` | there is no Agent |
 * | `core.clientErrorMappings` | `../api/graphql/memoryLayerErrorMappings.ts`: the entries of `shared`, `auth`, `core` and the composition, in the full list's order; the full list is built from the same entries | the classes of a module above `core` are never thrown here |
 * | `core.toolRefusal` | the federated URN's refusal (`../mcp/memoryLayerToolRefusal.ts`), else `null` | the URN library in `shared` raises it, so it can occur here; the superseded session and the `args` nesting are `platform`'s |
 * | `shared/db.refusalOfDatabaseError` | `null` | the one error it recognises names a worker, and there are none |
 *
 * The test setup fills these slots too, at the `core` level (`test/fillMemoryOnly.ts`), and a module a setup file imports is
 * evaluated before a test's `vi.mock` applies. So the erasure answers load `core`'s erasure file when first called, as
 * `core`'s own test filler does (`core/test/fill.ts`), and the two answers that name every error class this server meets
 * (`clientErrorMappings`, `toolRefusal`) are handed in: the server's `fill.ts` hands in the lists themselves, the test setup
 * loads them before a file's first test, as `test/fillComposition.ts` does for the full lists.
 *
 * This file loads nothing of a module above `core` (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import { authNeeds, type AfterCommit } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import type { Prisma } from '../../generated/prisma/index.js';
import type { SlotFunction } from '../../shared/lib/needs.js';
import type { CoreNeeds } from '../../modules/core/needs.js';
import { memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { memoryOnlyAppRowActs } from '../memoryOnlyAppRowActs.js';
import { memoryOnlyGitFields } from '../memoryOnlyGitFields.js';
import {
  memoryOnlyBeforeVisibilityChange,
  memoryOnlyEncryptedOnPromotion,
  memoryOnlyEncryptionHeldBack,
  memoryOnlyNodeEncrypted,
  memoryOnlyVisibilityChanged,
} from '../memoryOnlyMemoryChanges.js';

/** The provider name every answer here is registered under. */
export const MEMORY_ONLY_PROVIDER = 'memory-only';

const erasure = () => import('../../modules/core/controller/operations/erasePersonMemories.js');
const purge = () => import('../../modules/core/lib/asset/purge.js');

/**
 * `auth.erasePersonOwnedData`: the asset keys of the person's memories are collected before anything is deleted (the
 * order of `platform`'s filler, which collects them before its App delete), then the memories go, with their nodes, shares
 * and members by the cascade. The purge of the file bytes runs after the commit.
 */
export async function memoryOnlyErasePersonOwnedData(tx: Prisma.TransactionClient, userId: string): Promise<AfterCommit> {
  const { collectPersonMemoryAssetKeys, erasePersonMemories } = await erasure();
  const { purgeCollectedAssetObjects } = await purge();
  const assetKeys = await collectPersonMemoryAssetKeys(tx, userId);
  await erasePersonMemories(tx, userId);
  return () => { void purgeCollectedAssetObjects(assetKeys, `deleteUserAccount(${userId})`); };
}

/** `auth.erasePersonMemberships`: what links the person to memories that survive, then the person's own templates. */
export async function memoryOnlyErasePersonMemberships(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const { erasePersonConfigTemplates, erasePersonMemoryLinks } = await erasure();
  await erasePersonMemoryLinks(tx, userId);
  await erasePersonConfigTemplates(tx, userId);
}

const nothingToDo = async (): Promise<void> => {};
const nothingAfterCommit = async (): Promise<AfterCommit> => () => {};

/** The two answers handed in: `../api/graphql/memoryLayerErrorMappings.ts` and `../mcp/memoryLayerToolRefusal.ts`. */
export interface MemoryLayerRefusals {
  readonly clientErrorMappings: SlotFunction<CoreNeeds['clientErrorMappings']>;
  readonly toolRefusal: SlotFunction<CoreNeeds['toolRefusal']>;
}

/** Fills every slot this file answers, and the `core` slots the earlier memory-only files answer, under `memory-only`. */
export function provideMemoryOnlyAnswers(refusals: MemoryLayerRefusals): void {
  const p = MEMORY_ONLY_PROVIDER;
  // `auth`, deleting an owner, in the order of a person's erasure (`auth/needs.ts`).
  authNeeds.provide('ownerLedgerSnapshotFresh', p, nothingToDo);
  authNeeds.provide('erasePersonOwnedData', p, memoryOnlyErasePersonOwnedData);
  authNeeds.provide('releasePersonHoldsAndSessions', p, nothingToDo);
  authNeeds.provide('erasePersonConnections', p, nothingAfterCommit);
  authNeeds.provide('erasePersonMemberships', p, memoryOnlyErasePersonMemberships);
  authNeeds.provide('deleteOwnerSecrets', p, nothingToDo);
  authNeeds.provide('detachOwnerFromLedger', p, nothingToDo);
  authNeeds.provide('endPersonGrants', p, nothingToDo);
  authNeeds.provide('removeOrganizationChatTools', p, nothingAfterCommit);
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
  coreNeeds.provide('clientErrorMappings', p, refusals.clientErrorMappings);
  coreNeeds.provide('toolRefusal', p, refusals.toolRefusal);
  coreNeeds.provide('memoryAccessRules', p, memoryOnlyAccessRules);
  coreNeeds.provide('appRowActs', p, memoryOnlyAppRowActs);
  coreNeeds.provide('memoryGitFields', p, memoryOnlyGitFields);
  coreNeeds.provide('memoryEncryptedOnPromotion', p, memoryOnlyEncryptedOnPromotion);
  coreNeeds.provide('memoryNodeEncrypted', p, memoryOnlyNodeEncrypted);
  coreNeeds.provide('memoryEncryptionHeldBack', p, memoryOnlyEncryptionHeldBack);
  coreNeeds.provide('beforeMemoryVisibilityChange', p, memoryOnlyBeforeVisibilityChange);
  coreNeeds.provide('memoryVisibilityChanged', p, memoryOnlyVisibilityChanged);
  // The database client.
  dbClientNeeds.provide('refusalOfDatabaseError', p, () => null);
}
