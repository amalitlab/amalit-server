/**
 * #6153: the test setup fills `core`'s effect slots as the composition does (`src/composition/test/registerHooks.ts`).
 *
 * This file loads nothing of the composition, so what it reads is what the setup provided: a test file that never
 * imports the server's resolver map still records a node's use through `analytics`. The setup loads each filler's module
 * before the first test of a file and not when it is imported (tests replace these modules with `vi.mock`, which a
 * module the setup imports would escape), so an announcement while a file is still being collected is refused.
 *
 * The test before the last holds the same for the answer slot `sharedDataFields`: with the setup's filler missing, a test that never
 * loads the composition would read the stated default (no declared shared field) and still pass.
 * The test after it holds it for the answer slot `memoryInheritance` (stated default: nothing is inherited), the next
 * one for the answer slot `mergedPropertyKeys` (stated default: no key of `properties` merges member by member), the
 * next one for the record `taskCreateExtras` (stated default: none, so the task create refuses its two Agent extras),
 * the next one for the record `containerParents` (stated default: a write adds no parent above its node), and the last
 * one for the record `installTarget` (stated default: none, so a write that names an App's install memory is refused).
 */
import { describe, expect, it, vi } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { nodesUsed } from '../../modules/core/lib/nodeUse.js';
import { announceNodesMoved } from '../../modules/core/lib/nodesMoved.js';
import { declaredMemoryWideFields } from '../../modules/core/lib/memoryDataView.js';
import { effectiveScope } from '../../modules/core/lib/memoryInheritance.js';
import { patchProperties } from '../../modules/core/lib/propertiesPatch.js';
import { withTaskSkillExport } from '../../modules/core/lib/taskCreateExtras.js';
import { NO_CONTAINER_PARENTS } from '../../modules/core/needs.js';

const ref = { id: 'n1', loc: 'a', memoryId: 'm1' };

/** What an announcement does while this file is collected, before the setup has loaded the recorder. */
const atCollection = ((): unknown => {
  try { nodesUsed({} as never, 'read', ref, { workerCredential: null }); return null; } catch (e) { return e; }
})();

const movedAtCollection = ((): unknown => {
  try { announceNodesMoved({} as never, { fromMemoryId: 'a', toMemoryId: 'b', moved: [], clientId: null }); return null; } catch (e) { return e; }
})();

