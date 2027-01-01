/**
 * #5016 (Billing A7c): every creation site of a memory, Agent or App under `src` is classified, so a new one cannot land silently:
 * "refuses" (it asks `requireOwnerHeadroom`), "free, because ..." or "counts, not refused, because ...". The check is by file and
 * count, not by line, so an unrelated edit does not move it. Fixtures are excluded by PLACE (`src/test/`, a `*Fixtures*` file). Slice A7b
 * (#5015) adds the node tables below (every node insert and `writeNodeCore(` call).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { creationSitesIn, directNodeWritesIn, sizeCallsIn, productionSourceFiles, scanWriteSites, type WriteSite } from '../../test/ownerLimitWriteSites5015.js';

const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const ASKS_HELPER = /\brequireOwnerHeadroom(?:Many)?\s*\(|\bextraOwnerChecks\s*:/;

type Verdict = { n: number; kind: 'refuses' | 'free' | 'counts-not-refused'; because: string; asks?: string };
const SITES: Record<string, Verdict> = {
  'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts': { n: 1, kind: 'refuses', because: 'createMemory: every class it accepts is free-standing and counts', asks: 'memories' },
  'src/modules/core/controller/operations/cloneMemory.ts': { n: 1, kind: 'refuses', because: 'cloneMemory: counts when the copy\'s class does; a cloneAgent system memory is free', asks: 'memories' },
  'src/modules/core/controller/operations/extractParentNode.ts': { n: 1, kind: 'refuses', because: 'extractParentNodeToMemory: the new memory counts for the target organization', asks: 'memories' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.agent.ts': { n: 2, kind: 'refuses', because: 'createAgent: the Agent asks `agents`; its system memory (class system) is free', asks: 'agents' },
  'src/modules/platform/lib/agentClone/cloneAgent.ts': { n: 1, kind: 'refuses', because: 'cloneAgent: the Agent asks `agents`, passed into cloneMemoryGraphInTx\'s one multi-key call', asks: 'agents' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.app.ts': { n: 2, kind: 'refuses', because: 'createApp: the App and each dependency App ask `apps`', asks: 'apps' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.appMemory.ts': { n: 2, kind: 'free', because: 'a memory inside an App (app_id set) is not in the `memories` count' },
  'src/modules/platform/api/graphql/schema/installMemory.ts': { n: 1, kind: 'free', because: 'an install memory is not in the `memories` count' },
  'src/modules/platform/api/graphql/schema/chatHome.ts': { n: 1, kind: 'free', because: 'startChat\'s own personal or private memory in the App (#5027 Ask 3, app_id set) is not in the `memories` count' },
  'src/modules/platform/api/graphql/schema/chat-scope.ts': { n: 1, kind: 'free', because: 'the shared App-class memory (class app) is not in the `memories` count' },
  'src/modules/platform/api/graphql/schema/resolvers.worker.ts': { n: 1, kind: 'free', because: 'a worker memory is App-class and not in the `memories` count' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts': { n: 1, kind: 'free', because: 'startAgentSession memories carry app_id (class app inside an App) and are never refused; the member holding is provisioned through core/lib/appMemberHolding.ts' },
  'src/modules/core/lib/appMemberHolding.ts': { n: 1, kind: 'free', because: 'the canonical member holding (internal#5) carries app_id and is not in the `memories` count; startChat and startAgentSession provision it here' },
  'src/modules/platform/admin/appMemberSplitExecutor.ts': { n: 1, kind: 'free', because: 'the offline split\'s destination holding carries app_id and is not in the `memories` count; never a request path' },
};
/**
 * Writes that change what an owner holds WITHOUT an insert (a restore, a class change, an owner move, a re-parent). Each names the file
 * and a marker, and says whether it asks. No restore of a deleted memory, Agent or App exists (cor:dmo:050:21: no undelete).
 */
