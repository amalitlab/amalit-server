/**
 * #6153: the access rules a server composed WITHOUT `platform` would provide to `core`'s memory gate (`core/needs.ts`,
 * "Who may read or write a memory"). It is not wired into the full server: `hooks.ts` fills the slot with `platform`'s
 * record and never imports this file. It exists so that the answer for a memory-only server is written down, typed
 * against the same record (a rule added to `MemoryAccessRules` does not compile here until it is stated), and
 * exercised by a test (`test/coreAccessRules6153.test.ts`, and `test/accessGateMemoryOnly6153.test.ts`, which records
 * the decision table with these answers for the rules that are asked through the slot so far).
 *
 * Each answer follows from the rule's effect (the design of #6153, §2.6): a rule that WIDENS answers nothing (no
 * memory is managed, no row is a definition; no memory is reached through an `app_id`, no `app_id` is taken part in,
 * no working memory is held or managed, nobody is a member of a person-owned App, nobody holds a member row of an
 * `app_id`), so no caller gains a memory through it; a rule that NARROWS refuses (no App holds a strict owner's row),
 * so the arm it guards is closed; a rule that REPLACES answers that nobody may do what it is asked for (no caller
 * reads, writes or deletes an installed row, and no set names one). The one fence takes no lock. Nobody gains anything
 * a full server would refuse.
 *
 * What the four App answers (#6153 S4: `appIdReach`, `workingMemoryReach`, `personOwnedAppIdMembers`,
 * `appIdMemberRecord`) close, as the partial decision table shows it: what a caller reached through the App fold (the
 * App's team space, its installed Agents' system memories, read through MCP and GraphQL, and their place in the MCP
 * and GraphQL lists), a participant's write of an App's team space, every working memory's read and write, a member's
 * read and write of a person-owned App's team space, and the record an App's own member opened by its member row
 * (`gRec` on `k:o1:in-app1`). Since S5 `appIdReach` also answers the App key's listing of its installed Agents'
 * memories (`keyListing`), with no App to list from: every caller with an App in its context (an App key, a run, a
 * person with an App selected) is listed nothing by `Query.memories` (`gML`).
 *
 * What the answers for the callers with no user (#6153 S5: `boundSessionReach`, `readGrantReach`, `runWriteGrant`,
 * `ownAppIdMemory`, `personalKeyReach`) close, as the partial decision table shows it: an App key bound to a session
 * reads, lists and writes nothing through its session (`key:app1+session` on its session memory and on its Agent's
 * system memory, every column; the rule replaces, so nothing after it answers); an App's read grants give nothing,
 * whole or by branch (`k:o2:granted`, and `k:o2:branch`'s `mB` and `gB`, for `key:app1` and `run:app1:userless`), nor
 * in the organization form a run reads through (`run:app1:userless` on `k:o1:org`, `k:o1:item-r`, `k:o1:item-rw`); a
 * userless run's write grant writes nothing (`mWd`, `mWo`, `gWd` on `app:team:app1` and `pv:in-app1`); an App key reads
 * none of its own App's memories (`key:app1` and `key:solo-app` on their team spaces); and the key of a person's App
 * reads none of its owner's personal memories (`key:po-app` on `p:po:free` and `p:po:in-po-app`). With these, a caller
 * with no user reads, lists and writes nothing through any App rule.
 *
 * What they do NOT close, because it is not an App's: a caller with no user still reads named PUBLIC knowledge
 * (`k:o1:public`, `k:o2:public`, #3306 and 0114 B), which is `core`'s own rule (`publicKnowledgeAmong`), not asked
 * through the register; and the App fold's own folding of an App's read grants and own memories (`appIdFold.ts` calls
 * the two judges directly) answers through `appIdReach`, which already answers nothing here.
 *
 * What the rule for a `system` row's record (#6153 S6: `systemRecordAudience`, which replaces) closes, as the partial
 * decision table shows it: nobody opens the record of a `system` row, an installed row's included, the platform
 * administrator too (the owner's ruling, option A: "the answer to the question"), at either place the record gate asks it
 * (a person's own session on an install memory, and a person with no session), point or list: `gRec` and `gRecL` on every
 * `sys:` row and on `install:app1`, for every caller (43 cells of each). Nothing after the rule's no runs in the gate (no
 * organization fast path, no platform-administrator shortcut). The access audit asks the same record gate whether the
 * caller may see the memory at all, so its answer for those rows is now NOT_FOUND (`eA`, the same 43 cells). The
 * task-visibility warning finds no App grant that reaches a memory (`readGrantReach.reachesAnyone`, advisory, outside the
 * table).
 *
 * What is still NOT closed, because it is not asked through the register (it is `core`'s own rule or `platform`'s own
 * computation), as the partial table shows it:
 * - the CONTENT of a `system` row: the platform administrator's arm reads and writes every Agent's system memory, and the
 *   owner of a person-owned one reads and writes it (`mR`, `mRx`, `mW`, `mF`, `gN`, `gL`, `gW`, `gWp`, `mWd`, `mWo`, `gWd` for
 *   `padmin` on the `sys:` rows and `solo` on `sys:agentSolo`; `mL` for the same and `install:app1`);
 * - the manage gate of a `system` row for its organization's owner and administrators (`gM`), and the listing of an
 *   organization's `system` rows to its members (`gML`), both `core`'s own;
 * - what the access audit computes for a memory whose record the caller does open (`eA`): `platform`'s own file, not the
 *   gate, so a server composed without `platform` does not carry it.
 * So this record is the memory-only answer for every rule the gate asks through the register; the rows above are the
 * gate's own rules, unchanged.
 */
