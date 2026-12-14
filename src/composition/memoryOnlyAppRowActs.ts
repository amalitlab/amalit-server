/**
 * #6153 (S7): the record a server composed WITHOUT the modules above `core` would provide to `core`'s slot `appRowActs`
 * (`core/needs.ts`, "Who is acting on an `app` row"). It is not wired into the full server: `hooks.ts` provides the
 * full record (`appRowActs.ts`) and never imports this file. It exists so that the answer for a memory-only server is
 * written down, typed against the same record (a member added to `AppRowActs` does not compile here until it is
 * stated), and exercised by a test (`test/assetLinkActs6153.test.ts`).
 *
 * The owner's ruling (2026-12-12, "A"): in a server without Apps, nobody manages an `app` memory's link. So `admit`
 * answers nobody, whoever asks and whatever the instruction; with no admission of an instructed worker, the door never
 * asks the two locks of an instructed actor, and they take nothing; the deciding rows lock nothing; and the record
 * writes nothing (the door asks it for a person's act on a row with an `app_id`, which records nothing in a full server
 * either). `core`'s own rules for every other memory class are not asked here and stay as they are.
 */
import type { AppRowActs } from '../modules/core/needs.js';

export const MEMORY_ONLY_APP_ROW_ACTS: AppRowActs = Object.freeze({
  admit: async () => null,
  lockDecidingRows: async () => {},
  lockInstructedActor: async () => {},
  lockInstructedActorRows: async () => {},
  recordAct: async () => {},
});

/** The slot's filler a memory-only composition would provide. */
export const memoryOnlyAppRowActs = (): AppRowActs => MEMORY_ONLY_APP_ROW_ACTS;