const MOVES: Array<{ file: string; marker: string; kind: 'refuses' | 'free' | 'counts-not-refused'; because: string }> = [
  { file: 'src/modules/core/api/graphql/schema/resolvers.mutation.memoryTransfer.ts', marker: 'requireOwnerHeadroomMany', kind: 'refuses', because: 'transferMemoryOwnership: the receiving owner takes the memory and its live nodes' },
  { file: 'src/modules/platform/api/graphql/schema/resolvers.mutation.agent.ts', marker: "class: 'system'", kind: 'free', because: 'promoting a memory to an Agent\'s system memory takes it out of the counted set' },
  { file: 'src/modules/platform/lib/mergeOwnerNamespacedUrns.ts', marker: 'ownerUserId: targetUserId', kind: 'counts-not-refused', because: 'an account merge re-owns everything; the survivor may end over a cap (decision r)' },
  { file: 'src/modules/platform/controller/operations/detachAppOwnerMemories.ts', marker: 'appId', kind: 'counts-not-refused', because: 'hard-deleting an App detaches its personal/private memories (app_id to null), which then count as free-standing; a deletion side effect, never refused' },
  { file: 'src/modules/platform/api/graphql/schema/appInstallState.ts', marker: 'uninstalledAt', kind: 'free', because: 'an uninstalled App keeps counting and reinstalling it adds nothing' },
];
const isFixture = (p: string) => /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p) || /Fixtures/.test(p);
/** #6160: the production files, resolved from the repository (never a bare `walk('src')` from the working directory). */
const sources = () => productionSourceFiles().filter((p) => !isFixture(p));
/**
 * #6160 p07f2: creation sites are PARSED (creationSitesIn), so `db.memory.create (` with a space is a site and a
 * comment that spells `.memory.create(` is not. A cheap textual prefilter keeps the parse to the files that could match.
 */
const MAYBE_CREATION = /\.\s*(?:memory|agent|app)\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\b/;
const creationSites = () => sources().flatMap((p) => { const t = readFileSync(p, 'utf8'); return MAYBE_CREATION.test(t) ? creationSitesIn(p, t) : []; });
const found = () => {
  const out: Record<string, number> = {};
  for (const s of creationSites()) out[s.file] = (out[s.file] ?? 0) + 1;
  return out;
};
/** The model a refusing site's `asks` key limits. */
const MODEL_OF: Record<string, string> = { memories: 'memory', agents: 'agent', apps: 'app' };

describe('#5016 every memory, Agent and App creation site under src is classified', () => {
  it('the table and the source agree, by file and count', () => {
    expect(found()).toEqual(Object.fromEntries(Object.entries(SITES).map(([p, v]) => [p, v.n])));
  });

  it('a refusing site names the key it asks and really calls the helper', () => {
    const sites = creationSites();
    for (const [p, v] of Object.entries(SITES)) {
      if (v.kind !== 'refuses') continue;
      const src = readFileSync(p, 'utf8');
      // #5145: a call site or the property form in CODE; a comment that only names the helper must not satisfy it.
      expect(withoutComments(src), p).toMatch(ASKS_HELPER);
      expect(src, p).toContain(`'${v.asks}'`);
      // #6160 p07f3: EACH creation of the limited model asks in its own enclosing function; a sibling's call in the
      // same file does not cover it.
      const mine = sites.filter((s) => s.file === p && s.model === MODEL_OF[v.asks!]);
      expect(mine.length, `${p}: no ${MODEL_OF[v.asks!]} creation found`).toBeGreaterThan(0);
      expect(mine.filter((s) => !s.asks).map((s) => `${p} ${s.fn}`), 'creation sites whose enclosing function never asks').toEqual([]);
    }
  });

  it('the scanner counts a creation with whitespace before the paren, ignores one in a comment, and attributes per function', () => {
    const text = [
      'async function ok(tx) { await requireOwnerHeadroom(tx, o, \'memories\'); return tx.memory.create ({ data }); }',
      '// tx.memory.create( in a comment is not a site',
      'async function sibling(tx) { return tx.memory.create({ data }); }',
      'const x = { y: async (db) => db.agent.create({ data, extraOwnerChecks: [] }) };',
    ].join('\n');
    expect(creationSitesIn('x.ts', text).map((s) => [s.model, s.fn, s.asks])).toEqual([
      ['memory', 'ok', true], ['memory', 'sibling', false], ['agent', 'x.y', true],
    ]);
  });

  it('every non-insert move is classified, exists in its file, and a refusing one asks', () => {
    for (const m of MOVES) {
      const src = readFileSync(m.file, 'utf8');
      expect(src, m.file).toContain(m.marker);
      if (m.kind === 'refuses') expect(src, m.file).toMatch(/requireOwnerHeadroom/);
      expect(m.because.length, m.file).toBeGreaterThan(15);
    }
  });

  it('every entry says why', () => {
    for (const [p, v] of Object.entries(SITES)) expect(v.because.length, p).toBeGreaterThan(15);
  });
});