describe("the test setup fills core's effect slots", () => {
  it("nodesUsed: under the composition's name, with analytics's usage record", async () => {
    expect(coreNeeds.providers().nodesUsed).toEqual(['analytics']);
    const createMany = vi.fn(async () => ({ count: 1 }));
    const db = { usageEvent: { createMany } } as never;

    nodesUsed(db, 'read', ref, { workerCredential: null, userId: 'u1', clientId: 'c1' });

    const { drainNodeUsage } = await import('../../modules/analytics/lib/usageRecorder.js');
    await drainNodeUsage(db);
    expect(createMany).toHaveBeenCalledOnce();
    expect(createMany.mock.calls[0]).toMatchObject([{ data: [{ type: 'read', nodeId: 'n1', nodeLoc: 'a', memoryId: 'm1', userId: 'u1', createdBy: 'c1' }] }]);
  });

  it("nodesMoved: under the composition's name, with tools/gh's mirror of a committed move", async () => {
    expect(coreNeeds.providers().nodesMoved).toEqual(['tools/gh']);
    const [filler] = coreNeeds.each('nodesMoved');
    const { mirrorNodeMoveToGit } = await import('../../tools/gh/integrations/github/mirrorNodeMove.js');
    // The mirror reads the two memories from the client it is given; a client that records what is asked of it shows
    // the filler reached the mirror, and the mirror catches the failure of that fake client and resolves.
    const asked = (into: string[]) => new Proxy({}, { get: (_t, key) => { into.push(String(key)); return undefined; } }) as never;
    const viaFiller: string[] = [];
    const direct: string[] = [];
    await expect(filler!(asked(viaFiller), { fromMemoryId: 'nm-1', toMemoryId: 'nm-2', moved: [{ id: 'n1', previousLoc: 'a', loc: 'b' }], clientId: null }))
      .resolves.toBeUndefined();
    await expect(mirrorNodeMoveToGit(asked(direct), { srcMemoryId: 'nm-1', destMemoryId: 'nm-2', moved: [{ id: 'n1', previousLoc: 'a' }] }))
      .resolves.toBeUndefined();
    expect(direct.length).toBeGreaterThan(0);
    expect(viaFiller).toEqual(direct);
  });

  it("embeddingSpent: under the composition's name, with billing's record of the spend", async () => {
    expect(coreNeeds.providers().embeddingSpent).toEqual(['billing']);
    const { recordEmbeddingSpend } = await import('../../modules/billing/lib/metering/embeddingSpend.js');
    // A client that records what is asked of it shows the filler reached billing's record, which catches the failure.
    const asked = (into: string[]) => new Proxy({}, { get: (_t, key) => { into.push(String(key)); return undefined; } }) as never;
    const spend = { nodeId: 'n1', nodeLoc: 'a', memoryId: 'm1', organizationId: null, provider: 'p', model: 'm', tokensIn: 1 };
    const viaSlot: string[] = [];
    const direct: string[] = [];
    await expect(coreNeeds.use('embeddingSpent')(asked(viaSlot), spend)).resolves.toBeNull();
    await expect(recordEmbeddingSpend(asked(direct), spend)).resolves.toBeNull();
    expect(direct.length).toBeGreaterThan(0);
    expect(viaSlot).toEqual(direct);
  });

  it("recordedCall: under the composition's name, with team's recorder, which runs the call inside its own context", async () => {
    expect(coreNeeds.providers().recordedCall).toEqual(['team']);
    const { recordedKeyCall } = await import('../../modules/team/lib/hostOperations/hostKey.js');
    // A use recorded inside a call team's recorder runs is nested, and records nothing: the nested recorder never asks its
    // client anything. Run through the slot, that shows the slot's filler is team's recorder and ran the call.
    const asked = (into: string[]) => new Proxy({}, { get: (_t, key) => { into.push(String(key)); return undefined; } }) as never;
    const nested: string[] = [];
    const answer = await coreNeeds.use('recordedCall')(asked([]), { appKeyId: 'k', appId: 'a' }, 'read',
      () => recordedKeyCall(asked(nested), { appKeyId: 'k', appId: 'a' }, 'read', async () => 'inner', () => 1), null);
    expect(answer).toBe('inner');
    expect(nested).toEqual([]);
  });

  it('nodesMoved: a move announced while the file is collected is refused, never dropped', () => {
    expect(movedAtCollection).toBeInstanceOf(Error);
    expect((movedAtCollection as Error).message).toContain('before the test setup loaded the mirror');
  });

  it('nodesUsed: an announcement while the file is collected is refused, never dropped', () => {
    expect(atCollection).toBeInstanceOf(Error);
    expect((atCollection as Error).message).toContain('before the test setup loaded the usage recorder');
  });

  it("sharedDataFields: under the composition's name, answered by platform's reading of the host Agent", async () => {
    expect(coreNeeds.providers().sharedDataFields).toEqual(['platform']);
    // A client that refuses every read: platform's answer reads the Agent's install for a memory with an App and an
    // Agent, so the refusal comes back; the stated default would answer the empty set without a read.
    const refusing = new Proxy({}, { get: () => { throw new Error('platform read the client'); } }) as never;
    const memory = { id: 'm1', class: 'app', appId: 'a1', sharedMemoryOfAgentId: 'g1', userMemoryOfAgentId: null };
    await expect(declaredMemoryWideFields(refusing, memory)).rejects.toThrow('platform read the client');
  });

  it("memoryInheritance: under the composition's name, answered by platform's base-chain record", async () => {
    // With the setup's filler missing, a test that never loads the composition would read the stated default (nothing
    // is inherited) and a read of a derived Agent's memory would silently lose its base's nodes.
    expect(coreNeeds.providers().memoryInheritance).toEqual(['platform']);
    const { agentBaseInheritance } = await import('../../modules/platform/lib/agentBaseInheritance.js');
    expect(coreNeeds.use('memoryInheritance')()).toBe(agentBaseInheritance);
    // platform's answer reads `agents` on the client it is given; the stated default answers without a read.
    const refusing = new Proxy({}, { get: () => { throw new Error('platform read the client'); } }) as never;
    await expect(effectiveScope(refusing, ['m1'])).rejects.toThrow('platform read the client');
  });

  it("mergedPropertyKeys: under the composition's name, answered by platform's skill-export key", async () => {
    // With the setup's filler missing, a test that never loads the composition would read the stated default (no key)
    // and a patch of one skill host would silently replace every sibling host.
    expect(coreNeeds.providers().mergedPropertyKeys).toEqual(['platform']);
    const { skillExportMergedKeys } = await import('../../modules/platform/lib/skilldoc/exportsMerge.js');
    expect(coreNeeds.use('mergedPropertyKeys')).toBe(skillExportMergedKeys);
    expect(patchProperties({ exports: { a: { x: 1 } } }, { exports: { b: { y: 2 } } })).toEqual({ exports: { a: { x: 1 }, b: { y: 2 } } });
  });

  it("taskCreateExtras: under the composition's name, answered by platform's record", async () => {
    // With the setup's filler missing, a test that never loads the composition would read the stated default (none) and
    // every task create that asks for an Agent's task list or a skill export would be refused.
    expect(coreNeeds.providers().taskCreateExtras).toEqual(['platform']);
    const { agentTaskCreateExtras } = await import('../../modules/platform/lib/taskCreateExtras.js');
    expect(coreNeeds.use('taskCreateExtras')()).toBe(agentTaskCreateExtras);
    expect(await withTaskSkillExport({ keep: 1 }, { name: 'deploy', description: 'Use when deploying the service.' }, { loc: 'tasks:deploy', content: 'steps' }))
      .toEqual({ keep: 1, exports: { claudeSkill: { name: 'deploy', description: 'Use when deploying the service.', enable: true } } });
  });

  it("containerParents: under the composition's name, answered by chatbot's record", async () => {
    // With the setup's filler missing, a test that never loads the composition would read the stated default (no parent)
    // and a chatbot Agent's conversation, stage or prompt node would be written with no container above it.
    expect(coreNeeds.providers().containerParents).toEqual(['chatbot']);
    const { chatbotContainerParents } = await import('../../modules/chatbot/lib/containerParents.js');
    expect(coreNeeds.use('containerParents')()).toBe(chatbotContainerParents);
    expect(coreNeeds.use('containerParents')()).not.toBe(NO_CONTAINER_PARENTS);
  });

  it("installTarget: under the composition's name, answered by platform's record", async () => {
    // With the setup's filler missing, a test that never loads the composition would read the stated default (none) and
    // every write that names an App's install memory would be refused.
    expect(coreNeeds.providers().installTarget).toEqual(['platform']);
    const { appInstallTargetWrites } = await import('../../modules/platform/lib/installTarget.js');
    expect(coreNeeds.use('installTarget')()).toBe(appInstallTargetWrites);
  });
});