import type { InstalledRowAudience, MemoryAccessRules, SystemRecordMemo } from '../modules/core/needs.js';

const NO_AUDIENCE: InstalledRowAudience = Object.freeze({ read: false, write: false, delete: false });
const NO_MEMO = Object.freeze({}) as unknown as SystemRecordMemo;

export const MEMORY_ONLY_ACCESS_RULES: MemoryAccessRules = {
  definitionManagers: {
    kind: 'system-row',
    operation: ['write', 'read', 'record'],
    effect: 'widens',
    manages: async () => false,
    managed: async () => [],
    // #6715: with no Agents to ask, every `system` row is taken for an Agent's instructions, the narrower answer.
    liveAgentDefinitionMemoryIds: async ({ memoryIds }) => [...memoryIds],
  },
  strictOwnerHold: {
    kind: 'strict-owner-row',
    operation: ['read', 'write'],
    effect: 'narrows',
    legacyRowHeld: async () => false,
    ownerHolds: async () => false,
    batch: async () => ({ legacyRowHeld: () => false, ownerHolds: () => false }),
  },
  // A server without Apps holds no App member holding: the narrower answer, no licence.
  memberHolding: {
    kind: 'member-holding-row',
    operation: ['read', 'write'],
    // The licence stands in for the per-Agent hold: a yes admits the holding's owner, a no refuses (cor:acl:020).
    effect: 'replaces',
    licensed: async () => false,
  },
  // The owner's ruling for a server without Apps (2026-12-11, option A: every App rule answers nothing): for what this
  // rule is asked, an installed row is closed to everyone, platform administrators included. Nobody reads, writes or
  // deletes one, and no set names one. (Its record is `systemRecordAudience`'s to answer, below: nobody opens it.)
  installedRow: {
    kind: 'installed-row',
    operation: ['read', 'write', 'delete', 'list'],
    effect: 'replaces',
    audience: async () => NO_AUDIENCE,
    fencedAudience: async () => NO_AUDIENCE,
    readable: async () => [],
    listable: async () => [],
  },
  // The App rules (the owner's ruling, option A: "the answer to the question"): a server without Apps reaches no memory
  // through an App, holds no working memory, has no person-owned App to be a member of and no member row of one.
  appIdReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async () => new Map(),
    participatingAppIds: async () => [],
    keyListing: async () => null,
  },
  workingMemoryReach: {
    kind: 'app-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async () => [],
    managesRecord: async () => false,
  },
  personOwnedAppIdMembers: {
    kind: 'app-row',
    operation: ['read', 'write'],
    effect: 'widens',
    isMember: async () => false,
    members: async () => new Set(),
  },
  appIdMemberRecord: {
    kind: 'any-row',
    operation: ['record'],
    effect: 'widens',
    memberApp: async () => null,
  },
  // The callers with no user (S5; the owner's ruling, option A): an App-key session reaches nothing and writes nothing (the
  // rule replaces: the gate answers what this answers), and no App holds a read grant, a write grant, its own memories or
  // a personal key's reach.
  boundSessionReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'replaces',
    ids: async () => [],
    reach: async () => new Map(),
    writes: async () => false,
  },
  // #1880 (S4): a server with no `platform` has no worker session's credential, so the rule applies to no caller and
  // changes no answer (Braxton, #1880 issuecomment-7938161400).
  sessionCredentialReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'narrows',
    appliesTo: () => false,
    allows: async () => new Set(),
    appsReached: async () => new Set(),
    agentsReached: async () => new Set(),
    organizationReached: async () => null,
  },
  readGrantReach: {
    kind: 'any-row',
    operation: ['read', 'list', 'record'],
    effect: 'widens',
    reach: async () => new Set(),
    reachDetail: async () => ({ whole: new Set(), branches: new Map() }),
    reachesAnyone: async () => false,
  },
  runWriteGrant: {
    kind: 'any-row',
    operation: ['write'],
    effect: 'widens',
    admits: async () => false,
  },
  ownAppIdMemory: {
    kind: 'app-row',
    operation: ['read', 'list'],
    effect: 'widens',
    mayBe: () => false,
    reach: async () => new Set(),
  },
  personalKeyReach: {
    kind: 'strict-owner-row',
    operation: ['read', 'list', 'record'],
    effect: 'widens',
    reach: async () => [],
  },
  // The record of a `system` row (S6; the owner's ruling, option A, "the answer to the question"): nobody opens one, the
  // platform administrator included. The rule replaces, so the gate answers this no and nothing after it runs. The memo
  // holds nothing.
  systemRecordAudience: {
    kind: 'system-row',
    operation: ['record'],
    effect: 'replaces',
    opens: async () => false,
    batch: () => NO_MEMO,
  },
  // No module above holds an authority a write must wait for: no lock, no anchor.
  writeAuthorityLocks: {
    first: async () => {},
    allFirst: async () => {},
    definition: async () => {},
    anchors: async () => [],
  },
};

/** The slot's filler a memory-only composition would provide. */
export const memoryOnlyAccessRules = (): MemoryAccessRules => MEMORY_ONLY_ACCESS_RULES;