/**
 * #5015 (Billing A7b, issue step 13): every write under `src` that adds a node is classified, so a new one cannot land
 * silently. A node insert (`.node.create|createMany|createManyAndReturn|upsert(`) and every `writeNodeCore(` call are found
 * by the scanner in `src/modules/auth/test/ownerLimitWriteSites5015.ts` (TypeScript-parsed, keyed by file and ENCLOSING FUNCTION, never
 * by line, so an unrelated edit does not fail this) and compared with the table below: a site found and not listed fails,
 * a site listed and not found fails. Fixtures are excluded by PLACE (`*.test.ts`, `src/test/**`, `src/lib/grants/*Fixtures*`).
 *
 * The writes that add a live node WITHOUT an insert (a restore, a move or merge into another owner, a revival) cannot be
 * found by a search; they are listed by hand in `NON_INSERT`, each asserted present in its file. Their completeness rests on
 * review, not on this test.
 */
type InsertVerdict =
  | { n: number; kind: 'refuses'; because: string }
  | { n: number; kind: 'per-caller'; because: string }
  | { n: number; kind: 'counts-not-refused'; because: string };

/** A door asks for `nodes` through the one-key helper or in its one multi-key call. */
const ASKS_NODES = /requireNodeHeadroom\(|requireOwnerHeadroomMany\(/;

/** Node inserts, by `file#function`. A `refuses` site's file must ask (`ASKS_NODES`). */
const INSERTS: Record<string, InsertVerdict> = {
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#writeNodeCoreRaw`]: { n: 1, kind: 'per-caller', because: 'the node writer core: each caller states `ownerLimit` (WRITE_NODE_CORE below); the create and revive branches check under the loc lock' },
  'src/modules/core/mcp/nodeWriteTools.ts#registerNodeWriteTools.tool(amalit_create_node)': { n: 1, kind: 'refuses', because: 'MCP inline create (plain or revive), checked after the loc lock and the authoritative collision read' },
  'src/modules/core/mcp/parentNodeTools.ts#registerParentNodeTools.tool(amalit_create_parent_node)': { n: 1, kind: 'refuses', because: 'MCP inline parent create, checked only when no row exists (the upsert leaves a tombstone deleted)' },
  'src/modules/core/controller/operations/cloneMemory.ts#cloneMemoryGraphInTx': { n: 1, kind: 'refuses', because: 'the whole clone batch against the new memory\'s owner, before the createMany (also reached by cloneAgent)' },
  'src/modules/core/controller/operations/extractParentNode.ts#extractParentNodeGraph': { n: 1, kind: 'refuses', because: 'the copied rows against the new memory\'s owner; asked with amount 0 when it is a move within one owner (net zero), which the call skips' },
  'src/tools/gh/integrations/github/syncGraphFromGithub.ts#syncGraphFromGithubAsSystem': { n: 1, kind: 'refuses', because: 'the sync\'s net new live nodes, judged once at the end of its one transaction (alreadyWritten)' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts#writeRevisionRow`]: { n: 2, kind: 'per-caller', because: 'the Agent snapshot: createRevision refuses (mode refuse), restoreRevision\'s auto-save counts (mode count-only)' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts#sessionMutations.restoreRevision`]: { n: 1, kind: 'counts-not-refused', because: 'restoring an Agent snapshot; restoring is never refused (cor:acl:150:04), and the transaction takes no advisory key after a row lock (#3587)' },
  'src/modules/core/controller/operations/createNode.ts#createNodeAsSystem.write': { n: 1, kind: 'counts-not-refused', because: 'a new memory\'s root node (cor:acl:150:04\'s never-refused list)' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts#chatMutations.startChat`]: { n: 3, kind: 'counts-not-refused', because: 'chat roots and the first message; chat is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts#chatMutations.sendChatMessage`]: { n: 1, kind: 'counts-not-refused', because: 'a chat message; chat is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts#chatMutations.processChatResponse`]: { n: 1, kind: 'counts-not-refused', because: 'the assistant\'s reply in a chat; chat is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts#chatMutations.saveChatSummary`]: { n: 1, kind: 'counts-not-refused', because: 'a chat summary; chat is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.teamChat.ts#postToChannelRoot`]: { n: 1, kind: 'counts-not-refused', because: 'a team chat or channel post; never refused' },
  'src/modules/platform/lib/channels.ts#ensureChannelWithRoot': { n: 3, kind: 'counts-not-refused', because: 'a channel\'s root nodes; creating a channel is never refused' },
  [`src/modules/core/api/graphql/schema/resolvers.comments.ts#insertComment`]: { n: 1, kind: 'counts-not-refused', because: 'a comment; never refused' },
  [`src/modules/team/api/graphql/schema/resolvers.teamWork.ts#bootstrapWorklog`]: { n: 1, kind: 'counts-not-refused', because: 'the worklog root; a work record is never refused' },
  [`src/modules/team/api/graphql/schema/resolvers.teamWork.ts#teamWorkMutations.recordTeamWork`]: { n: 1, kind: 'counts-not-refused', because: 'a worklog record; never refused' },
  'src/modules/team/lib/contextReset/contextReset.ts#registerContextResetRecovery': { n: 1, kind: 'counts-not-refused', because: 'a context-reset checkpoint (a session handoff); never refused' },
  'src/modules/platform/lib/agentSkeleton.ts#seedAgentSkeleton': { n: 1, kind: 'counts-not-refused', because: 'an Agent\'s skeleton parents, part of creating the Agent (its own `agents` key is A7c)' },
  'src/modules/chatbot/lib/chatbotAncestors.ts#createChatbotContainers': { n: 1, kind: 'counts-not-refused', because: '#5390: the empty container parents of a conversation, stage or prompt node. A door that refuses (writeNodeCore, amalit_create_node, amalit_create_parent_node) counts them in its own `amount` first; the Git sync in its net; the retrofit is a platform write, never refused' },
};

/**
 * `writeNodeCore(` callers, by `file#function`: the `ownerLimit` literals each states, sorted (`?` = not a literal), and
 * (#5019) the `sizeCeiling` ones: omitted = all `check` (caller content); `skip` = platform-composed, a copy, or a door with
 * its own limit (cor:dmo:060:19).
 */
const WRITE_NODE_CORE: Record<string, { limits: string[]; size?: string[]; because: string }> = {
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#nodeMutations.createNode`]: { limits: ['refuse'], because: 'createNode' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#nodeMutations`]: { limits: ['refuse'], because: 'the governed-kind create doors, generated from GOVERNED_KINDS' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#createNodeInInstallMemory`]: { limits: ['refuse'], because: 'createNode into an App\'s install memory' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#nodeMutations.cloneNode`]: { limits: ['refuse'], size: ['skip'], because: 'cloneNode' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.importNode.ts#importNode.store`]: { limits: ['refuse'], because: 'importNode (update or upsert)' },
  'src/modules/core/controller/operations/createAssetReferenceNode.ts#createAssetReferenceNode': { limits: ['refuse'], because: 'an asset\'s reference node' },
  'src/modules/platform/lib/runner/tools/nodeTools.ts#amalitCreateNode.execute': { limits: ['refuse'], because: 'run tool create; the refusal is returned to the model (createRefusalToolError)' },
  'src/modules/platform/lib/runner/tools/storeTools.ts#amalitStoreFile.execute': { limits: ['refuse'], because: 'amalit_store_file\'s reference node; returned to the model, asset row and object removed' },
  [`src/modules/specs/api/graphql/schema/resolvers.specCorpus.ts#specCorpusMutations.reserveSpecCitation`]: { limits: ['refuse'], size: ['skip'], because: 'a reserved spec citation' },
  [`src/modules/specs/api/graphql/schema/resolvers.specCorpus.ts#specCorpusMutations.allocateSpecNode`]: { limits: ['refuse'], size: ['skip'], because: 'an allocated spec node' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.createQuestionLog`]: { limits: ['count-only'], size: ['skip'], because: 'a question log; asking a question is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#createFirstLogOfApp`]: { limits: ['count-only'], size: ['skip'], because: 'the log a first ask by App makes (#9675); asking a question is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.askQuestion`]: { limits: ['count-only'], size: ['skip'], because: 'a question asked; never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#writePrivateAsk`]: { limits: ['count-only', 'count-only'], size: ['skip', 'skip'], because: '#9642: a private question and, when missing, its log in the member\'s personal memory, the write both private-ask paths share (#9739); asking is never refused' },
  [`src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts#writeSessionHandoff`]: { limits: ['count-only', 'count-only'], size: ['skip', 'skip'], because: 'the session handoff parent and record; never refused' },
  [`src/modules/platform/api/graphql/schema/compileBootPrompt.ts#decide`]: { limits: ['count-only'], size: ['skip'], because: 'a compiled boot prompt; never refused' },
  [`src/modules/team/api/graphql/schema/resolvers.teamRole.ts#writeTeamRole`]: { limits: ['?'], size: ['?'], because: 'a team role node; its options object is built beside the call and states count-only (asserted below)' },
  'src/modules/platform/jobs/appRunDeps.ts#makeProdRunDeps.writeOutput': { limits: ['count-only'], size: ['skip'], because: 'a run\'s output node; never refused' },
  // Update mode: the value is never read (an update adds no node); count-only by convention.
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#updateNodeCore`]: { limits: ['count-only'], because: 'update only' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#updateNodePropertiesWith`]: { limits: ['count-only'], because: 'update only' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#mergePropertiesAndWrite`]: { limits: ['count-only'], because: 'update only' },
  [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#nodeMutations.updateNodeData`]: { limits: ['count-only'], because: 'update only' },
  'src/modules/platform/lib/runner/tools/nodeTools.ts#amalitUpdateNode.execute': { limits: ['count-only'], because: 'update only' },
  [`src/modules/specs/api/graphql/schema/resolvers.specCorpus.ts#rewriteWithRetry`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/specs/api/graphql/schema/resolvers.mutation.retireSpec.ts#retireSpecWrite`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.amendQuestion`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.withdrawQuestion`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.purgeUnansweredQuestion`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.setQuestionLogDeciders`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#questionMutations.renameQuestionLog`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
  [`src/modules/platform/api/graphql/schema/resolvers.questions.ts#answerAct`]: { limits: ['count-only'], size: ['skip'], because: 'update only' },
};

/**
 * Writes that add a live node without an insert, listed by hand (a search cannot find them): each names its file and a
 * marker that must be present. `refuses` also requires the file to ask (`ASKS_NODES`), or the file `asksIn` names when
 * the door hands its caller to a writer that asks (#7499 PR 3: `amalit_move_node`'s file no longer holds another tool's ask).
 */
const NON_INSERT: Array<{ door: string; file: string; marker: string; asksIn?: string; kind: 'refuses' | 'counts-not-refused' | 'disabled'; because: string }> = [
  { door: 'restoreNode (MCP amalit_restore_node delegates)', file: `src/modules/core/api/graphql/schema/resolvers.recovery.ts`, marker: 'requireNodeHeadroom(tx, { memoryId: memory.id', kind: 'refuses', because: 'un-deleting a node; the threads restored with it are counted, not refused' },
  { door: 'moveNodeSubtree (GraphQL moveNode, MCP amalit_move_node)', file: 'src/modules/core/lib/nodeSubtreeMove.ts', marker: 'sameMemoryOwner', kind: 'refuses', because: 'a move into another owner: the subtree plus the carried comment threads' },
  { door: 'MCP amalit_move_node', file: 'src/modules/core/mcp/nodeDeleteMoveTools.ts', marker: 'ownerLimitCaller: ownerLimitCaller(auth)', asksIn: 'src/modules/core/lib/nodeSubtreeMove.ts', kind: 'refuses', because: 'every memory-changing branch goes through moveNodeSubtree with the caller; the same-slot branch never changes memory. Since #7499 the ask is checked in asksIn, a looser tie than the same file: the marker is what ties this door to it' },
  { door: 'mergeMemories', file: 'src/modules/core/controller/operations/mergeMemories.ts', marker: 'sameMemoryOwner', kind: 'refuses', because: 'a merge into another owner: a whole-relocation preflight plus the authoritative per-batch check' },
  { door: 'replaceSubtree', file: `src/modules/core/api/graphql/schema/resolvers.mutation.node.ts`, marker: 'replaceSubtree is unavailable', kind: 'disabled', because: 'disabled and throws today; a re-enable must classify it' },
  { door: 'account merge', file: 'src/modules/platform/lib/mergeOwnerNamespacedUrns.ts', marker: 'ownerUserId: targetUserId', kind: 'counts-not-refused', because: 'an account merge re-owns everything; the survivor may end over a cap (gate ruling 13-r)' },
  { door: 'channel root revival', file: 'src/modules/platform/lib/channels.ts', marker: 'deletedAt: null', kind: 'counts-not-refused', because: 'a channel\'s root brought back; creating a channel is never refused' },
  { door: 'worklog root revival', file: `src/modules/team/api/graphql/schema/resolvers.teamWork.ts`, marker: 'deletedAt: null', kind: 'counts-not-refused', because: 'the worklog root brought back; a work record is never refused' },
  { door: 'transferMemoryOwnership', file: `src/modules/core/api/graphql/schema/resolvers.mutation.memoryTransfer.ts`, marker: "key: 'nodes'", kind: 'refuses', because: 'the memory\'s live nodes, in the one multi-key call with `memories` and `assetBytes` (#5016)' },
];

const keyOf = (s: WriteSite) => `${s.file}#${s.fn}`;

describe('#5015 every node write door under src is classified', () => {
  const sites = scanWriteSites();

  it('CONTROL: the scan finds the sites known to exist', () => {
    const keys = new Set(sites.map(keyOf));
    for (const k of [`src/modules/core/api/graphql/schema/resolvers.mutation.node.ts#writeNodeCoreRaw`, 'src/modules/core/controller/operations/cloneMemory.ts#cloneMemoryGraphInTx',
      'src/modules/platform/lib/runner/tools/nodeTools.ts#amalitCreateNode.execute']) expect(keys).toContain(k);
  });

  it('every node insert is listed, by file, function and count (and nothing listed is gone)', () => {
    const found: Record<string, number> = {};
    for (const s of sites) if (s.kind === 'insert') found[keyOf(s)] = (found[keyOf(s)] ?? 0) + 1;
    expect(found).toEqual(Object.fromEntries(Object.entries(INSERTS).map(([k, v]) => [k, v.n])));
  });

  it('every writeNodeCore call is listed with the ownerLimit it states', () => {
    const found: Record<string, string[]> = {};
    for (const s of sites) if (s.kind === 'writeNodeCore') (found[keyOf(s)] ??= []).push(s.ownerLimit!);
    for (const v of Object.values(found)) v.sort();
    expect(found).toEqual(Object.fromEntries(Object.entries(WRITE_NODE_CORE).map(([k, v]) => [k, [...v.limits].sort()])));
  });

  it('#5019: every writeNodeCore call is listed with the sizeCeiling it states', () => {
    const found: Record<string, string[]> = {};
    for (const s of sites) if (s.kind === 'writeNodeCore') (found[keyOf(s)] ??= []).push(s.sizeCeiling!);
    for (const v of Object.values(found)) v.sort();
    expect(found).toEqual(Object.fromEntries(Object.entries(WRITE_NODE_CORE).map(([k, v]) => [k, v.size ?? v.limits.map(() => 'check')])));
    const role = readFileSync(`src/modules/team/api/graphql/schema/resolvers.teamRole.ts`, 'utf8');
    expect(role.match(/sizeCeiling: 'check'/g)).toHaveLength(2);
    expect(role).not.toMatch(/sizeCeiling: 'skip'/);
  });

  it('a refusing insert\'s file really calls the helper', () => {
    for (const [k, v] of Object.entries(INSERTS)) {
      if (v.kind !== 'refuses' && v.kind !== 'per-caller') continue;
      expect(readFileSync(k.split('#')[0], 'utf8'), k).toMatch(ASKS_NODES);
    }
  });

  it('the team role writer\'s non-literal options state count-only', () => {
    const src = readFileSync(`src/modules/team/api/graphql/schema/resolvers.teamRole.ts`, 'utf8');
    expect(src).toMatch(/ownerLimit: 'count-only'/);
    expect(src).not.toMatch(/ownerLimit: 'refuse'/);
  });

  it('every hand-listed non-insert door is present in its file, and a refusing one calls the helper', () => {
    for (const d of NON_INSERT) {
      const src = readFileSync(d.file, 'utf8');
      expect(src, d.door).toContain(d.marker);
      if (d.kind === 'refuses') expect(d.asksIn ? readFileSync(d.asksIn, 'utf8') : src, d.door).toMatch(ASKS_NODES);
    }
  });

  it('every entry says why', () => {
    for (const [k, v] of [...Object.entries(INSERTS), ...Object.entries(WRITE_NODE_CORE)]) expect(v.because.length, k).toBeGreaterThan(5);
    for (const d of NON_INSERT) expect(d.because.length, d.door).toBeGreaterThan(15);
  });
});

describe('#5015/#5016 a door that needs several owner-limit keys takes them in one call', () => {
  it.each([
    ['src/modules/core/controller/operations/cloneMemory.ts', 1],
    ['src/modules/core/controller/operations/extractParentNode.ts', 1],
    ['src/modules/platform/lib/agentClone/cloneAgent.ts', 0],
  ])('%s: no second owner-limit lock', (file, many) => {
    const src = readFileSync(file, 'utf8');
    expect(src.split('requireOwnerHeadroomMany(').length - 1).toBe(many);
    expect(src).not.toMatch(/requireOwnerHeadroom\(|requireNodeHeadroom\(/);
  });
});

/**
 * #5019 (Billing A11, cor:dmo:060:19): every file under `src` that writes a node's row outside `writeNodeCore` is classified at
 * the size ceiling, by file and count of direct writes (`.node.update|updateMany|upsert|create|createMany(`), so a new content
 * door cannot land unclassified. `checks` = the writes whose own function checks the size, 0 says why; `calls` = the
 * size-helper calls in the file (0 when omitted).
 */
const CONTENT_WRITES: Record<string, { n: number; checks: number; calls?: number; because: string }> = {
  'src/modules/platform/api/graphql/schema/resolvers.channel.ts': { n: 1, checks: 0, because: 'a channel operation: no caller body through this write' },
  'src/modules/core/api/graphql/schema/resolvers.comments.ts': { n: 3, checks: 0, because: 'comments have their own cap, COMMENT_BODY_MAX (gate, section 11 ruling 5)' },
  'src/modules/platform/admin/appMemberSplitExecutor.ts': { n: 3, checks: 0, because: 'the offline member split re-homes and re-stamps existing nodes and their history inside one proof-bound transaction: no new content, and the proof binds every row (internal#5)' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts': { n: 8, checks: 0, because: 'chat roots, messages, replies and summaries: conversation the platform writes (plan decision k)' },
  'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts': { n: 3, checks: 0, because: 'memory-level operations (soft delete, re-encryption of stored rows): no new content' },
  'src/modules/core/api/graphql/schema/resolvers.mutation.node.ts': { n: 11, checks: 7, calls: 5, because: 'the core writer (create, revive, update: its five writes), searchReplaceInNodes and mergeNodes check; restoreNodeRevision does NOT check (cor:dmo:060:19, Holger answer A: a restore is byte-identical to the revision it restores and adds nothing new, so history stays recoverable over a lowered ceiling; every other write to the node is still checked); the rest are placeholder fill, revSeq, deletes' },
  'src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts': { n: 6, checks: 0, because: 'Agent snapshot and its restore (platform copy of nodes, section 11 ruling 7), revision publish and delete' },
  'src/modules/platform/api/graphql/schema/resolvers.questions.ts': { n: 2, checks: 0, because: 'question text has its own limits (LONG_TEXT_MAX); the second is the private log\'s code counter (#9642), no caller body' },
  'src/modules/core/api/graphql/schema/resolvers.recovery.ts': { n: 1, checks: 0, because: 'restoreNode un-deletes a stored node: no new content' },
  'src/modules/specs/api/graphql/schema/resolvers.searchReplaceSpec.ts': { n: 1, checks: 1, calls: 1, because: 'searchReplaceInSpecNodes: every changed node, before any write' },
  'src/modules/specs/api/graphql/schema/resolvers.specCorpus.ts': { n: 3, checks: 0, because: 'placeholder marking and renumber bookkeeping: no caller content' },
  'src/modules/platform/api/graphql/schema/resolvers.teamChat.ts': { n: 1, checks: 0, because: 'team chat and channel posts have their own cap, TEAM_CHAT_BODY_MAX_CHARS' },
  'src/modules/team/api/graphql/schema/resolvers.teamWork.ts': { n: 3, checks: 0, because: 'worklog root and records: platform bookkeeping' },
  'src/modules/core/controller/operations/cloneMemory.ts': { n: 1, checks: 0, because: 'a copy adds no new content' },
  'src/modules/core/controller/operations/createNode.ts': { n: 1, checks: 0, because: 'a new memory\'s root node, composed by the platform' },
  'src/modules/core/controller/operations/extractParentNode.ts': { n: 2, checks: 0, because: 'a copy (and the soft delete of the sources): no new content' },
  'src/modules/core/controller/operations/mergeMemories.ts': { n: 2, checks: 0, because: 'a memory merge folds and relocates existing nodes (plan: not checked)' },
  'src/tools/gh/integrations/github/syncGraphFromGithub.ts': { n: 3, checks: 2, calls: 1, because: 'each file is judged before its row is touched; over the ceiling it is skipped and reported (the two writes in syncGraphFromGithubAsSystem check in place; updateNodeFromGitSync is reached only after its caller judged the file)' },
  'src/modules/core/jobs/embedNodes.ts': { n: 3, checks: 0, because: 'embedding bookkeeping columns only' },
  'src/modules/platform/lib/agentSkeleton.ts': { n: 1, checks: 0, because: 'an Agent\'s skeleton parents, composed by the platform' },
  'src/modules/chatbot/lib/chatbotAncestors.ts': { n: 1, checks: 0, because: '#5390: empty container parents (a name and a fixed description), composed by the platform' },
  'src/modules/platform/lib/channels.ts': { n: 10, checks: 0, because: 'channel roots and their revival or deletion, composed by the platform' },
  'src/modules/core/api/graphql/schema/memoryDelete.ts': { n: 1, checks: 0, because: '#8892: a deleted memory\'s channel roots tombstoned with it: no content, nothing counted' },
  'src/modules/platform/lib/chatRoot.ts': { n: 3, checks: 0, because: 'a chat\'s engine state, written by the platform' },
  'src/modules/core/lib/comments/lifecycle.ts': { n: 2, checks: 0, because: 'comment thread deletion and restore: no content' },
  'src/modules/core/lib/comments/merge.ts': { n: 1, checks: 0, because: 'comment threads carried by a merge: no new content' },
  'src/modules/team/lib/contextReset/contextReset.ts': { n: 1, checks: 0, because: 'checkpoints have their own cap, CHECKPOINT_CONTENT_MAX_BYTES' },
  'src/modules/core/lib/nodeApproval.ts': { n: 2, checks: 0, because: 'approval and mint columns only' },
  'src/modules/core/lib/nodeRevisionSnapshot.ts': { n: 3, checks: 0, because: 'revision counters and fingerprints only' },
  'src/modules/core/lib/nodeSubtreeMove.ts': { n: 3, checks: 0, because: 'a move changes the address, not the content' },
  'src/modules/core/lib/tombstoneArchive.ts': { n: 1, checks: 0, because: 're-addresses a tombstone: no content' },
  'src/modules/core/mcp/nodeDeleteMoveTools.ts': { n: 4, checks: 0, because: 'amalit_delete_node and amalit_move_node: deletes and a same-address rename (#7499 PR 4: moved from the composition, whose server.ts now writes no node)' },
  'src/modules/core/mcp/nodeWriteTools.ts': { n: 3, checks: 3, calls: 2, because: 'amalit_create_node and amalit_update_node check (moved from the composition, #7499 PR 3)' },
  'src/modules/core/mcp/parentNodeTools.ts': { n: 1, checks: 1, calls: 2, because: 'both amalit_create_parent_node branches check (moved from the composition, #7499 PR 3)' },
  'src/modules/core/services/embedding/obligation.ts': { n: 1, checks: 0, because: 'embedding bookkeeping columns only' },
  'src/modules/core/services/embedding/vectors.ts': { n: 1, checks: 0, because: 'embedding bookkeeping columns only' },
};
/** A cheap prefilter; the count is parsed (directNodeWritesIn). */
const MAYBE_DIRECT_WRITE = /\.\s*node\s*\.\s*(?:update|updateMany|updateManyAndReturn|upsert|create|createMany|createManyAndReturn)\b/;

describe('#5019 every direct node write under src is classified at the size ceiling', () => {
  it('the table and the source agree, by file, write count and check count', () => {
    // #6160 p07f3: `checks` counts the WRITES whose enclosing function checks the size (directNodeWritesIn), not the
    // size calls anywhere in the file, so a file with several writes cannot lose one write's check behind a sibling's.
    // `calls` counts the size calls themselves: a function with two branches keeps `checks` when one loses its call.
    const found: Record<string, { n: number; checks: number; calls: number }> = {};
    for (const p of sources()) {
      const src = readFileSync(p, 'utf8');
      if (!MAYBE_DIRECT_WRITE.test(src)) continue;
      const writes = directNodeWritesIn(p, src);
      if (writes.length) found[p] = { n: writes.length, checks: writes.filter((w) => w.checked).length, calls: sizeCallsIn(p, src) };
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(CONTENT_WRITES).map(([p, v]) => [p, { n: v.n, checks: v.checks, calls: v.calls ?? 0 }])));
    for (const [p, v] of Object.entries(CONTENT_WRITES)) expect(v.because.length, p).toBeGreaterThan(15);
  });

  it('a check covers only its own function, and removing one of two branch checks changes the call count', () => {
    const branches = (second: string) => `async function w(tx, a) { if (a) { assertNodeContentSize(x); await tx.node.update(u); } else { ${second} await tx.node.create(c); } }`;
    const both = branches('assertNodeContentSize(y);');
    const one = branches('');
    // The per-write answer cannot tell the branches apart; the count of calls can, which is why the table keeps both.
    expect([both, one].map((t) => directNodeWritesIn('x.ts', t).map((w) => w.checked))).toEqual([[true, true], [true, true]]);
    expect([both, one].map((t) => sizeCallsIn('x.ts', t))).toEqual([2, 1]);

    const nested = 'async function w(tx) { const unused = () => { assertNodeContentSize(x); }; function alsoUnused() { assertNodeContentSize(x); } await tx.node.update(u); }';
    expect(directNodeWritesIn('x.ts', nested).map((w) => w.checked)).toEqual([false]);
    const calledLocal = nested.replace('await tx.node', 'if (unused()) return; await tx.node');
    expect(directNodeWritesIn('x.ts', calledLocal).map((w) => w.checked)).toEqual([true]);
    const callback = 'async function w(db) { await db.$transaction(async (tx) => { rows.forEach((r) => assertNodeContentSize(r)); await tx.node.update(u); }); }';
    expect(directNodeWritesIn('x.ts', callback).map((w) => w.checked)).toEqual([true]);
    expect(sizeCallsIn('x.ts', '// assertNodeContentSize(x)\nconst s = "assertNodeContentSize(x)";')).toBe(0);
  });
});
