/**
 * core's part of the schema text (hadron-server#6898, slice 34 of #6864; decision D7 of the backend-module-surface
 * discussion): the memory, node, edge, asset, comment, signing, scope and memory-config types, and the queries and
 * mutations core answers. Today it is one part of /graphql; core has no endpoint of its own yet.
 *
 * It names types of auth, the module below (User, Organization, Role), and no type of a module above. A field of one
 * of these types that a module above answers (Memory.app, Node.lintWarnings) is NOT here: the composition adds it with
 * `extend type`. The two fields core adds to auth's Organization are here for the same reason. The scalars (DateTime,
 * JSON) come from the schema base (shared/api/graphql/schema/typeDefs.ts) and the root types from the composition.
 *
 * No backticks inside the text except escaped ones (the file is one template literal).
 */
import { PAGE_ARGS_TEXT } from '../../../../../shared/api/graphql/schema/typeDefs.js';

export const coreTypeDefs = `#graphql
  enum SyncStatus {
    PENDING
    SYNCING
    OK
    ERROR
  }

  """
  035-visibility-enum-cleanup: meaningful only for knowledge
  (PUBLIC/ORGANIZATION) and group (GROUP); null otherwise. PERSONAL/PRIVATE
  were dropped — privacy is the personal/private memory CLASS now.
  """
  enum MemoryVisibility {
    PUBLIC
    ORGANIZATION
    """
    023-app-shape US4: team-shared visibility. Bound bidirectionally
    to MemoryClass.group by the chk_memory_group_visibility CHECK
    constraint — a memory has class=group iff visibility=GROUP.
    """
    GROUP
  }

  "Retrieval modes for findNodes (hrn:node:hadronmemory.com:specs:cor:api:090:01). keyword is stemmed FTS; vector/hybrid need the memory's vector index; regex is a POSIX pattern match. vector/hybrid offset pages are not snapshot-stable while the index fills; page with keyword over one memory when every match must appear exactly once (#2991)."
  enum FindNodesMode {
    keyword
    vector
    hybrid
    regex
  }

  """
  Result granularity for findNodes (cor:api:090). Spec 033.

  - node: one entry per matching node (default).
  - chunk: passage-level entries with offsets into the parent node's
    content (vector mode only; chunk hits collapse to node-level when
    granularity is node).
  """
  enum SearchGranularity {
    node
    chunk
  }

  """
  Node fields a lexical (keyword/regex) query matches and weights. Weight-mask,
  NOT a hard filter: naming a subset zeroes the excluded fields in scoring but
  does not strictly exclude them from matching (cor:api:090:03). Ignored by
  mode:vector (the index source is a per-memory config, not a query param).
  """
  enum NodeField {
    name
    alias
    loc
    tags
    description
    abstract
    content
    properties
    data
  }

  "Result ordering for findNodes. Default relevance; the rest suppress scoring (browse order)."
  enum NodeSort {
    relevance
    loc
    seq
    updatedAt
  }

  "Sort direction for a findNodes property-path sort (#719). Default asc."
  enum SortDirection {
    asc
    desc
  }

  """
  Order findNodes by the value at a properties/data JSON path (#719).

  Reuses the NodeWhere leaf addressing: path into field (properties|data), typed
  by as (text|number|datetime|boolean). number/datetime route through the same DB
  guards, so a missing or unparseable value sorts LAST regardless of direction;
  loc ascending breaks ties for stable pagination. Overrides the sort enum when
  present. On vector/hybrid modes offset/limit are taken by relevance and this orders only
  that page (#2772, hrn:node:hadronmemory.com:specs:cor:api:090:04), like the sort enum does.
  """
  input NodePropertySort {
    "Path of object keys into the column, e.g. ['stage']."
    path: [String!]!
    "JSONB column (default properties)."
    field: NodeWhereColumn
    "Value typing before comparison (default text)."
    as: NodeWhereCast
    "Direction (default asc)."
    direction: SortDirection
  }

  "JSONB column a NodeWhere leaf reads (#719). Defaults to properties."
  enum NodeWhereColumn {
    properties
    data
  }

  "How a NodeWhere leaf's extracted value is typed before comparison (#719). Default text."
  enum NodeWhereCast {
    text
    number
    datetime
    boolean
  }

  """
  A recursive structured predicate over a node's properties/data JSONB (#719).

  A node is EITHER a branch (exactly one of and/or/not) OR a leaf (a path plus
  exactly one operator). Leaf values are JSON scalars, bound as parameters; path
  segments are identifier-validated. datetime/number comparisons route through
  DB guard functions so unparseable data drops the row (never a 500). Bounded:
  depth ≤ 4, ≤ 32 leaves, path ≤ 8 segments — a malformed/oversized tree is
  BAD_USER_INPUT. Composes with every mode (keyword/regex/vector/hybrid) and the
  no-query browse: for lexical modes + browse the predicate is applied in-query;
  for vector/hybrid it post-filters the ranked candidate set (rank order preserved).
  """
  input NodeWhereInput {
    and: [NodeWhereInput!]
    or: [NodeWhereInput!]
    not: NodeWhereInput
    "JSONB column (default properties)."
    field: NodeWhereColumn
    "Path of object keys into the column, e.g. ['capturedAt']."
    path: [String!]
    "Value typing for the comparison (default text)."
    as: NodeWhereCast
    eq: JSON
    ne: JSON
    in: [JSON!]
    lt: JSON
    lte: JSON
    gt: JSON
    gte: JSON
    between: [JSON!]
    exists: Boolean
    "jsonb containment (@>) of the JSON value at the path."
    contains: JSON
  }

  "#1608 — which kinds of node a search or list returns (hrn:node:hadronmemory.com:specs:cor:dmo:110:08)."
  enum NodeContentScope {
    "Content only, never comments. The default."
    CONTENT
    "Comments only, never content: feedback, not verified fact about its target."
    COMMENTS
    "Content and comments; every comment hit is still a comment (see Node.asComment)."
    ALL
  }

  """
  Structured, unscored, AND-combined filter context for findNodes (cor:api:090:02).
  """
  input NodeFilter {
    "Memory scope — a mix of memory IDs and fully-qualified URNs; intersected with the caller's access."
    memoryRefs: [ID!]
    "Restrict by memory class. SYSTEM is excluded by default; passing this (or naming a system memory in memoryRefs) overrides that."
    memoryClasses: [MemoryClass!]
    "Without it (and without nodeTypes or allNodeTypes), a search includes only info nodes (#5452, hrn:node:hadronmemory.com:specs:cor:api:090:02): record, task, parent, system, chat-message and any other type are left out until named; naming one returns it. Asking for instructions (isRunnable true, or a role in an instruction family) is an explicit ask and keeps every type but chat-message (#5485). allNodeTypes asks for every type. An explicit 'comment' with no contentScope searches comments (as COMMENTS)."
    nodeType: String
    """
    #3113 — an explicit list of node types, a union: only nodes whose type is in the list
    (hrn:node:hadronmemory.com:specs:cor:api:090:02). It narrows, ANDs every other filter and, being
    explicit, replaces the info-only node-type default (#5452); it never lifts the memory-class
    default, access, deleted rows or inheritance. Values are exact and case-sensitive; an unknown
    value matches nothing. null is the same as omitted. Refused with BAD_USER_INPUT: an empty list,
    both nodeType and nodeTypes (an empty string counts as set), more than 20 entries (counted
    before duplicates are dropped), and a list containing "comment" (search comments with nodeType
    or contentScope). Exact total where the mode already has one; vector and hybrid keep total
    null and have no candidate cap (the filters run inside the vector query); the one bound is on the page itself: an offset + limit window past 20000 rows is cut there and reports stopped_early. Applies to findNodes and appNodes.
    """
    nodeTypes: [String!]
    """
    #5637 — every node type (hrn:node:hadronmemory.com:specs:cor:api:090:02). true lifts ONLY the node-type default,
    the one that includes info nodes only (#5452), so a search returns nodes of every type. It lifts nothing else:
    the memory-class default, access (a memory you cannot read answers the same empty result with or without it),
    deleted rows, the comment default (contentScope is its own filter, so comments stay out unless asked for) and every
    other filter behave as without it, in every search mode. false and null are the same as omitted. Refused with
    BAD_USER_INPUT, naming the fields and echoing no value: true together with nodeType (an empty string counts as set)
    or nodeTypes (an empty list counts as set). On appNodes, which applies no node-type default, it is accepted and
    changes nothing, and the refusal applies there too.
    """
    allNodeTypes: Boolean
    """
    #1608 — content, comments or both (hrn:node:hadronmemory.com:specs:cor:dmo:110:08).
    Default CONTENT. Applied by the server before ranking, pagination and
    limits in every mode (keyword, regex, vector, hybrid and filter-only), so a
    COMMENTS search finds every matching comment the caller may read.
    """
    contentScope: NodeContentScope
    "#725 — collection facet: only nodes whose objectType equals this (e.g. \\"competitor\\")."
    objectType: String
    tags: [String!]
    """
    #2999 — runnability is tri-state. true returns only runnable rows; false returns only rows explicitly marked not runnable. A row never marked (NULL) matches neither, and only an omitted filter returns it. (hrn:node:hadronmemory.com:specs:cor:api:060:04; true is also an explicit ask for instructions and lifts the system node-type default, #5485; chat-message nodes and the memory-class default stay)
    """
    isRunnable: Boolean
    """
    #3494 — true selects nodes with a live OPEN top-level comment; false selects nodes with none.
    Deleted roots and deleted-with-replies stubs never count (hrn:node:hadronmemory.com:specs:cor:dmo:110:05 / hrn:node:hadronmemory.com:specs:cor:dmo:110:10).
    Null or omitted leaves results unchanged. AND-combined before ranking, counts and paging in every
    findNodes mode; it grants no access. Inherited projections have a zero summary: true
    excludes them, false includes them. Concealed install-write responses are not search projections.
    Unscored expansion context adds only this thread check to its existing memory/deletion/content-scope
    checks; other filters keep their candidate-only behavior there. Counts exclude appended context.
    appNodes/appNodesPage refuse either boolean with BAD_USER_INPUT.
    Proposed addition built on the #3494 gate to hrn:node:hadronmemory.com:specs:cor:api:090:02; comment result scope stays hrn:node:hadronmemory.com:specs:cor:dmo:110:08.
    """
    hasOpenThreads: Boolean
    "#1322 — role-family filter. 'spec' matches 'spec' and 'spec.*' on a dot boundary, never 'special' / 'specification'. #5485: a role in an instruction family (task, process, prompt, chatbot) is an explicit ask for instructions and lifts the system node-type default; chat-message nodes and the memory-class default stay."
    role: String
    locPrefix: String
    """
    #2832 — direct children only (hrn:node:hadronmemory.com:specs:cor:api:090:02). Matches the nodes whose loc is
    exactly the given loc plus one more segment (no further colon); the empty string means the top-level nodes.
    Judged on loc strings alone: edges and parentRel play no part, and a loc whose parent has no node of its own is
    still listed. An absent or null value is no filter, so the empty string is a value. Applies in every mode
    (keyword, regex, vector, hybrid and filter-only), under the same access and default exclusions as the rest of
    the filter, and pages and counts like any findNodes read. With no query and no sort the order is the sibling
    order of hrn:node:hadronmemory.com:specs:cor:dmo:020:01 (positioned nodes first, then by loc). Not supported by appNodes.
    """
    childrenOf: String
    """
    #5556 — an explicit, bounded list of locs, a union of exact loc equality: only nodes whose loc is one of them,
    never a prefix or a child (hrn:node:hadronmemory.com:specs:cor:api:090:02). Built to read the node data behind one
    memoryLocSegments page (hrn:node:hadronmemory.com:specs:cor:api:090:05) and join on (memoryId, loc), instead of
    lining up a second, windowed read. It ANDs every other filter (locPrefix and childrenOf included), applies in
    every mode (keyword, regex, vector, hybrid and filter-only) and adds no count (total stays null). Access,
    inheritance and the defaults are the rest of findNodes' unchanged: soft-deleted, system, chat-message and comment
    nodes are left out, as the segment read leaves them out, so a hasNode segment comes back with its node and an
    overridden base node never does; adding nodeTypes steps outside that agreement. One loc can match one node per
    memory in scope, so with several memories the caller pages or reads one memory at a time. The result keeps the
    existing browse order. null is the same as omitted. Refused with BAD_USER_INPUT, naming the field and never
    echoing a value: an empty list, more than 200 entries (the segment page's cap, counted before duplicates are
    dropped), and an entry that is not a well-formed loc. Not supported by appNodes.
    """
    locs: [String!]
    createdBy: String
    updatedAfter: String
    updatedBefore: String
    "Include soft-deleted nodes (default false)."
    includeDeleted: Boolean
    "Structured predicate over the node's properties/data JSONB (#719). Not supported by appNodes (refused with BAD_USER_INPUT); use findNodes (#3427)."
    where: NodeWhereInput
    "#1591 — only nodes in this approval state (read from the stored revision; a node changed outside a revisioned writer is reconciled on its next read)."
    approvalState: NodeApprovalState
    """
    #8504 (hrn:node:hadronmemory.com:specs:cor:dmo:090:01) — appNodes and appNodesPage only. true leaves out the chat root of every live Channel that
    channels(filter: {appRef}) lists to this caller for the same App, through that query's predicate, so a root is in
    exactly one of the two lists and nothing is shown about a Channel the caller cannot list. It ANDs with the other
    filters inside the App's scope and applies before total and paging. A deleted Channel's root is not left out
    (includeDeleted). false, null and omitted read as without it. findNodes has no App and refuses true with
    BAD_USER_INPUT naming the field.
    """
    excludeChannelRoots: Boolean
  }

  "Per-hit vector-retrieval lineage (cor:api:090:04), present when a hit came from the vector index."
  type NodeVectorMeta {
    similarity: Float
    model: String
    chunkIndex: Int
    offsets: [Int!]
    abstractStale: Boolean
    source: String
  }

  "A scored node hit (cor:api:090:04). score is null for an unscored filtered list (no query)."
  type NodeHit {
    node: Node!
    score: Float
    vector: NodeVectorMeta
  }

  """
  Envelope for findNodes (cor:api:090) — the unified node list + search field
  (it replaced the removed nodes + nodeSearch queries). hits carry per-hit score + vector metadata;
  passages carry chunk-granularity results; reason/degraded surface no-index /
  reduced-fidelity outcomes.
  """
  type FindNodesResult {
    hits: [NodeHit!]!
    passages: [Passage!]!
    total: Int
    """
    Whether rows match past this page (hrn:node:hadronmemory.com:specs:cor:api:120:04; hadron-server#7093), so a client
    need not ask for a row past the page to find out. true or false for a list (no query), plain or with where,
    childrenOf or sortProperty, and for a keyword or regex search without minScore. null where the search does not say:
    a vector or hybrid search, and any search with minScore, whose rows past the page are not judged against the floor.
    The answer is as of the read: a row that changes before the next page is asked can leave that page empty. Rows that
    expand appends are context and are not counted. false, whatever the mode, when the search has no memory to read
    (none named that the caller reads, or a reference that names nothing): the same answer for an unreadable memory as
    for a missing one.
    """
    hasMore: Boolean
    reason: String
    """
    Reduced-fidelity flag(s); hits are usable. May carry MULTIPLE
    comma-separated codes (e.g. 'no_vector_index,literal_fallback') —
    parse the set, never compare the whole string. Codes: no_vector_index,
    embedding_unavailable, literal_fallback, and_relaxed_to_or (a bare
    multi-term keyword query matched nothing under AND, so it was retried as
    OR and these hits match ANY term), scope_narrowed (spec 049: the scope
    this search ran under lists memories you cannot read; they were dropped
    and \`scope.droppedCount\` says how many), stopped_early (#2772: a vector
    or hybrid search ran out of its work budget before the page was complete;
    #4779: also when a hybrid page's fused order could not be certified inside
    the work budget or the keyword leg's 2000-row ceiling (#4994: including
    when, among more than 20000 eligible vectors, a hit whose vector rank was
    needed lies past the first 1000 nodes of the vector ranking; #5162: or when, among
    that many, the vector ranking read to certify the page disagrees with the vector
    results the page was built from), or when a page that
    hydration left short (or filled past the depth its ranking was certified
    to) was still incomplete after its one deeper re-ranking (chunk
    granularity flags a short page without re-ranking);
    \`reason\` is also stopped_early when the page is empty), encrypted_data_left_out
    (#5198, hrn:node:hadronmemory.com:specs:cor:sec:040:05: a \`where\` or \`sortProperty\` on the \`data\` field cannot be
    answered on an encrypted memory, because its data is ciphertext, so that memory was left
    out of the search and \`encryptedLeftOut\` names it; a search naming only such a memory
    returns no hits with the same notice).
    """
    degraded: String
    """
    #5198: the URNs of the encrypted memories (all ones you can read) a \`where\`/\`sortProperty\` on \`data\` left out;
    set with the degraded code encrypted_data_left_out, null otherwise. Each entry is the memory's canonical URN
    (\`hrn:mem:…\`, the same value as \`Memory.urn\`); a memory whose stored identifier cannot be composed into that form
    is named as stored, never left out of the list.
    """
    encryptedLeftOut: [String!]
    "Spec 049: what this search was produced under. Null when no scope applied (the pre-049 accessible set, optionally org-narrowed)."
    scope: SearchScopeInfo
  }

  """
  Spec 049 — the scope a search ran under (every result discloses it). \`kind\`: scope | app | global | user-owned. \`source\`:
  call | session | active-app | active-org | trigger (a headless run snapshot). \`memoryUrns\` lists only the
  memories YOU may read; \`droppedCount\` is how many the scope lists that you
  may not — a count, never their names.
  """
  type SearchScopeInfo {
    kind: String!
    source: String!
    label: String!
    ownerUrn: String
    memoryUrns: [String!]!
    droppedCount: Int!
  }

  "Slim node projection for the graph view (issue #466) — only what a node-link graph draws."
  type GraphNode {
    id: ID!
    "#1606 — how many open discussion threads this node has: the node-list trust cue (hrn:node:hadronmemory.com:specs:cor:dmo:110:07). Batched per request."
    openThreads: Int!
    loc: String!
    "Non-null — mirrors Node.name (the DB column is NOT NULL)."
    name: String!
    "Non-null — mirrors Node.nodeType (NOT NULL, defaults to 'info')."
    nodeType: String!
    tags: [String!]!
    "Sibling sort order in the tree view (nullable; #513). Small scalar — kept in the slim projection."
    seq: Int
    "Whether the node can be run as a task — drives the tree action indicator (nullable; #513)."
    isRunnable: Boolean
    "Short one-line description for graph tooltips / detail (nullable; #513). NOT the heavy body — content/abstract/data stay out of the slim projection."
    description: String
  }

  "Slim edge projection for the graph view (issue #466) — endpoint IDs only."
  type GraphEdge {
    id: ID!
    loc: String!
    name: String
    sourceId: ID!
    targetId: ID!
    "The edge's governed kind (#2124); see Edge.governedKind."
    governedKind: EdgeGovernedKind
  }

  "Paged envelope for memoryNodes — the standard limit/offset/total idiom; total is the memory's full node count."
  type GraphNodesPage {
    nodes: [GraphNode!]!
    total: Int!
    "Where the next page continues (the after argument): an opaque cursor, null exactly when no row remains (hrn:node:hadronmemory.com:specs:cor:api:120:05, #471)."
    nextCursor: String
  }

  "Paged envelope for memoryMembers (#6784): hasMore is whether rows remain past this page."
  type MemoryMembersPage {
    items: [MemoryMember!]!
    total: Int!
    hasMore: Boolean!
  }

  "Paged envelope for memoryEdges — total is the count of the edges the caller may list."
  type GraphEdgesPage {
    edges: [GraphEdge!]!
    total: Int!
    "Where the next page continues (the after argument): an opaque cursor, null exactly when no row remains (hrn:node:hadronmemory.com:specs:cor:api:120:05, #471)."
    nextCursor: String
  }

  # ── Uniform find-many envelopes (#473) ────────────────────────────────
  #
  # Every entity's paginated list query returns the same { items, total }
  # shape so a client can drive one generic pager for all of them. total is
  # the exact full count for the query's scope+filter; limit defaults to 20
  # (capped 200) and limit: 0 returns just the total (the cheap count).

  type MemoriesPage {
    items: [Memory!]!
    total: Int!
  }

  type EdgesPage {
    items: [Edge!]!
    total: Int!
  }

  "One page of a node's edges (Node.outgoingEdgesPage, Node.incomingEdgesPage). 'total' is the whole list the old field answers; 'hasMore' is whether rows remain past this page."
  type NodeEdgesPage {
    items: [Edge!]!
    total: Int!
    hasMore: Boolean!
  }

  "One page of a comment thread's replies (CommentThread.repliesPage). 'total' equals replyCount; 'hasMore' is whether rows remain past this page."
  type CommentRepliesPage {
    items: [Comment!]!
    total: Int!
    hasMore: Boolean!
  }

  # ── Spec 049 Phase 2 — named search scopes ("lenses"), D-2026-09-13-001 ──

  "Which entity owns a Scope. Exactly one per scope (DB-enforced, the AiServiceConfig pattern)."
  enum ScopeOwnerType {
    ORGANIZATION
    AGENT
    APP
  }

  """
  A named search SCOPE: an ORDERED list of memories with exactly one owner
  (organization | Agent | App). Selects memories only — no saved filter, no
  retrieval parameters — and NEVER grants: \`memories\` is the stored list ∩
  what YOU may read, and \`hiddenMemoryCount\` says how many
  you cannot see, as a count only. Names are unique per owner; \`global\` and
  \`app\` are reserved (the ladder's own views). Collisions across owners in
  an App's context resolve App › Agent › organization, never unioned.
  """
  type Scope {
    id: ID!
    name: String!
    description: String
    ownerType: ScopeOwnerType!
    "ID of the owning organization / Agent / App."
    ownerId: ID!
    "Bare stored URN of the owner, when it has one."
    ownerUrn: String
    "The scope's memories YOU may read, in scope order."
    memories: [ScopeMemoryEntry!]!
    "How many memories the scope lists in total."
    memoryCount: Int!
    "How many of them you may NOT read (count only — never their names)."
    hiddenMemoryCount: Int!
    createdAt: DateTime!
    updatedAt: DateTime
  }

  type ScopeMemoryEntry {
    "0-based order within the scope."
    position: Int!
    memory: Memory!
  }

  type ScopesPage {
    items: [Scope!]!
    total: Int!
  }

  """
  Filter for the uniform scopes() list. Clauses AND-combine and only narrow the
  caller's readable set. \`ownerType\` + \`ownerRef\` name one owner; \`appRef\`
  selects the App's whole CONTEXT (its own scopes, its installed Agents', its
  organization's) — what a bare name would resolve against there.
  """
  input ScopeFilter {
    ownerType: ScopeOwnerType
    "ID or URN of the owner (with ownerType)."
    ownerRef: ID
    "ID or URN of an App — the resolution context."
    appRef: ID
    name: String
  }

  """
  Exactly one of organizationRef / agentRef / appRef. \`memoryRefs\` is the
  ORDERED list (IDs or URNs); each must be readable by you — an unreadable
  memory reads as "no match", the same as a nonexistent one.
  """
  input CreateScopeInput {
    name: String!
    description: String
    organizationRef: ID
    agentRef: ID
    appRef: ID
    memoryRefs: [ID!]!
  }

  "All optional. \`memoryRefs\`, when passed, REPLACES the list (it is the new order)."
  input UpdateScopeInput {
    name: String
    description: String
    memoryRefs: [ID!]
  }

  """
  What a scope resolves to FOR YOU: which owner tier won when resolved by
  name, the scopes it shadowed, the readable memories in order, how many were
  dropped for access, and — when \`loc\` was asked — which memory would win
  for that address (the input the task-customization operation consumes).
  """
  type ScopeExplanation {
    scope: Scope!
    resolvedVia: ScopeOwnerType!
    "Lower-precedence scopes of the same name in that App's context (that you may read)."
    shadowed: [Scope!]!
    memories: [Memory!]!
    droppedCount: Int!
    winner: Memory
  }

  """
  Filter for the uniform memories() list (#473). All clauses AND-combine and
  only ever narrow the caller's accessible scope — with two documented slice
  SELECTIONS, each switching which readable set the list draws from (never
  widening access beyond what the caller may already read):
    - visibility: PUBLIC switches from the caller's own union (org-owned +
      org-subscribed + own user-owned) to the public marketplace slice
      (every PUBLIC memory — the old publicMemories query).
    - sharedWithMe: true switches to the memories shared WITH the caller via
      MemoryShare (the caller is a grantee) — the portal's
      Memories-shared-with-me tab.
  """
  input MemoryFilter {
    "Restrict to exactly these classes. Omitted, the noisy agent system class is hidden by default; pass it explicitly to surface system memories."
    memoryClasses: [MemoryClass!]
    "Restrict by visibility. PUBLIC selects the marketplace slice (see above)."
    visibility: MemoryVisibility
    """
    true selects the distinct set of memories shared WITH the caller
    via MemoryShare (the caller is a grantee) — the portal's
    Memories-shared-with-me tab. This is its own slice, NOT part of the
    caller's owned/org union: a grantee is never their own grantor, so
    it excludes owned memories. App-key callers get an empty page
    (sharing is a user-to-user concept). See Memory.myShare for the
    per-row grantor + role.
    """
    sharedWithMe: Boolean
    """
    #1179 — true restricts the list to the caller's OWN ORG-LESS memories:
    organizationId IS NULL AND the caller owns it. For ALL callers INCLUDING
    platform ADMIN/OWNER (owner scope is never an admin-bypass surface), the
    same intent as AgentFilter.ownedByMe and AppFilter.ownedByMe. Org-less by
    definition, so orgRef is not consulted. App-key callers (no user context)
    and impersonated sessions get an empty page. Powers the portal's
    "My memories".

    "Owns it" is PER CLASS, because Memory has two independent owner columns
    and the read gates already split on exactly this line (canReadMemoryRecord
    and the MCP canReadMemory both branch on personal/private FIRST and admit
    userId there, falling through to ownerUserId for every other class):

      - personal / private → userId, the STRICT owner;
      - every other class  → ownerUserId, the spec-047 user TENANT owner.

    This is where the memory filter is NECESSARILY wider than its Agent and
    App siblings, which have one owner column each and can say ownerUserId
    alone. Keying memories on ownerUserId alone would hand a personal memory
    to its tenant owner when the two columns differ — legal rows, since
    nothing constrains them to agree — while memory(ref:) refuses that same
    caller. Keying on the class pair alone was the ORIGINAL defect: it was
    only ever a proxy for ownership, correct while the two coincided (#1176).

    So a knowledge-class memory under a user root
    (hrn:mem:holger:holgers-gear) is in this slice, and an ORG-owned personal
    memory is not (it has an organizationId) — which matches what the
    portal's class-plus-client-side-repair query already returned.

    Composes by AND like every other clause, so it only ever narrows:
    combined with visibility PUBLIC it is empty by construction (#758
    excludes user-owned rows from the marketplace slice), and combined with
    sharedWithMe it narrows that slice rather than replacing it.
    """
    ownedByMe: Boolean
  }

  """
  Filter for the uniform edges() list (#473). Clauses AND-combine and are
  intersected with the caller's readable memories. memoryRef / sourceRef /
  targetRef each accept an ID or a fully-qualified URN; an unresolvable
  ref yields an empty page (consistent with the no-disclosure posture).
  """
  input EdgeFilter {
    "Confine to edges whose (denormalized, source-side) memory is this one."
    memoryRef: ID
    "Edges leaving this node."
    sourceRef: ID
    "Edges arriving at this node."
    targetRef: ID
    """
    #2999 — runnability is tri-state, with parity to the node filter. true returns only runnable edges; false returns only edges explicitly marked not runnable. An edge never marked (NULL) matches neither, and only an omitted filter returns it. (hrn:node:hadronmemory.com:specs:cor:dmo:060:03)
    """
    isRunnable: Boolean
    "Include soft-deleted edges (default false)."
    includeDeleted: Boolean
  }

  """
  Spec cor:api:040 — result envelope for the batch node read (nodeBatch).
  'nodes' is the authorized, existing subset (input order for a ref set, loc
  order for a prefix). 'unavailable' and 'omitted' are both lists of REFS, not
  node objects. 'unavailable' lists the requested refs that were denied OR not
  found — indistinguishable, so the result never discloses whether an
  unreadable node exists. 'truncated' is true when the response-size cap was
  reached, and 'omitted' then carries the refs of the nodes dropped to stay
  under it. (Over the node-count cap the query errors instead — never a silent
  short read.) Both lists echo the caller's OWN ref strings for the 'refs'
  form — pass a URN, get that URN back, not a primary key you never sent — and
  node ids for the prefix form, which has no caller refs.
  """
  type NodeBatchResult {
    nodes: [Node!]!
    unavailable: [ID!]!
    truncated: Boolean!
    omitted: [ID!]!
  }

  """
  Spec 033 US2 — one matching chunk from a content-chunk vector index.
  Carries the locator metadata a RAG consumer needs for context-stuffing:
  span text, character offset within the parent node, chunk index, and
  the parent node's URN.
  """
  type Passage {
    parentNodeId: ID!
    parentNodeUrn: String!
    chunkIndex: Int!
    charStart: Int!
    charEnd: Int!
    """
    The passage text; null exactly when the parent node's memory is encrypted, because no passage text is stored for an
    encrypted memory (hrn:node:hadronmemory.com:specs:cor:sec:040:03, #4904). Every other field is returned as usual:
    read the parent node with its key and take charStart..charEnd of its content. An empty string is never used for
    "absent": it cannot be told from real text.
    """
    text: String
    score: Float!
  }

  enum NodeMoveLinkStatus { MISSING RETARGETED AMBIGUOUS }

  "#2947 - one edge whose URN a move changed (a rebased derived loc, or an authored edge carried into another memory or renumbered on a collision). Its old URN keeps resolving to the live edge through an alias."
  type NodeMoveEdgeUrnChange {
    edgeId: ID!
    "The edge's URN before the move."
    previousUrn: String!
    "The edge's URN after the move."
    urn: String!
  }

  type NodeMoveLinkWarning {
    nodeId: ID!
    nodeLoc: String!
    raw: String!
    target: String!
    "RETARGETED names a different node; AMBIGUOUS has multiple live alias claimants."
    status: NodeMoveLinkStatus!
  }

  """
  #1885 (hrn:node:hadronmemory.com:specs:cor:dmo:050:14) - the base Agent an
  inherited node comes from.
  """
  type InheritedFrom {
    agentId: ID!
    "The base Agent's URN, fully qualified."
    agentUrn: String!
  }

  "Explicit writer-only tombstone content; no generic entity relations. hrn:node:hadronmemory.com:specs:cor:dmo:010:04"
  type RecoveryNode {
    id: ID!
    urn: String!
    memoryId: ID!
    loc: String!
    name: String!
    nodeType: String!
    description: String
    deletedAt: DateTime!
    content: String
  }
  type RecoveryNodeSummary {
    id: ID!
    urn: String!
    memoryId: ID!
    loc: String!
    name: String!
    nodeType: String!
    deletedAt: DateTime!
  }
  type RecoveryNodesPage { items: [RecoveryNodeSummary!]!, total: Int! }
  type RecoveryEndpoint { id: ID!, urn: String!, loc: String!, name: String!, deletedAt: DateTime }
  type RecoveryGraphEdge { id: ID!, name: String, source: RecoveryEndpoint!, target: RecoveryEndpoint! }
  type RecoveryEdgesPage { items: [RecoveryGraphEdge!]!, total: Int! }

  "A node's stable identity and planned addresses (hrn:node:hadronmemory.com:specs:cor:api:190:03)."
  type NodeMovePlanEntry {
    id: ID!
    currentUrn: String!
    newUrn: String!
  }

  "Point-in-time node-only move plan. Reserves nothing; a later move can raise CONFLICT (hrn:node:hadronmemory.com:specs:cor:api:190:03)."
  type NodeMovePlan {
    nodes: [NodeMovePlanEntry!]!
    totalCount: Int!
    truncated: Boolean!
    "Null when withheld because the destination is unreadable."
    linkWarnings: [NodeMoveLinkWarning!]
    linkWarningsWithheld: Boolean!
    pointInTime: Boolean!
  }

  type Node {
    "Deletion marker. Ordinary reads still omit tombstones; explicit recovery is writer-only."
    deletedAt: DateTime
    id: ID!
    "#1392 — warnings from a cross-memory move. Null on other Node reads; [] when a move changes no local content links. Raw content is preserved."
    moveLinkWarnings: [NodeMoveLinkWarning!]
    "#2947 - the edges whose URN this move changed (each old URN still resolves). Null on other Node reads; [] when the move changed no edge URN."
    moveEdgeUrnChanges: [NodeMoveEdgeUrnChange!]
    "#1323 — current live revision. Creation is revision 1; each committed authoring change advances it. NodeRevision.revNo N is the retained snapshot of this node when revision N was current, before the edit that advanced it."
    revision: Int!
    """
    hadron-server#6049 — this node's edge-set freshness marker: every committed transaction that writes its outgoing edges
    held in its own memory advances it by one, however many edges it wrote (an edge save, inline edges on a node write,
    derived include edges, a sync, a restore, a delete or move that removes or rehomes one). A node hard-deleted and
    re-created under the same id continues the count. Compare it with the marker an edge save returned (Edge.sourceEdgeSetSeq,
    EdgeRemoval.sourceEdgeSetSeq): a node read whose marker is at least as large includes that save. 0 before any recorded
    edge write. Not a revision: an edge-only write appends none and leaves revision unchanged
    (hrn:node:hadronmemory.com:specs:cor:dmo:060:04), and a revision restore never moves it back. An incoming edge never moves
    it. Null for a node read through an Agent's inheritance, a branch-only read or an install view, whose edges it does not
    describe; a client given null keeps re-reading the edges.
    """
    edgeSetSeq: Int
    "#5018 (hrn:node:hadronmemory.com:specs:cor:dmo:060:18) — the bytes this node's content, description, data and properties take as stored: the stored (encrypted) form in an encrypted memory, and data and properties as their jsonb text. Name, alias, abstract and tags are not counted. Null means not measured yet."
    storedBytes: Int
    "#5018 (hrn:node:hadronmemory.com:specs:cor:dmo:060:18) — the same figure over this node's earlier revisions as they are stored now, a base-10 string (pruning may run after the write that exceeds the memory's maxRevCount, so it can briefly be higher). A revision taken in another memory the node once lived in still counts. Null means not measured yet, and also for a reader who cannot read every memory a counted revision was taken in, or whose node history is concealed."
    revisionBytes: String
    "#1326 — attribution of this content state. Null means legacy or unknown. Task identity is redacted unless its memory is independently readable."
    authorship: NodeAuthorship
    "#6360 — what the last write that changed this node says it followed, or what a later save that changed nothing named; a save that changes nothing and names nothing leaves it as it was. Null when neither named anything. On a save that changed nothing, the claim was not compared with the node's role rule."
    updatedUsing: NodeUpdatedUsing
    "#1326 — advisory validation for this exact revision. A report for an older revision is STALE."
    contentValidation: NodeContentValidationStatus!
    "#3659 (hrn:node:hadronmemory.com:specs:cor:dmo:160:01) — the validation tasks a content-validation report for this node may name now, as the recorder judges them for this caller. Null on an inherited, install-concealed or deleted node, or one whose memory fails the node-content gate."
    validationTasks: NodeValidationTaskSet
    "#1591 — whether the current revision is approved, and the latest approval on record."
    approvalStatus: NodeApprovalStatus!
    "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:06) — the node's signatures and their derived states, current signers first. Batch-loaded on list and search reads. An encrypted node reads NOT_APPLICABLE and lists none."
    signatureStatus: NodeSignatureStatus!
    "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:03) — the node's signing requests, newest first, including ended ones (#10019). state filters on the effective state (an open request past its deadline is EXPIRED). first: 1–100, default 20."
    signingRequests(state: SigningRequestState, first: Int = 20): [SigningRequest!]! @deprecated(reason: "Use signingRequestsPage for hasMore and nextCursor.")
    "The node's signing requests with the same reader gate; effective-state filtering precedes paging. Newest first (createdAt, id descending). Default 20, clamp 1–100; after is an authenticated filter-scoped keyset (createdAt, id), valid after deletion of the boundary row. offset is an alternative, never combined with after. total counts the full current filtered set. hrn:node:hadronmemory.com:specs:cor:api:120:04; hrn:node:hadronmemory.com:specs:cor:api:120:05."
    signingRequestsPage(state: SigningRequestState, first: Int = 20, after: String, offset: Int): SigningRequestsPage!
    "#1610 — the Worker that created this node, when it was written in a worker session. The user is createdBy. Null for a write with no worker behind it, and for nodes written before #1610."
    createdByWorker: ActorRef
    "#1610 — the Agent behind this node's creation: a worker's role agent, an agent session, or a headless App run. Null when no agent was behind it."
    createdByAgent: ActorRef
    "#1610 — the Worker behind the last authored edit. A later authored edit with no worker behind it clears it, so it always describes the last authored edit (not the updatedAt clock, which operational writes also advance)."
    updatedByWorker: ActorRef
    "#1610 — the Agent behind the last authored edit; cleared like updatedByWorker."
    updatedByAgent: ActorRef
    "#2176 - the User behind the last authored edit, as handle and URN only (the same projection as a revision's editedByUser, and always the user that revision records). Cleared like updatedByWorker: an authored edit with no user behind it (a system job, a git sync, an API key with no account) clears it. Null also for a deleted user and for nodes last edited before #2176, which are not backfilled."
    updatedByUser: NodeRevisionEditor
    "#1151 - the User behind this node's creation, as handle and URN only (the same projection as updatedByUser). Null when the stored creator resolves to no live user (a system job, an app key, a deleted user; the stored value is never echoed), and for nodes written before the column was stamped, which are not backfilled."
    createdByUser: NodeRevisionEditor
    "#1606 — open and resolved discussion on this node (hrn:node:hadronmemory.com:specs:cor:dmo:110:07). Batched per request."
    commentSummary: CommentSummary!
    "#1608 — this node AS a comment (author, target, anchor revision, thread) when its nodeType is 'comment'; null for content. Lets a search hit render as feedback, never as content of its target (hrn:node:hadronmemory.com:specs:cor:dmo:110:08)."
    asComment: Comment
    memoryId: String!
    """
    The PLATFORM-kind axis (info / task / prompt / record / …). Load-bearing for
    retrieval and rendering.

    NOT 'objectType', which says which domain COLLECTION a node belongs to, and
    NOT 'role', which says what the node is FOR. Three kind-ish fields is the
    accepted price of keeping retrieval stable while roles stay open, so each
    one says what it is not — mixing them up is the predictable failure.
    """
    nodeType: String!
    """
    #725 — the COLLECTION discriminator: which domain object this node is an
    instance of, e.g. \"competitor\" / \"insight\". Validated against the memory's
    property schema when it has one. NULL for an ordinary node.

    NOT 'nodeType' (the platform-kind axis, which drives retrieval) and NOT
    'role' (what the node is for; role can be filtered explicitly but does not
    change default ranking or rendering).
    """
    objectType: String
    loc: String!
    "Fully-qualified node URN (hrn:node:<root>:<memory>:<loc>), composed server-side from the node's memory URN + loc (#481). Carried by every Node-returning surface (findNodes, node, appNodes, nodeBatch, mutation returns)."
    urn: String!
    """
    #881 — the portal URL that opens this node, built server-side so no client
    ever has to construct one (constructing means guessing which URN spelling
    the /app/u/<urn> route resolves, and the legacy '::' forms in circulation
    make that guess wrong). Form: <portal-origin>/app/u/<urn>, the portal's
    stable URN-alias route. NULL when the deployment has no portal origin
    configured (FRONTEND_URL) — a link to the wrong host is worse than none, so
    clients render the field only when present.
    """
    portalUrl: String
    """
    #1885 (hrn:node:hadronmemory.com:specs:cor:dmo:050:14) - set when this node
    was read through an Agent that extends a base: the node belongs to that
    base's system memory and comes into the Agent's effective system memory by
    inheritance. The node keeps its own address (its urn is the base's); this
    names the base it comes from. Null for a node read in its own memory.
    """
    inheritedFrom: InheritedFrom
    """
    #1450 — a server-recorded placeholder awaiting authored content, such as a
    RESERVED spec citation created by reserveSpecCitation. A placeholder may
    exist in any memory; it is never inferred from an empty body. Writing real
    nonblank content through the spec door or shared mirror write path clears
    it.
    """
    isPlaceholder: Boolean!
    isLink: Boolean!
    name: String!
    alias: String
    description: String
    "Paragraph-length summary of this node. Opt-in on amalit_get_node via the contentScope parameter. amalit_find_nodes preview surfacing ships in spec 031 US2 — not yet live. Never surfaced in amalit_list_nodes. Cap is 2000 characters; longer values are rejected with NodeAbstractTooLongError. Empty + whitespace-only values normalize to null. Spec 031."
    abstract: String
    "Spec 032 — fingerprint of the content value at the time abstract was authored. SHA-256 of plaintext content, truncated to 8 hex chars. Compared at read time against computeContentHash(node.content) to detect staleness: the abstract may not reflect current content when the two differ, OR when this is NULL on a node that has both an abstract and content (#1128 — an abstract written before the body existed was never fingerprinted, so it has never been checked against it; that reads as unverified, not as verified). NULL is only a clean state when the node has no abstract, or no content for the abstract to describe. Note restoreNodeRevision restores this field verbatim, so restoring a snapshot taken while it was NULL reinstates the unverified state — correctly, since that abstract has never been checked against the restored content. System-managed; never settable via NodeInput."
    abstractOriginHash: String
    """
    Spec 033 FR-006/FR-007 — set when this node needs (re-)embedding;
    cleared on success. The single work signal the embedding worker
    drains. A FUTURE-dated value is a backed-off retry not yet due
    (#882) — the worker only selects stamps at or before now.
    Operational state (never versioned on NodeRevision). The portal
    renders this as a subtle "embedding…" badge so a user who just
    edited isn't confused that their change "didn't take" in search
    yet. System-managed.
    """
    embeddingPendingAt: DateTime
    """
    Spec 033 FR-009 — set when an embed attempt failed (record, not a
    work signal). Retryable failures (timeouts, 5xx) reschedule with
    exponential backoff and never give up (#882); permanent failures
    (deterministic 4xx, dimension mismatch, encrypted-no-plaintext)
    clear embeddingPendingAt — recovery is the retryFailedEmbeddings
    mutation. The portal renders this as a red badge with the
    embeddingError code inline so users with an empty index can
    distinguish "nothing matched" from "every embed failed".
    System-managed.
    """
    embeddingFailedAt: DateTime
    """
    Spec 033 — why the last embed attempt failed, as a code and never
    the error text (also surfaced by amalit_validate): timeout, http-4xx,
    http-5xx, dimension-mismatch, encrypted-no-plaintext, bad-response
    or unknown. The same for every reader. The cause is in the server
    log. Null when no failure has been recorded since the most recent
    success or revoke. System-managed.
    """
    embeddingError: String
    """
    Spec 033 — attempt counter feeding the exponential-backoff schedule
    (#882 — no terminal give-up; a retryable failure never removes the
    node from the queue). Resets to 0 on success or revoke. Surfaced for
    ops diagnostics (a node at a high attempt count is retrying at the
    backoff ceiling and likely needs operator attention). System-managed.
    """
    embeddingAttempts: Int!
    "Passages omitted by the per-node indexing cap; null when not truncated (hrn:node:hadronmemory.com:specs:cor:rag:010:01)."
    indexTruncated: IndexTruncated
    """
    The node's text. Include tags and data variables resolve for the reader
    (hrn:node:hadronmemory.com:specs:cor:dmo:150:03); pass raw: true for the stored text with its tags as
    written. Through nodeBatch, an omitted raw returns the stored text
    permanently and raw: false resolves.
    """
    content(raw: Boolean): String
    tokens: Int
    tags: [String!]!
    properties: JSON
    data: JSON
    seq: Int
    ownerRepo: String
    """
    Whether this node can be run as a task (nullable; #513) — it drives the tree
    action indicator, and since #1201 it is also the CAPABILITY gate for the
    task kind: a write that would PRODUCE a runnable node must come through
    createTaskNode / updateTaskNode. Gated here rather than on a label because
    omitting a label is free, while omitting this means the node does not run.
    """
    isRunnable: Boolean
    """
    #1201 — what this node is FOR, as an OPEN string. A closed governed
    subset has dedicated authoring doors; memory role rules can additionally
    constrain arbitrary roles.

    NOT 'nodeType' (the platform-kind axis, load-bearing for retrieval) and NOT
    'objectType' (the collection discriminator, schema-validated). This field
    does not change default retrieval or ranking; NodeFilter.role explicitly
    selects its exact dotted family (#1322).

    A GOVERNED family routes the write to that kind's own authoring door, and
    the generic node surface is refused: 'review' / 'review.*' and 'spec' /
    'spec.*' and 'question' / 'question.*', alongside the task kind, which is
    gated on 'isRunnable'
    rather than on any label because a label can be omitted and a capability
    cannot. Other roles do not invoke a governed door, but can still be
    constrained by memory role rules and selected by explicit role filters.
    """
    role: String
    llmModel: String
    aiAgent: String
    createdAt: DateTime!
    updatedAt: DateTime!
    """
    #2193: this node's memory record, exactly as Query.memory answers it to the
    caller, or null when the caller may not read that record (or it is
    deleted). Seeing a node does not grant its memory's record, so use urn or
    memoryId for the address. Always null on an inherited node.
    """
    memory: Memory
    outgoingEdges: [Edge!]!
    incomingEdges: [Edge!]!
    """
    #9342 (hrn:node:hadronmemory.com:specs:cor:api:120:04): one page of this node's outgoing edges: exactly the edges
    outgoingEdges lists, in its order (loc, then id), with 'total' the length of that whole list. limit defaults to 20 (0
    counts only, over 200 is served as 200); offset defaults to 0. A node that lists no edges (an install the reader may not
    read, a node read only through a branch grant, an inherited node read without its child) answers an empty page with
    total 0. In a nodeBatch the rows of a page count toward its edge budget and the total does not; over the budget the
    answer is the refusal outgoingEdges gives. Never changes what outgoingEdges answers.
    """
    outgoingEdgesPage(limit: Int, offset: Int): NodeEdgesPage!
    "#9342: one page of this node's incoming edges; see outgoingEdgesPage."
    incomingEdgesPage(limit: Int, offset: Int): NodeEdgesPage!
    """
    The asset this node references, for a reference node created by
    createAssetReferenceNode or amalit_store_file (its data.asset
    points at one). Null for every ordinary node.

    Also null when the pointer is DANGLING — the asset was deleted, or
    is soft-deleted. There is no schema-level Asset-to-Node foreign key
    (cor:dmo:060:10 reserves it), so data.asset.id is a soft reference
    and this resolver is what keeps it honest: never assume a node
    carrying data.asset still has a live asset behind it.
    """
    asset: Asset
  }

  """
  Which server-owned mechanism governs an edge (#2124). A governed edge is
  written by its own path and refused by every ordinary edge write. A client
  must tolerate a value it does not know as read-only/unsupported, never as an
  ordinary edge: this list grows when the server adds a governed kind.
  """
  enum EdgeGovernedKind {
    "Derived from an include tag in the source node's content (#2040)."
    INCLUDE
    "A comment's anchor edge to the node it comments on."
    COMMENT_ANCHOR
    "A reply comment's edge to its thread root."
    COMMENT_REPLY
  }

  type Edge {
    id: ID!
    "The live source node, or null when deleted or when its memory is unreadable. Cross-memory edges never grant access to an otherwise unreadable endpoint. Deleted-node inspection uses the explicit recovery graph."
    source: Node
    "The live target node, or null when deleted or when its memory is unreadable. Deleted-node inspection uses the explicit recovery graph."
    target: Node
    "Fully-qualified edge URN (hrn:edge:<root>:<memory>:<loc>), composed server-side from the edge's (source-side) memory URN + loc (#481 parity — edges are loc-addressed peers of nodes, spec 037)."
    urn: String!
    """
    Colon-delimited path within the (source node's) memory — the edge's
    identity and the suffix of its URN hrn:edge:<root>:<memory>:<loc>.
    """
    loc: String!
    """
    Free-form relationship name (e.g. imports, depends_on). Optional since
    spec 037 — loc is the identity. (Was the required 'label'.)
    """
    name: String
    """
    Longer gloss carried for API consumers. NOT rendered on agent node reads,
    whose Related:/Referenced by: lines show the edge name (#721: name is the
    display label). Put the label you want seen in name (#1057).
    """
    description: String
    """
    If true, this edge can be executed/run (task automation, conversation
    transitions). Mirrors Node.isRunnable.
    """
    isRunnable: Boolean
    """
    JSONLogic gating expression. Null = always fires. Validated against
    the v1 operator subset and the EIGHT variable scopes — memory.*, chat.*,
    agent.*, message.data.*, and (#6332) the chatbot's saved values app.*,
    task.*, channel.*, user.*, which read only in a chat's turn and are
    empty elsewhere (VALID_SCOPE_PREFIXES; anything else is UNKNOWN_SCOPE). The time builtins now() and today() are a SEPARATE
    constant, not a ninth scope: they are whole references rather than
    prefixes, and the evaluator pre-resolves them from the request clock.
    Until #1246 this said "five variable scopes" and listed the builtins as
    one of them — a count and a category error in one sentence.
    See hadron-docs/docs/reference/edge-conditions.md.
    """
    condition: JSON
    """
    Resolution-order hook (lower = earlier; default 0). When two edges
    share a priority, fall back to insertion order.
    """
    priority: Int!
    "#721 (hrn:node:hadronmemory.com:specs:cor:dmo:060:03): the machine-facing discriminator, a free string; relation unless a writer said otherwise. next is reserved for flow routing, which still routes on the name in this release."
    type: String!
    data: JSON
    """
    The edge's OWN stored governed kind (#2124): null for an ordinary edge,
    otherwise INCLUDE, COMMENT_ANCHOR or COMMENT_REPLY. Read-only; it rides
    the same gate as the edge, is never inferred from name or loc, and no
    edge write accepts it. A stored value this server does not support is an
    UNSUPPORTED_EDGE_GOVERNED_KIND error, never null.
    """
    governedKind: EdgeGovernedKind
    "#1151 - when the edge was created."
    createdAt: DateTime!
    "#1151 - when the edge row last changed (stamped on create too; null only for a row inserted outside the API)."
    updatedAt: DateTime
    "#1151 - the User behind this edge's creation, as handle and URN only (the revision-editor projection; never a raw id). Null when the stored creator resolves to no live user (a system job, an app key, a deleted user; the stored value is never echoed), for edges written before attribution was stamped (not backfilled), and for a caller who cannot read the memory the edge lives in (an edge's memory is its source side), so a cross-memory edge never names another tenant's user."
    createdByUser: NodeRevisionEditor
    "#1151 - the User behind the last update of this edge; null under the same conditions as createdByUser."
    updatedByUser: NodeRevisionEditor
    "hadron-server#6049 - on the Edge createEdge or updateEdge returns, the source node's edge-set marker (Node.edgeSetSeq) as that save's own transaction left it. Null on every other Edge read, and when the edge is held in a memory other than its source node's, which the marker does not count."
    sourceEdgeSetSeq: Int
  }

  "hadron-server#6049 - what removeEdge answers: the edge is deleted, and the source node's edge-set marker as the delete's own transaction left it."
  type EdgeRemoval {
    "Always true: a refusal is an error, exactly as deleteEdge refuses."
    deleted: Boolean!
    "The source node's Node.edgeSetSeq after this delete; null when the edge was held in a memory other than its source node's, which the marker does not count."
    sourceEdgeSetSeq: Int
  }

  """
  A revision's editor resolved to PUBLIC IDENTIFIERS ONLY (#617). Deliberately
  excludes name / email / any PII — resolving editedBy must never widen the
  disclosure surface. handle + urn are the same public identifiers the users
  search already exposes, so no per-caller visibility gate applies.
  """
  type NodeRevisionEditor {
    handle: String
    urn: String
  }

  enum NodeAuthorshipKind { TASK HUMAN }
  type NodeAuthorship {
    kind: NodeAuthorshipKind!
    taskRef: String
    taskRevision: Int
    human: NodeRevisionEditor
    authoredAt: DateTime!
  }

  enum NodeContentValidationOutcome { PASS FAIL ERROR }
  enum NodeContentValidationState { UNVALIDATED STALE PASS FAIL ERROR }
  "#1332 (hrn:node:hadronmemory.com:specs:cor:dmo:160:01) — CHECKED: R's recorded author was compared with the reporter and differs, never a claim of independence. AUTHOR_UNKNOWN: there was nothing recorded to compare."
  enum NodeContentValidationAuthorCheck { CHECKED AUTHOR_UNKNOWN }
  type NodeContentValidationReport {
    nodeRevision: Int!
    validationTaskRef: String
    validationTaskRevision: Int
    outcome: NodeContentValidationOutcome!
    reportedAt: DateTime!
    "#1332 — the author check made when the report was recorded. Null on a report recorded before #1332."
    authorCheck: NodeContentValidationAuthorCheck
  }
  "#1332 — the answer of recordNodeContentValidationReport."
  type NodeContentValidationReportReceipt {
    "The node the report is about."
    nodeId: ID!
    "True when an earlier report with the same runId, from the same reporter, for the same node revision and task revision, was returned and nothing was written."
    replayed: Boolean!
    report: NodeContentValidationReport!
    "The validation state of the node's current revision after this call. A report for an older revision is stored as history without changing the current revision's state, including an existing PASS."
    state: NodeContentValidationState!
  }
  type NodeContentValidationStatus {
    state: NodeContentValidationState!
    latestReport: NodeContentValidationReport
  }
  "#3659 (hrn:node:hadronmemory.com:specs:cor:dmo:160:01) — READY: a report may name any listed task at revisions 1 to its revision. NOT_CONFIGURED: no rule applies. BROKEN: a rule's task reference is broken, so every report is refused, including one naming a listed task. UNAVAILABLE: the caller does not write the memory, or cannot read a task a rule names; nothing is listed."
  enum NodeValidationTaskSetState { READY NOT_CONFIGURED BROKEN UNAVAILABLE }
  "#3659 — one task a report may name, or one broken rule. A broken entry has every other field null."
  type NodeValidationTaskEntry {
    broken: Boolean!
    taskId: ID
    "The canonical node URN. A report may name this or taskId."
    taskRef: String
    "The task's current revision, the newest a report may name."
    revision: Int
  }
  type NodeValidationTaskSet {
    state: NodeValidationTaskSetState!
    tasks: [NodeValidationTaskEntry!]!
  }

  "#1591 — whether a node's approval still covers its current text (#1611: title, abstract and content under approval-hash v1; a metadata-only revision keeps it)."
  enum NodeApprovalState {
    "Approval is not applicable in an encrypted memory."
    NOT_APPLICABLE
    "Never approved."
    NOT_APPROVED
    "The approval covers the current text: it was recorded at the revision in NodeApproval.revision, which can be older than Node.revision when only metadata (tags, properties, role, description, alias, loc) changed since."
    APPROVED
    "Approved once, then the title, abstract or content changed (or the text no longer hashes to the approval, see verifyNode's TAMPERED)."
    SUPERSEDED
  }

  "#1591 — one recorded approval of a node revision."
  type NodeApproval {
    "The approved revision number (Node.revision at approval time)."
    revision: Int!
    "The approving user's public identifiers. Null when the approver was not a user (see approvedByInfo), and null when the node is in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedBy: NodeRevisionEditor
    "The approving principal when no user is known, e.g. app:<id>. Null when no such principal was recorded, and null when the node is in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedByInfo: String
    approvedAt: DateTime!
    "Approval hash v1 at approval time: 64 lowercase hex of SHA-256 over the canonical title/abstract/content serialization (src/lib/approvalHash.ts)."
    hash: String!
  }

  "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:03) — a signing request: open, then ends exactly once."
  enum SigningRequestState {
    OPEN
    "A signature was verified and recorded."
    COMPLETED
    "The eligible signer turned it down."
    DECLINED
    "Its lifetime passed (SIGNING_REQUEST_TTL_SECONDS, default 24h); endedAt is the deadline."
    EXPIRED
    "The node's title, abstract or content changed, or it entered an encrypted memory."
    STALE
    "The requester account withdrew it."
    WITHDRAWN
  }

  "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:04) — a signature's state, derived on every read. An invalid record is never a signature: it is counted in NodeSignatureStatus.integrityProblems instead."
  enum SignatureState {
    "Verifies, and the title/abstract/content has not changed since it was made."
    CURRENT
    "Verifies, but the content changed since; restoring the old text never makes it current again."
    EARLIER
    "Made by a first passkey still in its cooling-off window; never counts until the window ends normally."
    PENDING
    "Made by a first passkey revoked inside its window; never counts."
    CANCELLED
    "The node is in an encrypted memory, where signing does not apply."
    NOT_APPLICABLE
    "The node left an encrypted memory it carried this signature into; never counts again. (Derivation lands with E2.)"
    ENDED_ENCRYPTED_MEMORY
  }

  "#1632 — who asked for a signature. The requester account is userId, else appId (#10397)."
  type SigningRequester {
    userId: ID
    "Set only when an App key itself asked."
    appId: ID
    "The Worker whose session made the request, when one did."
    workerId: ID
    sessionId: ID
  }

  "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:03) — a request for a person to sign one node's content, pinned at creation."
  type SigningRequest {
    "128 bits of randomness."
    id: ID!
    nodeId: ID!
    nodeUrn: String
    "The revision pinned at creation."
    revision: Int!
    "The approval hash v1 of the pinned content (64 lowercase hex)."
    approvalHash: String!
    "The signature payload version the signer signs: amalit-signature-v3 (hrn:node:hadronmemory.com:specs:cor:dmo:130:01). The same version also verifies under the earlier prefix hadron-signature-v3; a row keeps the tag it was signed with, so one signed or requested before the change reports hadron-signature-v3. A request still open with a v1 pin when v3 deployed ended STALE."
    payloadVersion: String!
    "The effective state."
    state: SigningRequestState!
    "Null: any writer of the node's memory may sign."
    namedSigner: NodeRevisionEditor
    requestedBy: SigningRequester!
    createdAt: DateTime!
    expiresAt: DateTime!
    "Null while OPEN. EXPIRED ends at expiresAt; every other end at the moment it happened (DB clock)."
    endedAt: DateTime
    "The signature that completed it; null unless COMPLETED (and when the record does not verify)."
    signature: NodeSignature
    "The server-hosted ceremony page where the signer signs (hrn:node:hadronmemory.com:specs:cor:dmo:130:08): the server origin plus /signing/<id>, with no token. Copy it verbatim; never compose it. A person signs there with a passkey; no GraphQL or MCP call takes an assertion. An ended request's link only explains that it ended."
    ceremonyUrl: String!
  }

  "#1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:06, hrn:node:hadronmemory.com:specs:cor:dmo:130:07) — one signature on a node. Only the passkey's label is ever shown."
  type NodeSignature {
    id: ID!
    signer: NodeRevisionEditor
    passkeyLabel: String!
    "When the signer's passkey was revoked, if it was; the signature keeps its state."
    passkeyRevokedAt: DateTime
    "The revision it was made on."
    revision: Int!
    verifiedAt: DateTime!
    signingRequestId: ID!
    payloadVersion: String!
    state: SignatureState!
  }

  "#1632 — a node's signatures."
  type NodeSignatureStatus {
    "CURRENT if any signature is current, else the best of PENDING, EARLIER, CANCELLED; NOT_APPLICABLE on an encrypted node; null with no signatures."
    state: SignatureState
    "Current signers first, then newest first."
    signatures: [NodeSignature!]!
    "Records that fail re-verification: reported, never listed as signatures."
    integrityProblems: Int!
  }

  "#1591 — a node's approval state plus its latest approval."
  type NodeApprovalStatus {
    state: NodeApprovalState!
    "The latest approval on record; null when NOT_APPROVED or NOT_APPLICABLE."
    approval: NodeApproval
  }

  "#1591 — the tamper check's verdict."
  enum NodeIntegrityState {
    "The current revision is approved and its text still hashes to the approval."
    INTACT
    "Approved text no longer hashes to its approval: it changed outside the revision system."
    TAMPERED
    "Edited (a new revision) since the last approval. Not a tamper finding."
    SUPERSEDED
    "Never approved: nothing to verify against."
    NOT_APPROVED
  }

  "#1591 — one node's tamper check."
  type NodeIntegrityCheck {
    nodeId: ID!
    urn: String!
    loc: String!
    state: NodeIntegrityState!
    "The current revision."
    revision: Int!
    approvedRevision: Int
    "The approval hash on record."
    expectedHash: String
    "The approval hash recomputed from the current title/abstract/content."
    actualHash: String!
  }

  "#1591 — the tamper check over every live node of a memory."
  type MemoryIntegrityReport {
    checked: Int!
    intact: Int!
    tampered: Int!
    superseded: Int!
    notApproved: Int!
    "Every node that is not INTACT, ordered by loc."
    problems: [NodeIntegrityCheck!]!
  }

  "#1610, #5319 — public identity of a Worker, an Agent or a person (the owner of a ticker, the creator of a subscription): never the full object, whose own read gate this does not pass."
  type ActorRef {
    id: ID!
    name: String!
    "#5319 — the person's handle. Null for a Worker or an Agent, and for a person with no handle."
    handle: String
    "The canonical hrn:worker:/hrn:agent: URN, or hrn:user:<handle> for a person. Null when it cannot be composed, and for a person with no handle (such a person has no hrn:user: address)."
    urn: String
  }

  "hrn:node:hadronmemory.com:specs:cor:acl:070:01 — public identity of a Ticker's owner or a subscription's creator. Same as ActorRef, except that a person's name is null unless the reader is that person, a platform admin or someone who shares an organization with them; the id, handle and urn are always returned."
  type TickerActorRef {
    id: ID!
    "A person's name, or null when the reader may not see it: the handle is not put in its place. When the reader may see it but it is unset, the handle is returned. A Worker's name is never withheld."
    name: String
    "The person's handle. Null for a Worker, and for a person with no handle."
    handle: String
    "The canonical hrn:worker: URN, or hrn:user:<handle> for a person. Null when it cannot be composed, and for a person with no handle."
    urn: String
  }

  "#1606 — a comment thread's state (hrn:node:hadronmemory.com:specs:cor:dmo:110:05). Top-level comments only."
  enum CommentThreadState {
    OPEN
    RESOLVED
  }

  "#1606 — who a comment is from (hrn:node:hadronmemory.com:specs:cor:dmo:110:03)."
  enum CommentAuthorKind {
    "A named worker wrote it; the user who bound the session is provenance only."
    WORKER
    "A user wrote it directly."
    USER
    "An unnamed agent wrote it on a user's behalf (a token or a run)."
    USER_AGENT
    "An App key with no user."
    APP
  }

  "#1606 — a public projection of a comment's author, resolver or provenance user. Never the full User/Worker/Agent/App object (#552)."
  type CommentActorRef {
    id: ID!
    name: String
    "Users only."
    handle: String
    "The canonical URN, when it can be composed. A worker, an agent or an App: its own. A person: the user URN built from the handle this ref returns, whether or not the caller may see the name; null for a handle that cannot form one, for an erased person and for an account emptied by a merge."
    urn: String
  }

  "#1606 — a comment's author. Exactly the refs its kind names are set."
  type CommentAuthor {
    kind: CommentAuthorKind!
    "WORKER."
    worker: CommentActorRef
    "USER and USER_AGENT."
    user: CommentActorRef
    "USER_AGENT only."
    agent: CommentActorRef
    "APP."
    app: CommentActorRef
  }

  "#1606 — the node a comment concerns. Same memory as the comment, so the same read gate."
  type CommentTargetRef {
    id: ID!
    urn: String!
    name: String!
    nodeType: String!
    "The target's current revision (Node.revision)."
    revSeq: Int!
  }

  """
  #1606 — feedback about a node (hrn:node:hadronmemory.com:specs:cor:dmo:110). A comment is a node of type
  \`comment\` in its target's memory, readable by exactly who can read that
  memory. It is never part of its target's content, never approved,
  and never authoritative.
  """
  type Comment {
    id: ID!
    urn: String!
    "The portal page of the comment node; null when FRONTEND_URL is unset."
    portalUrl: String
    target: CommentTargetRef!
    "Null for a top-level comment; else the thread's top-level comment."
    threadRootId: ID
    isTopLevel: Boolean!
    "The target revision the thread was written against (replies inherit their thread's)."
    anchorRevision: Int!
    "The target fingerprint at anchorRevision: 64 lowercase hex, or null for encrypted targets (hrn:node:hadronmemory.com:specs:cor:dmo:110:01)."
    anchorApprovalHash: String
    "anchorRevision equals the target's current revision. When false, show the comment as about an older revision (hrn:node:hadronmemory.com:specs:cor:dmo:110:01)."
    anchorIsCurrent: Boolean!
    "Null when deleted."
    quote: String
    "Null when deleted: the stub shows the state, not the text."
    body: String
    "Top-level only; null for a reply."
    state: CommentThreadState
    "#1721 — deleted with deleteComment. A deleted comment is shown only as a stub with no text, kept while it has live replies (hrn:node:hadronmemory.com:specs:cor:dmo:110:05)."
    deleted: Boolean!
    deletedAt: DateTime
    "Who deleted it: its author, or a memory manager."
    deletedBy: CommentActorRef
    resolvedAt: DateTime
    resolvedBy: CommentActorRef
    author: CommentAuthor!
    "Whether the caller is this comment's author (the edit and delete right). Computed with the same author key the server enforces."
    viewerIsAuthor: Boolean!
    "Worker comments only: the user who bound the worker session, shown as provenance, never as author. Null for other comments, and for callers who cannot write the memory."
    provenanceUser: CommentActorRef
    createdAt: DateTime!
    "When the comment row last changed: an edit, or a delete that leaves a stub. Resolve and reopen never change it. To show a comment as edited, use editedAt."
    updatedAt: DateTime
    "When the body or quote was last edited; null when it never was. Only an edit sets it (hrn:node:hadronmemory.com:specs:cor:dmo:110:12)."
    editedAt: DateTime
    "Who last edited the body or quote; null when it never was."
    editedBy: CommentActorRef
    "The comment's write counter. Pass it as expectedRevision to edit, delete, resolve or reopen. A comment keeps no revision history, so there are no earlier revisions to read."
    revSeq: Int!
  }

  type CommentThread {
    root: Comment!
    "Oldest first; at most the first 200."
    replies: [Comment!]!
    "Every live reply, including any beyond the returned 200."
    replyCount: Int!
    """
    #9342 (hrn:node:hadronmemory.com:specs:cor:api:120:04): one page of this thread's replies, oldest first (then by id),
    read to the last reply. 'total' equals replyCount. limit defaults to 20 (0 counts only, over 200 is served as 200); offset
    defaults to 0. The first 200 rows equal replies. A caller who may not read the thread's target gets an empty page with
    total 0.
    """
    repliesPage(limit: Int, offset: Int): CommentRepliesPage!
  }

  type CommentThreadPage {
    "Newest thread first."
    items: [CommentThread!]!
    total: Int!
  }

  "#1606 — the trust cue (hrn:node:hadronmemory.com:specs:cor:dmo:110:07). Counts live threads; zeros on a memory that cannot hold comments."
  type CommentSummary {
    "Earliest creation time of a live open root comment, or null. Replies, edits and reopen times do not move it. Null on synthetic inherited/install summaries. Proposed addition built on the #3494 gate (hrn:node:hadronmemory.com:specs:cor:api:090:02)."
    oldestOpenThreadAt: DateTime
    openThreads: Int!
    resolvedThreads: Int!
    "Every live comment, top-level and replies, deleted stubs included."
    comments: Int!
    "The caller's own open, live top-level thread on this node, if any: one per author (hrn:node:hadronmemory.com:specs:cor:dmo:110:05)."
    viewerOpenThreadId: ID
  }

  "#1607 — a node with open feedback, reported as a WARNING by approval reports, never a blocker (hrn:node:hadronmemory.com:specs:cor:dmo:110:07)."
  type UnresolvedFeedback {
    nodeId: ID!
    urn: String!
    loc: String!
    openThreads: Int!
  }

  "#2517 — one edge a hard delete removed from this node (hrn:node:hadronmemory.com:specs:cor:dmo:010:04). The deleted target's address (targetLoc) and the removed edge's loc, which is derived from it, are shown only when you can read the memory the target lived in. Entries are gated per entry by the memory the source was in when the edge was removed. A derived include edge is not recorded."
  type NodeEdgeRemoval {
    id: ID!
    "The removed edge's loc; null when the deleted target's memory is not one you can read (the loc is derived from the target's address)."
    edgeLoc: String
    edgeName: String
    "Stable id of the deleted target; the row itself is gone."
    targetId: ID!
    "The deleted target's loc; null when its memory is not one you can read (a cross-memory edge)."
    targetLoc: String
    "TARGET_HARD_DELETED: the edge's target was hard-deleted."
    reason: String!
    "Who deleted: the same user, app or client id a soft delete stamps as deletedBy; null when unattributed."
    removedBy: String
    createdAt: DateTime!
  }

  type NodeRevision {
    id: ID!
    "#1610 — the Worker behind the edit this snapshot records, beside editedBy (the user)."
    editedByWorker: ActorRef
    "#1610 — the Agent behind the edit this snapshot records."
    editedByAgent: ActorRef
    "#1326 — attribution of the content captured before the next edit."
    authorship: NodeAuthorship
    "#6360 — the claim recorded when this snapshot was taken, that is, the claim of the edit that replaced this revision, not of the write that authored its content. Null when it named nothing."
    updatedUsing: NodeUpdatedUsing
    "#1326 — advisory validation at this historical revision."
    contentValidation: NodeContentValidationStatus!
    "Computed end-anchored URN hrn:noderev:<root>:<mem>:<loc...>:<rev> (#696). Null for legacy rows without a revNo, and for multi-segment per-user memories the flat shape cannot express."
    urn: String
    "Per-node monotonic revision number (#696). Null on legacy rows predating the counter (backfilled by the migration)."
    revNo: Int
    nodeId: String!
    loc: String!
    name: String!
    alias: String
    description: String
    "Paragraph summary at capture (spec 031)."
    abstract: String
    content: String
    tags: [String!]!
    """
    #620: full curated-subset snapshot fields. Null on LEGACY rows
    captured before the columns existed (nodeType doubles as the legacy
    sentinel — it is non-null on every post-#620 snapshot).
    """
    nodeType: String
    isLink: Boolean
    properties: JSON
    data: JSON
    seq: Int
    isRunnable: Boolean
    "#1201 — Node.role at capture time. In the curated subset because CLEARING a governed role is the escalation #1202 exists for: a history that cannot show the role cannot show the un-governing."
    role: String
    llmModel: String
    aiAgent: String
    "The editing User id, when a user is known (#620). Use editedByUser for resolution."
    editedBy: String
    """
    What is known about the editor when no User id is available (#620):
    'github:<login>' / 'email:<addr>' / 'user:<id>' identity strings, or
    'app:<App.id>' for App-key principals. (Legacy free-form #88 reasons /
    commit messages that squatted in editedBy were migrated to revLabel.)
    """
    editedByInfo: String
    """
    The editor resolved to a user (handle + URN) — from editedBy as a User id,
    the createdBy fallback (#619), or an identity-string form of editedByInfo
    ('github:<login>' resolves via the user's linked GitHub username). Null when
    nothing resolves — the portal falls back to the raw strings. Public
    identifiers only (#617).
    """
    editedByUser: NodeRevisionEditor
    "User-settable label for this revision (#620, 500-char cap) — set via updateNodeRevision; also captures the 'reason' supplied with the edit that took this snapshot (legacy reasons were migrated here)."
    revLabel: String
    """
    Which node fields the edit that took this snapshot changed, e.g.
    ["abstract","tags"] (#620). The snapshot is the PRE-edit state, so this
    describes the delta between this snapshot and the state that replaced it.
    Empty for legacy rows.
    """
    changes: [String!]!
    "User id recorded by per-node approval for this revision. Null when no user approval was recorded, and null when the revision was captured in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedBy: String
    "approvedBy resolved to public identifiers (handle + URN), like editedByUser. Null when approvedBy resolves to no user, and null when the revision was captured in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedByUser: NodeRevisionEditor
    "#1591 — the approving principal when no user is known, e.g. app:<id>. Null when no such principal was recorded, and null when the revision was captured in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedByInfo: String
    "#1591, #5481 — when the approval this revision carries was recorded; null when it carries none, and null when the revision was captured in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10). A revision carries the approval recorded at it, and so does each later revision that left the title, abstract and content unchanged (revisionApproval.recordedAtRevision names the revision it was recorded at)."
    approvedAt: DateTime
    "#1591 — approval hash v1 recorded when this revision was approved. Null when none was recorded, and null when the revision was captured in an encrypted memory, where the approval record is not returned (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvalHash: String
    "#1838, #5481 — is THIS revision approved (for pinning and for serving)? Not whether the node is approved now (that is Node.approvalStatus). A revision is approved only when an approval is recorded at it: the revision the approval was made at, and each later revision that left the title, abstract and content unchanged, which keeps the approval in force (hrn:node:hadronmemory.com:specs:cor:dmo:120:04). A revision whose text only equals a text approved at another revision is not approved."
    revisionApproval: RevisionApproval!
    createdAt: DateTime!
  }

  "#1838, #5481 — whether one revision is approved, and by which recorded approval."
  type RevisionApproval {
    "NOT_APPLICABLE inside an encrypted memory; APPROVED or NOT_APPROVED otherwise (never SUPERSEDED: that is about the live text)."
    state: NodeApprovalState!
    approved: Boolean!
    "The revision the approval was recorded at. Lower than this revision when the revisions in between changed only metadata (tags, role, location and the like), never the title, abstract or content."
    recordedAtRevision: Int
    "Null unless state is APPROVED; state is NOT_APPLICABLE, and the approval record is not returned, when the revision was captured in, or the node is now in, an encrypted memory (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedBy: String
    "Null unless state is APPROVED; state is NOT_APPLICABLE, and the approval record is not returned, when the revision was captured in, or the node is now in, an encrypted memory (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedByInfo: String
    "Null unless state is APPROVED; state is NOT_APPLICABLE, and the approval record is not returned, when the revision was captured in, or the node is now in, an encrypted memory (hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)."
    approvedAt: DateTime
  }

  """
  023-app-shape US3: role on a MemoryShare row. Asymmetric grant
  for personal-class memory.
  - reader: read access only.
  - writer: read + write (the grantee can add/edit/delete nodes
    within the memory).
  """
  enum MemoryShareRole {
    reader
    writer
  }

  """
  023-app-shape US3: asymmetric cross-user grant on a personal-class
  Memory. The principal (memory.userId) grants a grantee read/write
  access. Used for per-pairing isolation patterns (e.g., Alice's
  personal Memory paired-with-Mentor-A is distinct from her
  paired-with-Mentor-B Memory, each with its own MemoryShare).
  """
  type MemoryShare {
    """
    #2509: this memory's record, exactly as Query.memory answers it to the
    caller, or null when the caller may not read that record (or it is
    deleted). Seeing this share does not grant its memory's record, so use
    memoryId for the address.
    """
    memory: Memory
    """
    The User who was granted access.
    """
    grantee: User!
    """
    The principal of the Memory (Memory.userId). Per spec 023 FR-019
    this is always the principal, even when an App backend made the
    API call on the principal's behalf — that actor is recorded in
    createdBy instead.
    """
    grantor: User!
    role: MemoryShareRole!
    """
    #6561 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08): when the share ends, or null when it never does. From this instant
    the grantee reads and writes nothing through it, on every surface, judged at read time on the database clock. The row stays:
    the owner still lists it (see ended), and may renew it with a new end time, clear it, or delete the share.
    """
    endsAt: DateTime
    """
    #6561: true once endsAt has passed on the database clock, so the owner's list can mark the share as ended. Only the owner
    reads a share that has ended: the grantee's Memory.myShare is null from then on, as after a revoke.
    """
    ended: Boolean!
    createdAt: DateTime!
    """
    The API actor who created the row. Distinct from grantor when an
    App backend creates the share on the principal's behalf.
    """
    createdBy: String
    updatedAt: DateTime
    updatedBy: String
  }

  type CreateMemorySharePayload {
    memoryShare: MemoryShare!
  }

  type UpdateMemoryShareRolePayload {
    memoryShare: MemoryShare!
  }

  """
  Return shape for deleteMemoryShare. Both fields are RESOLVED primary
  keys, so a caller who passed a URN / email / handle can correlate the
  deletion. granteeId is the caller themselves on the self-removal path.
  """
  type DeleteMemorySharePayload {
    memoryId: ID!
    granteeId: ID!
  }

  """
  023-app-shape US4: role on a MemoryMember row. Symmetric team
  membership for group-class memory.
  - reader: read access.
  - writer: read + write (the member can add/edit/delete nodes
    within the memory).
  - owner: read + write + management — add/remove other members,
    change roles, delete the Memory itself. Subject to the
    last-owner protection rule (FR-038): the platform refuses
    to remove or demote the sole remaining owner; the path to
    fully empty a group memory is to delete it.
  """
  enum MemoryMemberRole {
    reader
    writer
    owner
  }

  """
  023-app-shape US4: symmetric team-membership row for group-class
  memory. The "Company Brain" model — multiple users collaboratively
  read/write a shared memory, governance by role, no single owner
  on the Memory itself.
  """
  type MemoryMember {
    """
    #2509: this memory's record, exactly as Query.memory answers it to the
    caller, or null when the caller may not read that record (or it is
    deleted). Seeing this membership does not grant its memory's record, so use
    memoryId for the address.
    """
    memory: Memory
    user: User!
    role: MemoryMemberRole!
    createdAt: DateTime!
    createdBy: String
    updatedAt: DateTime
    updatedBy: String
  }

  type AddMemoryMemberPayload {
    memoryMember: MemoryMember!
  }

  type UpdateMemoryMemberRolePayload {
    memoryMember: MemoryMember!
  }

  type RemoveMemoryMemberPayload {
    memoryId: ID!
    userId: ID!
  }

  enum MemoryClass {
    system
    app
    knowledge
    personal
    """
    023-app-shape US4: team-shared memory with symmetric membership.
    Governed by a list of MemoryMember rows (each with reader/writer/
    owner role) — no single owner field on Memory. Closes the
    Company Brain gap that wasn't covered by the four legacy classes.
    """
    group
    """
    Single-owner, owner-only memory — no MemoryShare path (not
    shareable), no ADMIN/OWNER bypass. Spec 034 (hadron-server #242)
    made it user-creatable via createMemory: free-standing (no
    app/agent) or app-scoped. May opt into encrypt-at-rest
    (the private CLASS marks it; visibility is NULL), but the encryption
    implementation itself is a deferred follow-up — do NOT rely on
    at-rest encryption for secret material yet.
    """
    private
  }

  extend type Organization {
    memories: [Memory!]!
    subscriptions: [MemorySubscription!]!
    """
    One page of memories: exactly the rows memories lists, in its order (name, then id), with 'total' the length of that
    whole list. ${PAGE_ARGS_TEXT} Never changes what memories answers.
    """
    memoriesPage(limit: Int, offset: Int): OrganizationMemoriesPage!
    """
    One page of subscriptions: exactly the rows subscriptions lists, in its order (createdAt, then id), with 'total' the
    length of that whole list. ${PAGE_ARGS_TEXT} Never changes what subscriptions answers.
    """
    subscriptionsPage(limit: Int, offset: Int): OrganizationSubscriptionsPage!
  }

  "One page of Organization.memories. 'total' is the whole list memories answers; 'hasMore' is whether rows remain past this page."
  type OrganizationMemoriesPage {
    items: [Memory!]!
    total: Int!
    hasMore: Boolean!
  }

  "One page of Organization.subscriptions. 'total' is the whole list subscriptions answers; 'hasMore' is whether rows remain past this page."
  type OrganizationSubscriptionsPage {
    items: [MemorySubscription!]!
    total: Int!
    hasMore: Boolean!
  }

  "One page of Memory.subscriptions. 'total' is the whole list subscriptions answers; 'hasMore' is whether rows remain past this page."
  type MemorySubscriptionsPage {
    items: [MemorySubscription!]!
    total: Int!
    hasMore: Boolean!
  }

  "One page of Memory.shares. 'total' is the whole list shares answers; 'hasMore' is whether rows remain past this page."
  type MemorySharesPage {
    items: [MemoryShare!]!
    total: Int!
    hasMore: Boolean!
  }


  """
  033-rag-vector-retrieval: what a memory's vector index is built from.
  """
  enum EmbeddingSource {
    abstract
    contentChunks
    both
  }

  enum MemoryTransferHandling {
    CARRY
    REFUSE
    REMOVE
    CREATE
  }

  type MemoryTransferDependent {
    kind: String!
    count: Int!
    handling: MemoryTransferHandling!
  }

  type MemoryTransferBlocker {
    code: String!
    message: String!
  }

  type MemoryOwnerTransferPreview {
    memoryId: ID!
    oldUrn: String!
    newUrn: String!
    fromOwner: ID!
    toOwner: ID!
    currentClass: MemoryClass!
    targetClass: MemoryClass!
    dependents: [MemoryTransferDependent!]!
    blockers: [MemoryTransferBlocker!]!
    canApply: Boolean!
    applied: Boolean!
  }

  """
  An Amalit memory (git repo + branch settings).
  """
  type Memory {
    "#5688: Whether the deleteMemory authorization admits this caller, including the system-memory refusal. Question records can still prevent deletion (a memory's Channels are deleted with it, #8892). Null if the Memory is unreadable or evaluation fails."
    canDelete: Boolean
    id: ID!
    organizationId: String
    "The user id of the person who owns this memory, its tenant owner (an opaque id, no profile). Null when an organization owns it, and also when the caller may not read this memory. Not Memory.userId, which is only the strict owner of a personal or private memory: the two differ on a person-owned memory of another class."
    ownerUserId: ID
    "The owning Organization when the caller may read that Organization; a Memory read alone does not grant it."
    organization: Organization
    """
    The memory's URN, grammar v2 (cor:urn:010:01): hrn:mem:<root>:<slug...>,
    emitted by safeCanonicalUrn/emitEntityUrnV2 from the stored urn — so a v1
    double-colon chain, a legacy single-colon row and an already-v2 row all read
    back identically here. <slug...> is one atom for a migrated memory but still
    several for a compound pre-Stage-3 per-user one (<root>:<agent>:app-user:<id>).

    The STORED column is the bare form (<root>:<slug>, no scheme prefix — the
    chk_memory_urn_not_prefixed guardrail rejects writing a rendered one); this
    field is the rendered view of it. When emission throws, the stored value is
    served raw and logged, so a bare, unprefixed value is a possible read.
    """
    urn: String!
    """
    #2309 — the portal link that opens this Memory: <FRONTEND_URL>/app/u/<the urn field above>, built from the SAME
    rendered urn the field returns, so the two cannot diverge. It reads nothing of its own: it derives from a value the
    caller already sees, so a caller who cannot read the Memory never reaches it. NULL when the deployment has no portal
    origin (FRONTEND_URL unset or malformed), when the urn cannot be rendered (emission threw and the raw stored value
    was served, which is not a canonical link), or when the urn holds a character a link cannot carry. Never a
    guessed host.
    """
    portalUrl: String
    name: String!
    shortDescription: String
    description: String
    """
    Free-form structured metadata bag (client-defined JSON, no server-side
    semantics). Null when unset. Settable via createMemory / updateMemory.
    """
    data: JSON
    "#725 — opt-in per-memory property schema (declared collections + typed fields). NULL = unstructured. Authored via updateMemory; well-formedness validated server-side."
    schema: JSON
    tags: [String!]!
    license: String
    category0: String
    category1: String
    category2: String
    iconUrl: String
    heroUrl: String
    homeUrl: String
    source: String
    readBranch: String
    writeBranch: String
    """
    035-visibility-enum-cleanup: nullable — set only for knowledge/group.
    """
    visibility: MemoryVisibility
    "cor:acl:080:04 — opt-in marketplace catalogue flag (advertisement, not access)."
    listedOnMarketplace: Boolean!
    """
    Which memory typology this row belongs to. See MemoryClass for the
    members — deliberately not restated here, because the count is what
    went stale: this said "four-way" from 005-agent-subscription until
    #1232, long after \`group\` (023) and \`private\` made it six.
    """
    class: MemoryClass!
    """
    #766 — derived shareability signal: true iff this memory can be shared
    with an individual user via MemoryShare, i.e. class = 'personal'
    (spec 023 FR-018) and, since #6909, not encrypted (an encrypted memory
    is not shared yet, hrn:node:hadronmemory.com:specs:cor:sec:040:02). Lets the CLI and portal surface or gate the share
    action before a createMemoryShare attempt rather than discovering
    InvalidMemoryClassForShareError at execution time.
    """
    shareable: Boolean!
    """
    006-asset-upload-redesign: per-memory upload-acceptance gate.
    Default true for app/knowledge/personal-class memories; false for
    system-class. Org admins or memory owners can flip via the
    setMemoryAcceptsUploads mutation (added in v2 story phases).
    """
    acceptsUploads: Boolean!
    """
    The strict user owner, for BOTH \`personal\` and \`private\` classes —
    the DB invariant is \`class IN ('personal','private') ⇔ user_id IS NOT
    NULL\`, so a private memory has one too. Resolves to null for every
    other class, and also when the caller is not the memory owner / not
    ADMIN/OWNER of the memory's org.
    """
    userId: ID
    isEncrypted: Boolean!
    # 033-rag-vector-retrieval: per-memory vector-index config.
    vectorIndexEnabled: Boolean!
    embeddingSource: EmbeddingSource!
    """
    #358: this memory's vector-index health (counts of its nodes indexed, waiting and failed, and the last failure).
    Null for anyone who may not manage the memory, whatever its indexing state.
    """
    vectorIndex: MemoryVectorIndex
    """
    #9155 (hrn:node:hadronmemory.com:specs:cor:dmo:060:01): whether authored remote images in this memory's content are shown as images or as the text
    written. \`enabled\` is the value in effect; \`isSet\` is whether anyone set it (false means the class default is in
    effect: on only for a private memory with no App and no Agent, off for every other class). Readable wherever the
    memory's content is readable; carries no secret. A surface that cannot read it shows images as the text written.
    """
    authoredRemoteImages: MemoryRemoteImages
    """
    Spec 033 US2 — chunk-window size in tokens (~4 chars/token). Null = platform default (512).
    Applies when embeddingSource includes content chunks.
    """
    chunkTokens: Int
    """
    Spec 033 US2 — overlap between consecutive chunks in tokens. Null = platform default (64).
    Must be < chunkTokens.
    """
    chunkOverlap: Int
    """
    Spec 033 US2 — force the fixed-size chunking strategy, bypassing the
    structure-aware default. Useful when the content's heading structure
    is unreliable (e.g. transcripts, machine-generated reports).
    """
    forceFixedSize: Boolean!
    """
    #621 — cap on how many NodeRevision rows are kept per node in this memory.
    On each new revision the oldest overflow is pruned. Default 10; minimum 1.
    This is the value the memory asks for; the platform may keep fewer (effectiveMaxRevCount).
    """
    maxRevCount: Int!
    """
    #5431 (hrn:node:hadronmemory.com:specs:cor:dmo:060:04) — the number of revisions per node pruning keeps:
    maxRevCount, or the platform's own cap where that is lower (10 unless the deployment sets another number). A node
    holding more is trimmed on its next write. Signed revisions, approved ones and a compiled prompt an open session
    or run was served are kept beyond it, and a question's history is never pruned.
    """
    effectiveMaxRevCount: Int!
    """
    #606 — whether the CALLER may write to this memory: true exactly when a write to it would be allowed for the request's own principal
    (user, App key or run): not refused by the memory write gate, and never true in a read-only impersonation session,
    where every mutation is refused. It says nothing about
    other users, and a Memory is only reachable here when the caller may already read it. Lets a write-target
    picker filter without one effectiveAccess call per memory (the server still runs the gate once per distinct
    memory per request). Null means the answer could not be determined (an unexpected failure, logged
    server-side), never "cannot write"; it is nullable so one failing memory cannot null a whole list.
    """
    canWrite: Boolean
    """
    Spec 033 FR-026 — timestamp at which the memory owner accepted the
    encrypted-memory vector disclosure (plaintext vectors; the passage text is
    not stored for an encrypted memory, #5094). Set when the caller
    passes acknowledgeVectorInversionRisk: true on updateMemory for an
    isEncrypted: true memory enabling vectorIndexEnabled for the first
    time. The portal surfaces this readback so the user can confirm
    when they accepted the tradeoff (the disclosure text is the
    FR_026_DISCLOSURE constant in src/lib/entityRef/errors.ts).
    Survives a revoke + re-enable cycle (never cleared). Null for
    unencrypted memories and for encrypted memories where the index
    was never enabled.
    """
    vectorIndexEncryptedAckAt: DateTime
    userMemoryOfAgentId: String
    anonymousExpiresAt: DateTime
    """
    The App this memory is scoped to. Required for app-class memories.
    A system-class Agent definition has no App; a system-class INSTALL MEMORY
    has an App and isInstallMemory=true, including after its Agent link is
    detached. Other classes (knowledge, group, personal, private) may be
    App-scoped or free-standing. Enforced by chk_memory_class_app_id.
    """
    appId: ID
    syncStatus: SyncStatus!
    syncError: String
    "Versioned JSON outcome of the last sync (v1, or v2 when an attestation-refused entry requires it): partial, failed or unknown. Invalid-loc skips may add invalidSources with a count, up to 50 ordinal/code items and an omitted count; the outcome remains unknown and no source path or file ID is exposed. Null after a completed clean sync; consult lastSyncedAt/syncStatus for a never-synced memory. Same Memory-record read gate applies. Git sync: hrn:node:hadronmemory.com:specs:cor:int:010:01."
    lastSyncReport: String
    pendingEdgeCount: Int!
    lastSyncedAt: DateTime
    createdAt: DateTime!
    updatedAt: DateTime!
    subscriptions: [MemorySubscription!]!
    """
    One page of subscriptions: exactly the rows subscriptions lists, in its order (createdAt, then id), with 'total' the
    length of that whole list. ${PAGE_ARGS_TEXT} Never changes what subscriptions answers.
    """
    subscriptionsPage(limit: Int, offset: Int): MemorySubscriptionsPage!
    """
    023-app-shape US3: cross-user grants on this memory. Non-empty
    only when class = personal (FR-018). Includes grantee + role for
    each row. Visible only to the memory's strict owner (memory.userId),
    acting as themselves: no org-admin read, no platform-admin read,
    no read under impersonation. Every other caller gets an empty list;
    an empty list does not mean the memory is unshared. A grantee reads
    their own row through myShare.
    Strict ownership: hrn:node:hadronmemory.com:specs:cor:acl:010:02.
    """
    shares: [MemoryShare!]!
    """
    One page of shares: exactly the rows shares lists, in its order (createdAt, then grantee id), with 'total' the
    length of that whole list. Only the strict owner gets rows; everyone else gets an empty page with total 0, as shares
    is empty for them. ${PAGE_ARGS_TEXT} Never changes what shares answers.
    """
    sharesPage(limit: Int, offset: Int): MemorySharesPage!
    """
    True only when the caller is the strict owner of this personal memory (the same rule \`shares\` applies); false for everyone else, including impersonation and platform admins. Answers whether the caller may read the share list; do not use it to offer share changes.
    """
    canSeeShares: Boolean!
    """
    The caller's OWN share of this memory (they are the grantee), or
    null. Grantee-readable — unlike shares (strict owner only),
    this returns at most the single MemoryShare row keyed
    (memoryId, callerId), so it never leaks co-grantees. null for a
    non-grantee or an App-key caller. Lets the portal render
    Shared-by-@grantor + the role on each shared-with-me row.
    """
    myShare: MemoryShare
    """
    023-app-shape US4: team membership rows on this memory. Non-empty
    only when class = group (FR-027). Visible to any current member
    (any role) and to ADMIN/OWNER of the memory's owning org.
    """
    members: [MemoryMember!]!
    """
    #1325 — this memory's config: its node-role rules. Null for anyone who does
    not MANAGE the memory (the strict owner of a personal/private memory; else
    its user owner or an org ADMIN/OWNER), however the Memory was reached. A
    memory with no rules yet reads as the empty config (id null, no rules).
    """
    config: MemoryConfig
  }

  """#9155: a memory's switch for authored remote images: the value in effect, and whether anyone set it."""
  type MemoryRemoteImages {
    enabled: Boolean!
    isSet: Boolean!
  }

  """
  #358: a memory's vector-index health. The three counts are disjoint (a node is counted once, failed before waiting
  before indexed) and leave out soft-deleted nodes; waiting and indexed also leave out nodes that are never embedded.
  A memory that is not indexed reads as zeros.
  """
  type MemoryVectorIndex {
    "Nodes with a stored vector that are neither failed nor waiting (a node with some passages omitted counts)."
    indexed: Int!
    "Nodes queued for embedding: embeddingPendingAt set and not failed."
    waiting: Int!
    "Nodes with embeddingFailedAt set, including one that will retry. Equals the EMBED_FAILED findings of validateMemory."
    failed: Int!
    "A code for the most recent failure: timeout, http-4xx, http-5xx, dimension-mismatch, encrypted-no-plaintext, bad-response or unknown. Never the stored error text. Null when nothing has failed."
    lastError: String
    "When the most recent failure happened."
    lastErrorAt: DateTime
  }

  """
  #1325 — a memory's config: exactly one per memory, holding its node-role
  rules (one per role or declared sub-role). Read and changed only by the
  memory's managers. Materialized by the first rule write; before that it reads
  as empty, with a null id.
  """
  type MemoryConfig {
    "Null until the first rule is written."
    id: ID
    memoryId: ID!
    "Role-ascending."
    rules: [NodeRoleRule!]!
    "#3426 — org-default rules skipped when this memory was created (a reference deleted, unreadable to the organization or not a task). Managers only, like the config. Proposed addition to hrn:node:hadronmemory.com:specs:cor:api:290."
    defaultSkips: [MemoryConfigDefaultSkip!]!
    createdAt: DateTime
    createdBy: ID
    updatedAt: DateTime
    updatedBy: ID
  }

  """
  #1331 — who may write a node whose role this rule governs, ON TOP OF memory write access (never instead of it).
  A write is judged against the role the node has BEFORE it and the role it has AFTER, so creating, editing, changing or clearing a role all need the level.
  """
  enum NodeRoleWriters {
    "Anyone who may write the memory. Grants no new access."
    ALL
    """
    #1333 — the owning party: the owning user, the owning organization's contributors, ADMINs and OWNERs, a platform admin, and an App that CARRIES an Agent of the owner. That last condition is a relationship read on live rows at write time, not a recorded publisher: the App is active (not uninstalled, not deleted) and has an installed Agent that is not deleted and belongs to the owning organization (or, for a user-owned memory, to the owning user). The App may be owned by another organization, and any one such Agent is enough. The App still needs write access to the memory, which the owner controls. A share grantee, a subscriber organization and an App that only carries other organizations' Agents are not in it. A headless run is judged as its App, never as the user who triggered it. ROLE_WRITER_LEVEL_REQUIRED otherwise. Never read as ALL.
    hrn:node:hadronmemory.com:specs:cor:acl:010:03
    """
    OWNER
    "The owning organization's ADMINs and OWNERs, and the owning user (ROLE_WRITER_LEVEL_REQUIRED otherwise)."
    ADMIN
  }

  enum ContentValidator {
    AGENT
    PLATFORM
  }

  """
  #1325 — the state of one rule reference, next to its URN and id. NONE: not
  configured. OK: the node is live and you can read it; its id is given, and
  its URN too unless the node's memory has a legacy URN that cannot address it
  (#697), when the URN is null and the id is the ref to use. BROKEN: configured,
  but its node or memory is gone, so operations relying on a procedural rule
  are refused until a manager repoints it (fail-closed). Missing description
  documentation instead reports NONE through descriptionNodeState. UNREADABLE: the node exists but you may
  not read it, so its URN and id are withheld.
  """
  enum NodeRoleRuleRefState {
    NONE
    OK
    BROKEN
    UNREADABLE
  }

  """
  #1325 — one node-role rule. Task and description references are stored by
  node id (they survive moves) and returned as a URN and an id, each with its
  state. Both are given only when the state is OK; see NodeRoleRuleRefState.
  """
  type NodeRoleRule {
    "The rule's id — its ref for updateNodeRoleRule / deleteNodeRoleRule (a rule has no URN)."
    id: ID!
    "The dotted role or sub-role this rule governs, unique within the config."
    role: String!
    authorTask: String
    authorTaskId: ID
    authorTaskState: NodeRoleRuleRefState!
    validationTask: String
    validationTaskId: ID
    validationTaskState: NodeRoleRuleRefState!
    "Documentation, not procedure: a deleted description node reads as NONE, never BROKEN."
    descriptionNode: String
    descriptionNodeId: ID
    descriptionNodeState: NodeRoleRuleRefState!
    "On a parent role: refuse its undeclared sub-roles instead of falling back to it."
    strictSubRoles: Boolean!
    writers: NodeRoleWriters!
    validateBy: ContentValidator
    enabled: Boolean!
    "Set by applying a required template (#1334). A locked rule refuses every ordinary edit and delete (RULE_LOCKED); unlockNodeRoleRule is the deliberate step."
    locked: Boolean!
    "The template this rule was copied from, if any (provenance only; no live link). Null unless the caller may manage the template's owner, as memoryConfigTemplate would show it."
    sourceTemplateId: ID
    "The template, answered as memoryConfigTemplate answers it: null unless the caller may manage the template's owner, or when it is not there. A deleted template is shown, with deleted: true, to such a caller. An impersonated session gets null."
    sourceTemplate: NodeRoleRuleSourceTemplate
    "Optimistic-concurrency token: pass it as expectedRevision to update or delete."
    revision: Int!
    createdAt: DateTime!
    createdBy: ID
    updatedAt: DateTime
    updatedBy: ID
  }

  type NodeRoleRuleSourceTemplate {
    id: ID!
    name: String!
    "The template has been deleted; the rule keeps its copy."
    deleted: Boolean!
  }

  """
  #3426 — one org-default rule skipped at memory creation. Stores no task URN and no state: \`ref\` and \`refState\` are the
  template rule's reference as the CALLING manager sees it now. Null/BROKEN once the template or rule is gone.
  """
  type MemoryConfigDefaultSkip {
    role: String!
    "authorTask, validationTask or descriptionNode."
    field: String!
    "REFERENCE_UNAVAILABLE: deleted, unreadable to the organization, or not a task."
    reason: String!
    "The template, answered as memoryConfigTemplate answers it: null unless the caller may manage the template's owner, or when it is not there. A deleted template is shown, with deleted: true, to such a caller. An impersonated session gets null."
    sourceTemplate: NodeRoleRuleSourceTemplate
    ref: String
    refState: NodeRoleRuleRefState!
    createdAt: DateTime!
  }

  "#1325 — a non-fatal finding about a saved rule. Never changes the mutation's success. Today the only code is TASK_LESS_VISIBLE (#1327): a task the saver can read that some reader of the memory may not; taskUrn and taskState are the saver's own reference projection, so a task the saver cannot read is named by state alone. It is also what a save answers when that check could not be completed after the rule was saved (containment not established, not proof that a reader is missing): the save still succeeds, and taskUrn and taskState are then null when the saver's own projection was unavailable. An App write or automation read grant on the memory counts as a reader that cannot be proven to read the task."
  type MemoryConfigWarning {
    code: String!
    role: String!
    field: String
    taskUrn: String
    taskState: NodeRoleRuleRefState
  }

  "#1325 part (c) — which entity owns a MemoryConfigTemplate. Exactly one per template."
  enum MemoryConfigTemplateOwnerType {
    HADRON_SERVER
    ORGANIZATION
    USER
    APP
  }

  """
  #1325 part (c) — a reusable rulebook with exactly one owner, COPIED into a
  memory's config when applied (never live-linked). Read and managed only by
  its owner's managers: a platform admin (server), an org ADMIN/OWNER
  (organization), the user themselves (user), the App's owner or org
  ADMIN/OWNER (App). For anyone else it does not exist.
  """
  type MemoryConfigTemplate {
    id: ID!
    "Unique per owner among live templates; 1-64 lower-case letters, digits, '-' or '_'."
    name: String!
    description: String
    "Applied as locked rules (#1334)."
    required: Boolean!
    "#3426 — applied to every new org knowledge/group memory at creation. Always false for a non-organization owner. Proposed addition to hrn:node:hadronmemory.com:specs:cor:api:290."
    orgDefault: Boolean!
    ownerType: MemoryConfigTemplateOwnerType!
    "ID of the owning organization, user or App; null for the server."
    ownerId: ID
    "Role-ascending."
    rules: [MemoryConfigTemplateRule!]!
    "Optimistic-concurrency token for the template AND its rules."
    revision: Int!
    createdAt: DateTime!
    createdBy: ID
    updatedAt: DateTime
    updatedBy: ID
  }

  "#1325 part (c) — one rule of a template: a node-role rule without the config-only fields."
  type MemoryConfigTemplateRule {
    role: String!
    authorTask: String
    authorTaskId: ID
    authorTaskState: NodeRoleRuleRefState!
    validationTask: String
    validationTaskId: ID
    validationTaskState: NodeRoleRuleRefState!
    "Documentation, not procedure: a deleted description node reads as NONE, never BROKEN."
    descriptionNode: String
    descriptionNodeId: ID
    descriptionNodeState: NodeRoleRuleRefState!
    strictSubRoles: Boolean!
    writers: NodeRoleWriters!
    validateBy: ContentValidator
    enabled: Boolean!
  }

  type MemoryConfigTemplatesPage {
    items: [MemoryConfigTemplate!]!
    total: Int!
  }

  "Filter for memoryConfigTemplates(). Narrows the templates you manage; it never widens them."
  input MemoryConfigTemplateFilter {
    ownerType: MemoryConfigTemplateOwnerType
    "ID or URN of the owner (with ownerType). An owner you do not manage matches nothing."
    ownerRef: ID
  }

  "#1325 part (c) — a new template. \`rules\` are validated as a whole before anything is written."
  input CreateMemoryConfigTemplateInput {
    name: String!
    description: String
    required: Boolean
    """
    #3426 — an ORGANIZATION-owned template applied to every new org \`knowledge\` or \`group\` memory at its creation
    (\`createMemory\` only; never clone, extract, App, install, agent or chat creation). A starting configuration, not a
    boundary. User-, App- and server-owned templates refuse true (BAD_USER_INPUT, reason ORG_DEFAULT_ORG_ONLY).
    At most 10 live defaults per organization (ORG_DEFAULT_LIMIT). Setting it true validates every reference as readable
    to the ORGANIZATION as well as the saver (NODE_NOT_FOUND otherwise); clearing it never validates.
    Proposed addition built on the #3426 gate to hrn:node:hadronmemory.com:specs:cor:api:290.
    """
    orgDefault: Boolean
    "Each role at most once (NODE_ROLE_RULE_EXISTS)."
    rules: [CreateNodeRoleRuleInput!]
  }

  """
  #1325 part (c) — change a template. An omitted field is unchanged;
  description null clears it. \`rules\`, when given, REPLACES the template's
  rules in one transaction.
  """
  input UpdateMemoryConfigTemplateInput {
    name: String
    description: String
    required: Boolean
    """
    #3426 — an ORGANIZATION-owned template applied to every new org \`knowledge\` or \`group\` memory at its creation
    (\`createMemory\` only; never clone, extract, App, install, agent or chat creation). A starting configuration, not a
    boundary. User-, App- and server-owned templates refuse true (BAD_USER_INPUT, reason ORG_DEFAULT_ORG_ONLY).
    At most 10 live defaults per organization (ORG_DEFAULT_LIMIT). Setting it true validates every reference as readable
    to the ORGANIZATION as well as the saver (NODE_NOT_FOUND otherwise); clearing it never validates.
    Proposed addition built on the #3426 gate to hrn:node:hadronmemory.com:specs:cor:api:290.
    """
    orgDefault: Boolean
    rules: [CreateNodeRoleRuleInput!]
  }

  type MemoryConfigTemplatePayload {
    template: MemoryConfigTemplate!
    "Always empty for a template save: less-visible-task warnings are computed when a template is applied to a memory (there is no target memory here)."
    warnings: [MemoryConfigWarning!]!
  }

  "#1334 — what applying a template did (or, on a dry run, would do) for one role."
  enum MemoryConfigApplyOutcome {
    "The memory had no rule for the role; the template's was copied in (locked if the template is required)."
    APPLIED
    "The memory already had a rule for the role, and a non-required template never overrides one."
    SKIPPED_CONFLICT
    "The memory's rule for the role was overwritten by a required template's, and is now locked."
    REPLACED
    "A required template met a LOCKED rule that you have no authority to move; the rule stands."
    SKIPPED_LOCKED
  }

  type MemoryConfigApplyEntry {
    role: String!
    outcome: MemoryConfigApplyOutcome!
    "The rule in force for this role afterwards. On a dry run, the existing rule, or null for a would-be APPLIED."
    rule: NodeRoleRule
  }

  type MemoryConfigApplyResult {
    memoryId: ID!
    template: NodeRoleRuleSourceTemplate!
    "The template revision that was applied; pass it back as expectedTemplateRevision to apply exactly what a dry run showed."
    templateRevision: Int!
    required: Boolean!
    dryRun: Boolean!
    "One per template rule, role-ascending."
    entries: [MemoryConfigApplyEntry!]!
    "TASK_LESS_VISIBLE for each rule this apply wrote, or on a dry run would write. A dry run and the real apply report the same warnings."
    warnings: [MemoryConfigWarning!]!
  }

  type MemoryConfigBulkApplyError {
    "MEMORY_NOT_FOUND (an unknown ref and a memory you cannot manage read byte-identically), DUPLICATE_TARGET, CONFLICT, NODE_NOT_FOUND, NOT_A_TASK, NODE_ROLE_RULE_REF_BROKEN, MEMORY_CONFIG_TEMPLATE_NOT_FOUND, BAD_USER_INPUT, or INTERNAL_SERVER_ERROR."
    code: String!
    message: String!
    "Set only for a CONFLICT on the template revision."
    currentRevision: Int
    "Set only for INTERNAL_SERVER_ERROR: the id the server log carries for this fault."
    requestId: String
  }

  type MemoryConfigBulkApplyEntry {
    "The position of the ref in memoryRefs; results[i] answers memoryRefs[i]."
    index: Int!
    "Your input string, verbatim. Never a resolved id, name or URN."
    memoryRef: String!
    ok: Boolean!
    "Non-null exactly when ok. SKIPPED_CONFLICT and SKIPPED_LOCKED entries are outcomes of a successful apply, so ok stays true."
    result: MemoryConfigApplyResult
    "Non-null exactly when not ok."
    error: MemoryConfigBulkApplyError
  }

  type MemoryConfigBulkApplyResult {
    dryRun: Boolean!
    "One per input position, in input order."
    results: [MemoryConfigBulkApplyEntry!]!
    succeeded: Int!
    failed: Int!
  }

  type NodeRoleRulePayload {
    rule: NodeRoleRule!
    "TASK_LESS_VISIBLE for each task reference of the saved rule that a reader of this memory may not be able to read. Advisory: it never changes the save. Empty for unlock."
    warnings: [MemoryConfigWarning!]!
  }

  """
  #1325 — a new rule, in a memory's config or in a template's rule list.
  Task and description references are node IDs or URNs you
  can read; a node you cannot read is refused exactly like a missing one
  (NODE_NOT_FOUND), and a task reference must be a runnable task (NOT_A_TASK).
  """
  input CreateNodeRoleRuleInput {
    "Lower-case letter/digit/dash segments joined by dots, 1-64 characters (INVALID_NODE_ROLE)."
    role: String!
    authorTaskRef: ID
    validationTaskRef: ID
    descriptionNodeRef: ID
    strictSubRoles: Boolean
    writers: NodeRoleWriters
    "Needs a validation task."
    validateBy: ContentValidator
    enabled: Boolean
  }

  """
  #1325 — change a rule. An omitted field is unchanged. A reference given as
  null or an empty string CLEARS it; validateBy null clears it. The role itself
  is the rule's identity and cannot be changed: delete and re-create instead.
  """
  input UpdateNodeRoleRuleInput {
    authorTaskRef: ID
    validationTaskRef: ID
    descriptionNodeRef: ID
    strictSubRoles: Boolean
    writers: NodeRoleWriters
    validateBy: ContentValidator
    enabled: Boolean
  }

  "#589 - one node whose stored path patterns matched (matchPaths)."
  type PathMatch {
    "The node's URN, fully qualified. An inherited node keeps the base memory's address."
    urn: String!
    loc: String!
    name: String!
    "The stored patterns that matched at least one of the paths, in stored order."
    patterns: [String!]!
    "properties.appliesWhen exactly as stored. Nothing in it but changedPathGlobs was evaluated."
    appliesWhen: JSON!
    "Set when the node is inherited from a base Agent's system memory."
    inheritedFrom: InheritedFrom
  }

  "#589 - a node matchPaths could not judge because its stored patterns are unusable."
  type PathMatchSkipped {
    urn: String!
    loc: String!
    reason: String!
  }

  "#589 - the answer of matchPaths."
  type MatchPathsResult {
    "In loc order."
    matches: [PathMatch!]!
    skipped: [PathMatchSkipped!]!
  }

  "#3456 - one row of memoryLocSegments: a next loc segment under the parent, and the memory it comes from."
  type LocSegment {
    "The next segment name (no colon)."
    segment: String!
    "True when an eligible node sits at exactly <parent>:<segment> in this memory; false for a branch that only has nodes below it."
    hasNode: Boolean!
    "The memory the row comes from (an inherited system memory names itself)."
    memoryId: ID!
  }

  "#3456 - one page of memoryLocSegments."
  type LocSegmentsPage {
    items: [LocSegment!]!
    "Opaque. Null when hasMore is false."
    endCursor: String
    hasMore: Boolean!
  }

  """
  An organization's subscription to a memory it does not own.
  """
  type MemorySubscription {
    id: ID!
    memory: Memory!
    "The subscriber Organization when the caller may read it; memory access alone does not authorize it."
    organization: Organization
    role: Role!
    activated: Boolean!
    createdAt: DateTime!
  }

  "One page of a node's signing requests, including ended requests. hrn:node:hadronmemory.com:specs:cor:api:120:04."
  type SigningRequestsPage {
    items: [SigningRequest!]!
    total: Int!
    hasMore: Boolean!
    nextCursor: String
  }

  """
  #4168 (hrn:node:hadronmemory.com:specs:cor:dmo:060:17): the verdict of a proposed write's authoring
  attestation check. PASS: the write would pass the authoring attestation check; the answer covers that check and not the
  rest of the write's validation. REFUSED: the write would be refused, with the code,
  the governed role, the prose and the recovery the write returns. UNAVAILABLE: the caller reads the
  memory but does not write it, one answer for every node and role, so it shows nothing about the
  memory's rules. A preview, never a reservation, and a pass is never proof the procedure was followed.
  """
  enum NodeAuthoringCheckState {
    PASS
    REFUSED
    UNAVAILABLE
  }
  "The four refusals of the authoring attestation check, as a write returns them."
  enum AuthoringCheckRefusalCode {
    AUTHORING_ATTESTATION_MISSING
    AUTHORING_ATTESTATION_WRONG_TASK
    AUTHORING_ATTESTATION_STALE
    AUTHOR_TASK_BROKEN
  }
  enum AuthoringCheckTaskAccess {
    READABLE
    UNAVAILABLE
  }
  """
  How to load the author task, per surface. graphql always has a route and is never null; mcp and cli are null when the
  task has no URN to name.
  """
  type AuthoringCheckLoad {
    graphql: String!
    mcp: String
    cli: String
  }
  """
  What a refusal tells the writer about the required task, exactly as the write does (#1329). A task
  the caller cannot read, a deleted task and an unrunnable one are all UNAVAILABLE with nulls: no id,
  reference, revision or count.
  """
  type AuthoringCheckRecovery {
    taskAccess: AuthoringCheckTaskAccess!
    task: String
    taskId: ID
    taskRevision: Int
    load: AuthoringCheckLoad
  }
  type NodeAuthoringCheck {
    state: NodeAuthoringCheckState!
    "Set when state is REFUSED."
    code: AuthoringCheckRefusalCode
    "The governed role whose rule refused. Set when state is REFUSED."
    role: String
    "The write's refusal prose. Set when state is REFUSED."
    message: String
    "Set when state is REFUSED."
    recovery: AuthoringCheckRecovery
  }
  """
  A proposed write to check. Name the node by ref (PK or URN of an existing node), or by memoryRef and
  loc together (an existing node at that loc is judged as itself; otherwise a new node).
  """
  input NodeAuthoringCheckInput {
    "An existing node: PK or fully-qualified node URN. XOR with memoryRef+loc."
    ref: String
    "With loc: the memory (ID or fully-qualified URN). XOR with ref."
    memoryRef: String
    loc: String
    "The role the write would leave the node with. Omit to keep the node's own; null to clear. A new node starts with none."
    role: String
    "Whether the write would leave the node runnable. Omit to keep the node's own."
    isRunnable: Boolean
    "The claim the write would carry, or omit for none."
    authoredWith: AuthoredWithInput
    "Whether the write changes authored content. Default true; a write that changes none needs no claim. A create always does."
    changesAuthoredContent: Boolean = true
  }

  """
  #1328 — an authoring attestation. The writer states which task it worked from
  and that task's current revision (Node.revSeq). The server compares both with
  the rule and refuses a mismatch: AUTHORING_ATTESTATION_MISSING,
  AUTHORING_ATTESTATION_WRONG_TASK, AUTHORING_ATTESTATION_STALE, or
  AUTHOR_TASK_BROKEN when the rule's task is gone, unusable or unreadable to the
  writer, whatever the claim. A match records a TASK stamp. This does not prove
  the task was read or followed. With no applicable rule nothing is compared and
  no stamp is made; the claim is still recorded as updatedUsing (below).
  People in the portal are exempt, derived from their sign-in; no client field
  selects that.

  #1329 — each refusal carries extensions taskAccess, task, taskId, taskRevision
  and load. READABLE gives the task's URN (null when it has none that resolves),
  id, current revision and the node read per surface. UNAVAILABLE gives nulls and
  is the same for an unreadable task and a missing one: an owner must fix access
  or the rule.

  #6360 — the claim is also recorded as updatedUsing on the node and on the revision row of the edit, whether or
  not a rule governs. It is a claim: the server does not prove the task was read or followed. It must name a runnable
  task: a worker session one in its Agent's task list, anyone else one they can read (else TASK_USED_NOT_IN_LIST).
  task "none" with a reason says no task was followed (TASK_USED_NONE_NEEDS_REASON without one); on a governed node it
  is no claim. A worker session that names nothing is, per the deployment's setting, accepted, warned
  (extensions.warnings, node.write.task-used-missing) or refused TASK_USED_REQUIRED. People and keys may name nothing.
  A claim alone makes no revision and neither mints nor clears the authorship stamp. On a save that changed
  nothing, the claim was not compared with the node's role rule.
  """
  input AuthoredWithInput {
    "The task's id or canonical URN, or the literal none (with a reason)."
    task: ID!
    "The task's current revision; required unless task is none, and then omitted. Compared only where a rule governs."
    revision: Int
    "Why, in free text, at most 500 characters. Required with task none. Shown to readers of the node."
    reason: String
  }

  "#6360 — the role task a write says it followed. A claim, not proof."
  type NodeUpdatedUsing {
    "The task's URN; null when there is none or you cannot read the task's memory."
    taskRef: String
    "Null whenever taskRef is."
    taskRevision: Int
    reason: String
  }

  """
  Outgoing edge on a node, used in CreateNodeInput.edges and UpdateNodeInput.edges
  """
  input NodeEdgeInput {
    """
    Reference to the target node. Accepts a node ID, a full URN
    (hrn:node:<memory-urn>:<loc>), a memory-prefixed loc
    (<memory-urn>:<loc>), or a short loc resolved within the source
    node's memory.
    """
    targetRef: String!
    "Relationship name (was 'label'). Optional — loc is the identity."
    name: String
    "Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>."
    loc: String
    description: String
    isRunnable: Boolean
    "#721 (hrn:node:hadronmemory.com:specs:cor:dmo:060:03): the edge's type, a free string. Omit it for relation; next is reserved for flow routing, which nothing routes on yet. Trimmed; an empty string, or one over 64 characters (#6933), is BAD_USER_INPUT."
    type: String
  }

  """
  The legacy shape of NodeInput.edges (the retired replaceSubtree, which refuses without writing). A frozen copy of NodeEdgeInput from before #5080 renamed its targetId to targetRef, so legacy callers still validate and reach REPLACE_SUBTREE_RETIRED.
  """
  input LegacyNodeEdgeInput {
    """
    Reference to the target node. Accepts a node ID, a full URN
    (hrn:node:<memory-urn>:<loc>), a memory-prefixed loc
    (<memory-urn>:<loc>), or a short loc resolved within the source
    node's memory.
    """
    targetId: String!
    "Relationship name (was 'label'). Optional — loc is the identity."
    name: String
    "Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>."
    loc: String
    description: String
    isRunnable: Boolean
  }

  """
  Legacy bulk-import node shape retained for replaceSubtree compatibility.
  replaceSubtree now refuses without writing; single-node writes use
  CreateNodeInput / UpdateNodeInput (spec 039 Phase 0 D1).
  """
  input NodeInput {
    "Forced PK (importer-supplied UUIDv7 from node.yaml, stable across moves). Omit to mint."
    id: String
    """
    Memory reference. Accepts the entity's ID (CUID / 32-char hex) or its
    URN (per spec 007 ID-or-URN dispatch). URN inputs MUST be fully
    qualified (hrn:mem:<root>:<memory>) per spec 022 — relative-form URNs are
    rejected as GraphQL errors with extensions.code "URN_NOT_QUALIFIED".
    """
    memoryId: String!
    nodeType: String
    "#725 — collection discriminator (e.g. \\"competitor\\" / \\"insight\\"). NULL for an ordinary node."
    objectType: String
    "Whether this node can be run as a task by amalit_run_task (hrn:node:hadronmemory.com:specs:cor:api:060)."
    isRunnable: Boolean
    loc: String!
    name: String!
    alias: String
    description: String
    "Paragraph-length summary of this node — see Node.abstract for the surfacing contract (amalit_get_node opt-in via contentScope; amalit_find_nodes preview ships in US2). Optional. Omit to preserve; null to clear; string to replace. Empty + whitespace-only normalize to null. Cap is 2000 characters; for the long form use \`content\`."
    abstract: String
    content: String
    seq: Int
    tags: [String!]
    properties: JSON
    data: JSON
    ownerRepo: String
    llmModel: String
    aiAgent: String
    """
    Replace all outgoing edges when provided (omit to leave edges unchanged)
    """
    edges: [LegacyNodeEdgeInput!]
    """
    Why this change was made — recorded on the revision-history snapshot
    (NodeRevision.revLabel, #620; historically it squatted in editedBy),
    mirroring amalit_update_node's reason arg so CLI and MCP edits leave
    equally-traceable history. Only an update snapshots a prior revision, so
    reason has no effect on a pure create.
    """
    reason: String
  }

  """
  #2044 (hrn:node:hadronmemory.com:specs:cor:agt:040:06) — names an App's INSTALL MEMORY by the pair that
  identifies it: the App and the Agent it customises. Both are ID-or-URN refs
  like every other entity ref (relative URNs are refused, URN_NOT_QUALIFIED).
  Accepted by createNode / updateNode in place of 'memoryId'. The install memory
  is created by the App's first customisation: a createNode through this target
  finds-or-creates it in the same transaction as the write, so a refused write
  leaves nothing behind. Only whoever manages the App may write through it, and
  only while the App is live and the Agent installed. After the App participant
  and manager gates, both createNode(input.install) and updateNode(input.install)
  refuse an Agent held only through an import without the App organisation's
  active grant with AGENT_ORG_GRANT_REQUIRED, and an absent Agent with
  AGENT_NOT_INSTALLED. These refusals write nothing; physical install rows keep
  their existing behavior (hrn:node:hadronmemory.com:specs:cor:agt:040:15).
  updateNode never creates an install memory: an installed, licensed Agent with
  no customisation memory answers INSTALL_MEMORY_NOT_FOUND. A detached retained
  memory does not make an Agent installed.
  """
  input InstallTargetInput {
    appRef: String!
    agentRef: String!
  }

  """
  #4864 — createTaskNode's optional tasks-index edge: the Agent whose index lists
  the new task, and the trigger the edge carries (hrn:node:hadronmemory.com:specs:cor:dmo:050:15).
  """
  input TaskIndexInput {
    "The Agent (ID or URN) whose tasks index lists this task. The node must be created in that Agent's own system memory."
    agent: String!
    "The edge's name: the trigger for this task, as the Agent's task list shows it. One line of at most 200 characters; surrounding space is trimmed."
    trigger: String!
  }

  """
  #4864 — createTaskNode's opt-in skill export: written as an enabled
  properties.exports.claudeSkill block, validated by the skill lint (a finding at
  error severity refuses the whole call). Omit it and no block is written.
  """
  input TaskSkillExportInput {
    name: String!
    description: String!
  }

  """
  Input for createNode. 'loc' and 'name' are required, plus EITHER 'memoryRef'
  or 'install' (an App's install memory, #2044) — both or neither is an
  error (BAD_USER_INPUT). Creating is create-only — a live node at (memoryRef,
  loc) rejects with NodeLocConflictError (spec 039 Phase 0 D1/D4).
  """
  input CreateNodeInput {
    """
    #1328 — the author task this write worked from, required when the node's
    role rule names one (before and after the write). See AuthoredWithInput.
    """
    authoredWith: AuthoredWithInput
    "Forced PK (importer/sync use case, e.g. a stable UUIDv7). Only ever a create-id here — never a selector (D2). Omit to mint."
    id: String
    """
    Memory reference. Accepts the entity's ID (CUID / 32-char hex) or its
    URN (per spec 007 ID-or-URN dispatch). URN inputs MUST be fully
    qualified (hrn:mem:<root>:<memory>) per spec 022 — relative-form URNs are
    rejected as GraphQL errors with extensions.code "URN_NOT_QUALIFIED".
    """
    memoryRef: String
    "#2044 — an App's install memory as the target, instead of 'memoryRef'. See InstallTargetInput."
    install: InstallTargetInput
    loc: String!
    name: String!
    nodeType: String
    "#725 — collection discriminator (e.g. \\"competitor\\" / \\"insight\\"). NULL for an ordinary node."
    objectType: String
    "Whether this node can be run as a task by amalit_run_task (hrn:node:hadronmemory.com:specs:cor:api:060)."
    isRunnable: Boolean
    """
    #1201 — what this node is FOR (open string). NOT 'nodeType' (the
    platform-kind axis) and NOT 'objectType' (the collection discriminator).
    A GOVERNED family ('review', 'spec', 'question', including dotted descendants)
    requires that kind's own door; generic createNode refuses it.
    """
    role: String
    alias: String
    description: String
    "Paragraph-length summary of this node — see Node.abstract for the surfacing contract. Optional. Empty + whitespace-only normalize to null. Cap is 2000 characters; for the long form use \`content\`."
    abstract: String
    content: String
    "MIME type of content (#476/#488, spec hrn:node:hadronmemory.com:specs:cor:cnv:010:01): 'text/markdown' (default) stores as-is; 'text/html' converts captured DOM to Markdown; 'application/pdf' extracts a PDF's text layer to Markdown (send 'content' as raw base64 — a PDF is binary; scanned/image-only PDFs error). The conversion runs before storage and fills properties.title from the extracted title when not supplied. Consumed at write time — never persisted. Any other value is rejected. A page nested more than 1000 elements deep, which the converter cannot convert, is refused with HTML_TOO_DEEP (extensions.max is the limit) and nothing is stored. HTML_TOO_LARGE refuses a page over the size cap."
    contentType: String
    seq: Int
    tags: [String!]
    properties: JSON
    data: JSON
    ownerRepo: String
    llmModel: String
    aiAgent: String
    "Outgoing edges to create with the node."
    edges: [NodeEdgeInput!]
    "Recorded on revision history only when a soft-deleted node is resurrected (a pure create snapshots nothing)."
    reason: String
  }

  """
  #332 — the fields updateNodes may change, applied as ONE shared patch to every listed node. A closed list: the
  classification of a node, never its content. Supply at least one; omitted = preserved.
  """
  input NodeClassificationPatch {
    "Set. Free-form, as on updateNode."
    nodeType: String
    "REPLACES the whole tag set, as on updateNode ([] clears it)."
    tags: [String!]
    "Set; null clears."
    objectType: String
    "Set; null clears."
    seq: Int
  }

  """
  #332 — input for updateNodes: an explicit list of nodes (hrn:node:... URNs or PKs, as UpdateNodeInput.ref takes), one
  shared patch, one shared reason, an optional dry run. At most 50 nodes (NODE_BATCH_TOO_LARGE names max and count).
  """
  input UpdateNodesInput {
    nodes: [String!]!
    patch: NodeClassificationPatch!
    "Recorded as the revision label of every node it changes (the single update's reason)."
    reason: String!
    "Run every gate for every node and report what would change, writing nothing."
    dryRun: Boolean = false
    """
    #7040 — the role task this batch followed: ONE claim for the whole call, taken as every node's own claim (as for
    updateNode). A worker session names one of its Agent's tasks, or "none" with a reason. Judged once, before any node is
    read: a claim naming a task the worker does not list refuses the call whole under every TASK_USED_ENFORCEMENT, and
    so does a call with no claim under refuse. A node whose role rule names an author task passes only when that is the
    claimed task; every other such node is SKIPPED. See AuthoredWithInput.
    """
    authoredWith: AuthoredWithInput
  }

  """
  #332 — what happened to one listed node. UPDATED (revision = its new revision), WOULD_UPDATE (a dry run's UPDATED),
  UNCHANGED (the node already carries the patch; no revision), UNAVAILABLE (missing, deleted or not visible to the
  caller: ONE answer, no reason), SKIPPED (the caller can see the node but a gate of the single update refused it:
  reason is that update's refusal code).
  """
  enum UpdateNodesStatus {
    UPDATED
    WOULD_UPDATE
    UNCHANGED
    UNAVAILABLE
    SKIPPED
  }

  type UpdateNodesEntry {
    "The reference exactly as the caller sent it."
    ref: String!
    status: UpdateNodesStatus!
    "Only on SKIPPED: the code the single update would refuse this node with (for example NO_WRITE_ACCESS, PROTECTED_LOC, GOVERNED_KIND)."
    reason: String
    "Only on UPDATED: the node's new revision number."
    revision: Int
  }

  "#332 — one entry per requested node, in the order of the request. Not all-or-nothing: each node is its own transaction."
  type UpdateNodesResult {
    dryRun: Boolean!
    results: [UpdateNodesEntry!]!
  }

  """
  Input for updateNode. Identify the target by 'ref' (PK or fully-qualified
  node URN) XOR ('memoryRef' + 'loc') — both selectors, or neither, is an
  error (spec 039 Phase 0 D2). updateNode never creates and never moves (D3).
  Every content field is optional: omitted = preserved (D4).
  """
  input UpdateNodeInput {
    """
    #1328 — the author task this write worked from, required when the node's
    role rule names one (before and after the write). See AuthoredWithInput.
    """
    authoredWith: AuthoredWithInput
    "The node to change: PK (CUID / 32-char hex) or fully-qualified node URN (hrn:node:<root>:<memory>:<loc>). XOR with memoryRef+loc."
    ref: String
    "Selector, with 'loc': the target's memory (ID or fully-qualified URN). XOR with 'ref'."
    memoryRef: String
    "#2044 — selector, with 'loc', in place of 'memoryRef': the App's install memory. Creates nothing (the first createNode does). XOR with 'ref'."
    install: InstallTargetInput
    "Selector, with 'memoryRef': the target's current loc. Not writable here — moveNode relocates."
    loc: String
    """
    Optional optimistic-concurrency precondition (#937). When supplied, the
    update is applied only while the node's current live revision still equals
    this positive 32-bit integer. A stale token is refused atomically with
    NODE_WRITE_CONFLICT and no edges are applied. An inline-edge-only write
    checks a current token without consuming it: the node's revision does not
    advance and the same token remains valid. Omitting it or passing null
    preserves last-write-wins compatibility.
    Read the baseline from Node.revision.
    """
    expectedRevision: Int
    "Omit to preserve (D4)."
    name: String
    nodeType: String
    "#725 — collection discriminator (e.g. \\"competitor\\"). Omit to preserve; null to clear."
    objectType: String
    "Whether this node can be run as a task by amalit_run_task (hrn:node:hadronmemory.com:specs:cor:api:060). Omit to preserve."
    isRunnable: Boolean
    """
    #1201 — what this node is FOR (open string). NOT 'nodeType' and NOT
    'objectType' — see Node.role. Omit to preserve; null to clear. A GOVERNED
    value requires that kind's own door, and so does editing a node that
    ALREADY carries one: the gate reads the resulting state, not the change.
    """
    role: String
    alias: String
    description: String
    "Paragraph-length summary of this node — see Node.abstract for the surfacing contract. Omit to preserve; null to clear; string to replace. Empty + whitespace-only normalize to null. Cap is 2000 characters; for the long form use \`content\`."
    abstract: String
    content: String
    "MIME type of content (#476/#488, spec hrn:node:hadronmemory.com:specs:cor:cnv:010:01): 'text/markdown' (default) stores as-is; 'text/html' converts captured DOM to Markdown; 'application/pdf' extracts a PDF's text layer to Markdown (send 'content' as raw base64 — a PDF is binary; scanned/image-only PDFs error). The conversion runs before storage and fills properties.title from the extracted title when not supplied. Consumed at write time — never persisted. Any other value is rejected. A page nested more than 1000 elements deep, which the converter cannot convert, is refused with HTML_TOO_DEEP (extensions.max is the limit) and nothing is stored. HTML_TOO_LARGE refuses a page over the size cap."
    contentType: String
    seq: Int
    "Omit to preserve existing tags (issue #235); supply to replace the set."
    tags: [String!]
    properties: JSON
    data: JSON
    ownerRepo: String
    llmModel: String
    aiAgent: String
    """
    Replace all outgoing edges when provided (omit to leave edges unchanged)
    """
    edges: [NodeEdgeInput!]
    """
    Why this change was made — recorded on the revision-history snapshot
    (NodeRevision.revLabel, #620; historically it squatted in editedBy),
    mirroring amalit_update_node's reason arg. An inline-edge-only write
    appends no revision, so it creates no history row on which to record this
    reason.
    """
    reason: String
  }

  "Declared successful partial passage indexing (hrn:node:hadronmemory.com:specs:cor:rag:010:01)."
  type IndexTruncated {
    "Number of passage chunks not embedded."
    omittedChunks: Int!
  }

  "One health check the validator runs (#819)."
  enum MemoryValidationCheck {
    "An edge whose target node is missing OR soft-deleted. A hard-deleted target cannot occur - Edge.target is FK-enforced with onDelete: Cascade - so in practice this means a dangling edge to a tombstone."
    BROKEN_REF
    "A non-object node with no description, content, or abstract. Object nodes (objectType set) are data-only by design and never sparse (#2516)."
    SPARSE
    "The abstract no longer reflects current content (spec 032 FR-011)."
    STALE_ABSTRACT
    "embedding_failed_at is set - a retryable failure awaiting its backoff, or the permanent class (deterministic 4xx, dimension mismatch, #206 encrypted-no-plaintext) recoverable via retryFailedEmbeddings (spec 033 / #882). Such a node is absent from vector search, which from outside looks identical to no hits matching."
    EMBED_FAILED
    "Informational: passage indexing succeeded with later chunks omitted by the cap; does not make ok false."
    INDEX_TRUNCATED
    "A Git-mirror attempt for this node did not land (#430): a fixed failure class and an attempt count, never exception text. The repository may be stale until the next successful mirror, and a repo-wins sync can revert the lost write. Recorded for failures the process survives; a crash before the record, or a lost event, leaves no row."
    GIT_MIRROR_FAILED
    "objectType/properties violate the memory declared schema (#725)."
    SCHEMA
  }

  "One finding (#819). nodeUrn is null when the URN could not be composed - a memory URN the flat v2 shape cannot express, or an unexpected/legacy loc - in which case nodeId and nodeLoc still identify the node."
  type MemoryValidationFinding {
    kind: MemoryValidationCheck!
    nodeId: ID!
    nodeLoc: String!
    nodeUrn: String
    detail: String!
  }

  """
  A check that could NOT run (#819). Reported explicitly rather than silently
  omitted: a clean bill of health that quietly skipped a check is worse than no
  report at all.
  """
  type MemoryValidationSkippedCheck {
    check: MemoryValidationCheck!
    reason: String!
  }

  type MemoryValidationResult {
    memoryId: ID!
    "Live (non-deleted) nodes scanned - soft-deleted tombstones are excluded, since their findings would be unactionable (#884). The whole memory in one pass - the checks are cross-referential, so a partial scan would produce false positives rather than fewer findings."
    nodesChecked: Int!
    "Findings, capped by the limit argument, with problems before informational declarations."
    findings: [MemoryValidationFinding!]!
    "The TRUE problem count, before any truncation. Excludes informational INDEX_TRUNCATED. Gate health and CI on ok, which also accounts for skipped checks."
    totalFindings: Int!
    "The TRUE informational declaration count, before any truncation. Does not affect health."
    totalInformational: Int!
    "True when findings was capped and totalFindings + totalInformational is larger."
    truncated: Boolean!
    skippedChecks: [MemoryValidationSkippedCheck!]!
    """
    True only when EVERY check ran and none found a problem. INDEX_TRUNCATED
    is informational and does not make this false. A skipped check
    makes this false even with zero findings - you cannot claim health for a
    check you did not run.
    """
    ok: Boolean!
  }

  """
  #5736: how one node stands against its memory's declared schema. NOT_APPLICABLE is a check that did not run (see
  NodeSchemaNotApplicableReason); it is not conformance, so a client gates on status and never reads it as CONFORMS
  (hrn:node:hadronmemory.com:specs:cor:api:280:01).
  """
  enum NodeSchemaCheckStatus { CONFORMS VIOLATES NOT_APPLICABLE }

  "#5736: why a node's schema check did not run. NO_MEMORY_SCHEMA wins when both hold."
  enum NodeSchemaNotApplicableReason { NO_MEMORY_SCHEMA NO_OBJECT_TYPE }

  "One node checked against its memory's declared schema (#5736). Gate on status."
  type NodeSchemaCheck {
    nodeId: ID!
    nodeLoc: String!
    "Null where validateMemory's finding would carry a null nodeUrn."
    nodeUrn: String
    status: NodeSchemaCheckStatus!
    "Set exactly when status is VIOLATES: the same sentence as validateMemory's SCHEMA finding detail."
    violation: String
    "Set exactly when status is NOT_APPLICABLE: the check did not run, which is not conformance."
    notApplicableReason: NodeSchemaNotApplicableReason
  }

  """
  Sortable fields of assets and memoryAssets (#603). scanStatus orders by the status's declared order: PENDING, CLEAN,
  BLOCKED. Left out: memory and uploader (parsed from a URN or joined).
  """
  enum AssetSortField {
    filename
    mimeType
    sizeBytes
    scanStatus
    uploadedAt
  }
  "One key of an Asset sort: the field, and asc (default) or desc."
  input AssetSortInput {
    field: AssetSortField!
    direction: SortDirection
  }

  """
  Text-bearing Node fields that searchReplaceInNodes may rewrite. JSON fields
  (data, properties) and the structural 'loc' are intentionally excluded in v1.
  """
  enum NodeTextField {
    content
    name
    alias
    description
    abstract
    tags
  }

  """
  Bulk literal/regex search-and-replace across selected nodes.

  Selection is a union — at least one of 'nodeRefs' or 'memoryRefs' is required:
    - nodeRefs:  explicit nodes (IDs or fully-qualified URNs).
    - memoryRefs: every live node in those memories (IDs or URNs).
    - prefix:    further restrict the memoryRefs set to the node at 'prefix'
                 plus its descendants, matched on colon loc-path boundaries
                 (so 'auth' matches 'auth' and 'auth:tokens' but not
                 'authoring'). Requires 'memoryRefs' — loc is only unique
                 within a memory.

  Matching is literal substring by default; set 'regex: true' to treat
  'oldText' as a RegExp source (and 'newText' as a replacement pattern with
  dollar-sign backrefs). 'caseInsensitive' toggles case folding. Matching is
  always global.

  Set 'dryRun: true' to get per-node/per-field match counts WITHOUT writing.
  """
  input SearchReplaceInNodesInput {
    """
    #1328 — the author task this write worked from, required when the node's
    role rule names one (before and after the write). See AuthoredWithInput.
    """
    authoredWith: AuthoredWithInput
    "Text (literal) or RegExp source (regex mode) to find. Must be non-empty."
    oldText: String!
    "Replacement. May be empty (deletes the matched text). Regex mode honors dollar-sign backrefs."
    newText: String!
    "Explicit node IDs or fully-qualified URNs."
    nodeRefs: [ID!]
    "Memory IDs or URNs — selects every live node in each."
    memoryRefs: [ID!]
    "Loc-prefix filter applied within 'memoryRefs' (parent loc + descendants)."
    prefix: String
    "Which text fields to search. At least one required."
    fields: [NodeTextField!]!
    caseInsensitive: Boolean = false
    "Treat oldText as a RegExp source and newText as a replacement pattern."
    regex: Boolean = false
    "When true, report matches without writing anything."
    dryRun: Boolean = false
    """
    Why this change was made — recorded on each changed node's revision-history
    snapshot (NodeRevision.revLabel, #620; historically it squatted in
    editedBy), mirroring amalit_update_node's reason arg.
    """
    reason: String
  }

  type SearchReplaceFieldResult {
    field: NodeTextField!
    matches: Int!
  }

  type SearchReplaceNodeResult {
    nodeId: ID!
    loc: String!
    memoryId: ID!
    "Total replacements across all searched fields on this node."
    replacements: Int!
    fields: [SearchReplaceFieldResult!]!
  }

  "Mutually exclusive reasons selected nodes were protected from bulk replacement."
  type SearchReplaceSkipCounts {
    "Governed nodes of any kind. This is not a spec-only count."
    governed: Int!
    "Nodes at or below a Channel address."
    protectedAddress: Int!
  }

  enum SearchReplaceSkipReason { OTHER_GOVERNED_KIND PROTECTED_ADDRESS }

  type SearchReplaceSkip {
    nodeId: ID!
    loc: String!
    memoryId: ID!
    reason: SearchReplaceSkipReason!
    governedKinds: [String!]!
  }

  type SearchReplaceResult {
    "Unique authorized nodes selected before bulk-write protections are applied."
    nodesSelected: Int!
    "Selected nodes whose requested text fields were actually inspected."
    nodesScanned: Int!
    "Selected nodes protected from inspection and replacement."
    nodesSkipped: Int!
    """
    Mutually exclusive skip reasons. Governance takes precedence over Channel
    address protection, so a node carrying both signals counts once as governed.
    """
    skipCounts: SearchReplaceSkipCounts!
    "Nodes with at least one replacement."
    nodesChanged: Int!
    totalReplacements: Int!
    "Echoes the request — true means nothing was written."
    dryRun: Boolean!
    "Per-node breakdown; only nodes with at least one match are listed."
    results: [SearchReplaceNodeResult!]!
    "Opaque exact preview fingerprint on the spec door; null on the generic door."
    plan: String
    "Node-addressed protected selections on the spec door; null on the generic door."
    skips: [SearchReplaceSkip!]
  }

  input EdgeInput {
    sourceLoc: String!
    targetLoc: String!
    "Relationship name (was 'label'). Optional — loc is the identity."
    name: String
    "Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>."
    loc: String
    description: String
    isRunnable: Boolean
    "#721 (hrn:node:hadronmemory.com:specs:cor:dmo:060:03): the edge's type, a free string. Omit it for relation; next is reserved for flow routing, which nothing routes on yet. Trimmed; an empty string, or one over 64 characters (#6933), is BAD_USER_INPUT."
    type: String
  }

  "A node field that mergeNodes can fold from the source into the target."
  enum NodeMergeField {
    "Concatenate source content after target content (blank-line separated)."
    CONTENT
    "Concatenate source abstract after target abstract (2000-char cap enforced)."
    ABSTRACT
    "Concatenate source description after target description."
    DESCRIPTION
    "Union the tag sets (target order first, then new source tags)."
    TAGS
    "Shallow-merge the encrypted 'data' JSON; target wins on key collisions."
    DATA
    "Shallow-merge the 'properties' JSON; target wins on key collisions."
    PROPERTIES
    "Re-point the source's incoming and outgoing edges onto the target. Each re-homed edge's loc is recomputed from its new endpoints (deriveEdgeLoc); a re-homed edge whose recomputed (loc, memoryId) collides with one the target already holds is dropped rather than duplicated — so an equivalent edge with an endpoint-derived loc is de-duplicated — as are self-loops."
    EDGES
  }

  input MergeNodesInput {
    """
    #1328 — the author task this write worked from, required when the node's
    role rule names one (before and after the write). See AuthoredWithInput.
    """
    authoredWith: AuthoredWithInput
    "Source node — ID or fully-qualified URN. Folded into 'target'."
    source: String!
    "Target node — ID or fully-qualified URN. The surviving node."
    target: String!
    "Fields to merge. Omit (or null) to merge every mergeable field."
    include: [NodeMergeField!]
    "Hard-delete the source node after a successful merge."
    deleteSource: Boolean = false
  }

  input MergeMemoriesInput {
    "Source memory — ID or fully-qualified URN. Emptied into 'target'."
    source: String!
    "Target memory — ID or fully-qualified URN. The surviving memory."
    target: String!
    "Field strategy for source nodes whose loc collides with an existing target node (folded via the mergeNodes rules). Omit (or null) = every mergeable field. Nodes with no target counterpart move over unchanged (loc preserved)."
    include: [NodeMergeField!]
    "Delete the (now-empty) source memory after a successful merge."
    deleteSourceMem: Boolean = false
  }

  "#9341 (#2213 S5) - one page of a memory's usage summary."
  type UsageSummaryEntryPage {
    items: [UsageSummaryEntry!]!
    total: Int!
    hasMore: Boolean!
  }

  type UsageSummaryEntry {
    nodeLoc: String!
    type: String!
    count: Int!
  }

  # ─── Assets ──────────────────────────────────────────────────────
  # Per spec 004-asset-upload. Assets live in a dedicated Asset
  # entity (NOT a nodeType) FK-related to Memory. URN form (grammar
  # v2, #697 Stage 2):
  #   hrn:asset:<root>:<mem...>:assets:<asset.id>
  # See Asset.urn below for the two degraded shapes a parser must
  # tolerate, and for why <mem...> is not always a single atom.

  enum AssetScanStatus {
    PENDING
    CLEAN
    BLOCKED
  }

  type Asset {
    id:          ID!
    memoryId:    ID!
    filename:    String!
    mimeType:    String!
    sizeBytes:   Int!
    scanStatus:  AssetScanStatus!
    """Engine signature name recorded when the scan verdict was BLOCKED (the row is kept as an audit tombstone; its bytes are deleted). Null otherwise."""
    scanSignature: String
    description: String
    uploadedAt:  DateTime!
    """Uploader (User id). Null when the asset was created server-side by an app run (amalit_store_file)."""
    uploadedBy:  ID
    deletedAt:   DateTime
    """
    The asset's URN, grammar v2 (cor:urn:010:01): hrn:asset:<root>:<mem...>:assets:<asset.id>,
    emitted by emitAssetUrnV2 from the holding memory's STORED urn.

    <mem...> is one or more atoms, not always one. A per-user memory urn minted
    before the #697 Stage-3 flip is still compound (<root>:<agent>:app-user:<id>
    and friends), and each extra memory atom lengthens the asset URN with it —
    so the 'assets' marker is not at a fixed offset. A parser recovering the
    holding memory must take everything between the type word and that marker,
    never a fixed two-atom prefix. Prefer locating the LAST 'assets' atom and
    reading the id after it (assetIdFromRef does exactly this).

    Two degraded shapes a parser must tolerate, both of which really occur:
      * hrn:asset:unknown:assets:<asset.id> — the holding memory row could not
        be loaded. Carries no memory identity at all.
      * <memory.urn>:assets:<asset.id> — the pre-#697 shape, with NO hrn:asset:
        prefix, served when v2 emission throws (empty, over-length or
        charset-invalid atom in the stored memory urn). It interpolates the
        stored memory urn verbatim, which is normally bare (<root>:<slug>), so
        this shape usually looks like acme.com:docs:assets:<id>.

    A third oddity is reachable through the NORMAL branch, not a fallback: a
    legacy memories.urn row that predates the chk_memory_urn_not_prefixed
    guardrail can still hold a rendered hrn:mem:-prefixed value, and that
    composes into hrn:asset:hrn:mem:<root>:<slug>:assets:<id>. A prefix strip
    that assumes one leading type word will mis-read it.
    """
    urn:         String!
    """
    Stable, UNAUTHENTICATED hotlink to the bytes (GET /assets/<id>).

    Anyone with this URL can fetch the file — there is no read gate on
    it. A deliberate, temporary posture; see src/api/assetPublic.ts. Do
    not present it in a UI as though it were access-controlled.

    Null unless the asset would be served right now: its per-asset
    switch (publicLinkEnabled) is on, the deployment switch is on, and it is
    CLEAN in a live unencrypted memory. Also null when the server has no
    BASE_URL configured (no canonical origin to build an absolute URL from)
    even though it would be served, so null is NEVER proof the switch is off.
    """
    publicUrl:   String
    """
    #1667 — the per-asset public-link opt-in. STORED POLICY, not
    proof of publication: the anonymous link also needs the deployment switch
    (publicLinkAvailable) and a live, CLEAN asset in an unencrypted memory.
    Every asset starts false. Reading it grants no Asset read right.
    """
    publicLinkEnabled: Boolean!
    """
    Whether THE CALLER may switch this asset's public link right now: the
    memory's manager under the shared class-manager predicate, never a mere
    writer, and strictly the owner in a personal or private memory. False in a
    session's memory and in an encrypted memory. Not a download capability.
    """
    canManagePublicLink: Boolean!
    """
    Whether this deployment serves public links at all
    (ASSET_PUBLIC_HOTLINK_ENABLED). Independent of the stored opt-in, of who is
    asking, of the scan state and of whether a canonical origin is configured.
    Hide the switch when false; never infer this from publicUrl.
    """
    publicLinkAvailable: Boolean!
  }

  enum UploadIntent {
    USER
    AGENT_REQUEST
  }

  """
  v2 (spec 006-asset-upload-redesign): memory-addressed input.
  memoryRef is required for the attached upload path. The staging
  path (memoryRef omitted) is added in US4.
  """
  input BeginAssetUploadV2Input {
    """
    Memory reference. Accepts the entity's ID (CUID / 32-char hex) or its
    URN (per spec 007 ID-or-URN dispatch). URN inputs MUST be fully
    qualified (org:memory) per spec 022 — relative-form URNs are
    rejected as GraphQL errors with extensions.code "URN_NOT_QUALIFIED".
    """
    memoryRef:        ID!
    filename:        String!
    mimeType:        String!
    sizeBytes:       Int!
    description:     String
    uploadIntent:    UploadIntent!
    uploadRequestId: String
  }

  type AssetPutHeader {
    name:  String!
    value: String!
  }

  type BeginAssetUploadResult {
    uploadId:        ID!
    putUrl:          String!
    putHeaders:      [AssetPutHeader!]!
    expiresAt:       DateTime!
    storageKey:      String!
    maxSizeBytes:    Int!
    allowedMimeType: String!
  }

  input CompleteAssetUploadInput {
    uploadId: ID!
  }

  """
  Attach an existing asset to the graph by creating a reference node
  that points at it.

  The node is a nodeType: reference node whose data.asset carries the
  asset's id, urn, filename, mimeType and sizeBytes — the same shape
  amalit_store_file writes for run-created files, so a reader handles
  both origins identically. There is no schema-level Asset-to-Node
  link (cor:dmo:060:10 reserves it); the pointer is a soft reference,
  and Node.asset resolves to null once the asset is gone.

  Requires READ access to the asset's holding memory and WRITE access
  to the memory the reference node lands in — which need not be the
  same memory.
  """
  input CreateAssetReferenceNodeInput {
    """
    Asset id, or its URN — canonically hrn:asset:<root>:<mem...>:assets:<asset.id>.
    Parsing is Postel-liberal (assetIdFromRef): the id is whatever follows the
    LAST 'assets' atom, so every shape Asset.urn can emit is accepted, including
    the pre-#697 memory-prefixed <memory.urn>:assets:<asset.id> spelling and the
    other degraded fallback. A ref with no 'assets' atom is taken as a bare id.
    """
    assetRef:    String!
    """Fully-qualified node URN for the reference node."""
    nodeUrn:     String!
    """Node name. Defaults to the asset's filename."""
    name:        String
    """Node description. Defaults to the asset's own description."""
    description: String
  }

  type AssetListResult {
    assets:  [Asset!]!
    total:   Int!
    hasMore: Boolean!
  }

  """
  Filter for the cross-memory assets() list. Every field narrows the
  caller's accessible set; none of them widens it.
  """
  input AssetFilter {
    """
    Narrow to these memories (id or fully-qualified URN). Unreadable and
    unknown refs are silently dropped; a malformed URN is an error. An
    explicitly EMPTY list is the empty scope, never a fallback to the
    default scope.
    """
    memoryRefs:     [ID!]
    """Only the caller's own uploads. Never widens the gate."""
    mine:           Boolean
    mimeType:       String
    scanStatus:     AssetScanStatus
    includeDeleted: Boolean
  }

  """Uniform find-many envelope for assets (spec cor:api:120)."""
  type AssetsPage {
    items: [Asset!]!
    total: Int!
  }

  type AssetDownloadUrl {
    url:       String!
    expiresAt: DateTime!
    filename:  String!
    mimeType:  String!
    sizeBytes: Int!
  }

  """
  Result of resolving an Amalit URN to the ids a client needs to navigate to
  the resource's canonical page. Powers the portal's /app/u/<urn> redirect
  route (hadron-portal#262).

  \`kind\` is the URN's type segment: memory | node | agent | org | app | user |
  apprun | worker | noderev | aiconf (#3857: an AI service config, behind the same
  gate as aiServiceConfig(ref:); an unreadable config answers null, as a missing
  one does, hrn:node:hadronmemory.com:specs:cor:urn:010:01) | grant (#3709: behind
  the same gate as grant(ref:); an unreadable grant answers null, as a missing
  one does).
  \`id\` is the resolved entity's primary id. \`memoryId\` is set only for
  nodes (their owning memory), \`organizationId\` for apps, app runs,
  workers (their owning org), grants (#3709, their App's org), and for an
  aiconf (#3857) the org that owns it or
  its App or Agent (null for a server-owned config or a user-owned App or
  Agent) — both are the extra ids those resources' canonical routes require.
  An app run of an App a person owns (#5077) has no organization: its
  \`organizationId\` is null.
  """
  type UrnResolution {
    kind:           String!
    id:             ID!
    memoryId:       ID
    organizationId: ID
    "Set to 'data' when the resolved URN named a #data fragment of its parent node/apprun (#696); null otherwise."
    fragment:       String
  }

  """
  Single-node export (#386). MD/JSON are the canonical, round-trippable files;
  PDF is a presentation render (content only) produced by the internal
  hadrontool-pdf service and delivered BASE64. HTML remains reserved.
  """
  enum NodeExportFormat {
    MD
    JSON
    PDF
  }

  "Selectable sections for a presentation (full: false) export."
  enum NodeExportSection {
    METADATA
    CONTENT
    ABSTRACT
    DATA
    PROPERTIES
    EDGES
  }

  "How the rendered payload is encoded. TEXT for MD/JSON; BASE64 for PDF."
  enum NodeExportEncoding {
    TEXT
    BASE64
  }

  type NodeExportResult {
    format: NodeExportFormat!
    "MIME type, e.g. text/markdown or application/json."
    mimeType: String!
    "Suggested download filename, e.g. <loc-leaf>.md."
    filename: String!
    encoding: NodeExportEncoding!
    "The rendered file contents, encoded per \`encoding\`: UTF-8 text for TEXT, base64 for BASE64 (a PDF)."
    data: String!
    "Byte length of the payload: for TEXT, the UTF-8 byte length of \`data\`; for BASE64, the PDF size in bytes as the renderer reports it (the decoded length of the base64 payload when the renderer omits it), not the length of the base64 string."
    bytes: Int!
  }

  """
  #745 — a page of objects from the object store. Each object is a flat JSON
  record { id, type, ...fields } (the projection of a node). 'total' is the full
  match count (null when unbounded).
  """
  type ObjectList {
    objects: [JSON!]!
    total: Int
    """
    #5650, hrn:node:hadronmemory.com:specs:cor:sec:040:05: encrypted_data_left_out when a \`where\` on the \`data\` field was asked of an
    encrypted memory, whose data is ciphertext, so the memory was left out and the list is empty (the same notice findNodes gives;
    \`match\`, \`sort\` and a \`where\` on properties never trigger it). Null otherwise.
    """
    degraded: String
    """
    #5650: the URNs of the encrypted memories (here at most the one named) a \`where\` on \`data\` left out (a memory you can read);
    set with the degraded code encrypted_data_left_out, null otherwise. Each entry is the memory's canonical URN
    (\`hrn:mem:…\`, the same value as \`Memory.urn\`); a memory whose stored identifier cannot be composed into that form
    is named as stored, never left out of the list.
    """
    encryptedLeftOut: [String!]
  }

  extend type Query {

    "Read a retained deleted node in a live memory that you can read and write. Returns the stored body without expanding templates or includes. hrn:node:hadronmemory.com:specs:cor:dmo:010:04"
    recoveryNode(nodeRef: ID!): RecoveryNode
    "Page through retained deleted nodes you can recover. Default 20, maximum 200; total counts all accessible results. No timed purge. hrn:node:hadronmemory.com:specs:cor:api:120:04"
    recoveryNodes(memoryRef: ID!, limit: Int = 20, offset: Int = 0): RecoveryNodesPage!
    "Inspect live edges and accessible deleted endpoints in one memory you can read and write. Default 20, maximum 200. edgeRefs (1 to 200 edge ids or fully qualified edge URNs, #5280) restricts the result, total included, to those edges; a ref that is not a visible edge of this memory is absent. hrn:node:hadronmemory.com:specs:cor:api:110:02"
    recoveryEdges(memoryRef: ID!, edgeRefs: [ID!], limit: Int = 20, offset: Int = 0): RecoveryEdgesPage!
    """
    Resolve a fully-qualified, \`hrn:<type>:\`-prefixed Amalit URN (legacy \`urn:\` scheme also accepted) to the ids
    needed to reach its canonical page. Missing or inaccessible targets normally return null.
    Ambiguous legacy node references can instead refuse with extensions.code AmbiguousLegacyUrnError.

    Access is checked by kind: memory records use the memory-record read gate; nodes use the
    readable-memory set; organizations require membership (or platform administration);
    agents admit public visibility or owner/org access; Apps admit owner/org access;
    workers use the shared worker-read gate; App events (hrn:appevent) use the gate of
    agentTeamEvents; App keys (#4528, kind appkey) resolve only for whoever manages the
    App, as themselves, never through a worker session, the key list's gate; event code
    register entries (kind eventcode, #3669) use the Agent gate, then the entry's memory;
    the retired hrn:action spelling names nothing. Users resolve for themselves, a platform
    administrator, or a caller who shares an organization with them. App runs require org
    access, and node revisions use their captured memory (falling back to the current
    node's memory); a retracted comment's revision history resolves only for memory
    managers. Under impersonation only the support session's shared organization admits
    organizations, Apps, non-public Agents, workers and App runs, and a user-owned App or
    non-public Agent is not visible; a PUBLIC Agent still resolves. A retired worker still
    resolves. The kinds above are checked by kind, not an exhaustive promise. Dedicated
    queries can have different refusal shapes.

    The type prefix is the dispatch key; an untyped root:slug is ambiguous across kinds
    and returns null. The optional #data fragment is supported only for nodes and App runs.
    """
    resolveUrn(urn: String!): UrnResolution

    """
    The uniform single-node read (#473) — subsumes the former nodeById(id:)
    and node(loc:, memory:) split. 'ref' accepts, in dispatch order:

      1. a primary key (the unambiguous read — the old nodeById),
      2. a fully-qualified node URN (\`hrn:node:<root>:<memory>:<loc>\`,
         legacy \`urn:\` scheme accepted),
      3. a bare loc — scoped by 'memoryRef' (an ID or URN) when given; unscoped,
         it resolves across every readable memory and a cross-memory loc
         collision is REJECTED with extensions.code AMBIGUOUS_NODE_LOC
         (listing the candidate memoryIds) rather than silently returning
         one (#335). An unprefixed 3+-segment ref whose first two segments
         name a live memory is treated as form 2 (a full URN); pass
         'memoryRef' to force loc interpretation.

    raw: true selects stored content without include or variable resolution.
    Soft-deleted nodes do not resolve. Access uses the caller's readable-memory
    set. A denied or missing node returns null; an explicit memoryRef that is
    missing or unreadable raises MEMORY_NOT_FOUND. When addressed in a system
    memory by memoryRef or a full node URN, a loc with no local node may read
    through to an eligible inherited node under its own address; overrides and
    boot prompts are excluded. An unscoped bare loc does not search inheritance.

    A node URN ending in '#data' (the node's data address) reads the node itself
    (#6641; hrn:node:hadronmemory.com:specs:cor:api:040:01,
    hrn:node:hadronmemory.com:specs:cor:urn:010:04): the ref is read as given
    first, since a stored loc can literally end in '#data', and only when that
    finds nothing readable is the address without '#data' read, under the same
    gate, so an unreadable node still returns null. Any other fragment names
    nothing. Writes, moves and deletes through a '#data' address stay refused.
    """
    node(ref: ID!, memoryRef: ID, raw: Boolean): Node

    """
    Check, without writing, whether a proposed node write and its authoredWith claim would pass the
    authoring attestation check (hrn:node:hadronmemory.com:specs:cor:dmo:060:17). The answer is the
    verdict the write would give for the same caller, node, role and claim: it is computed by the write's
    own check. A caller who cannot read the node gets the node read's not-found (NODE_NOT_FOUND by ref,
    MEMORY_NOT_FOUND by memory); a reader who does not write the memory gets UNAVAILABLE on every node.
    Shows no rule list, writers level or validator setting. Writes nothing.
    """
    nodeAuthoringCheck(input: NodeAuthoringCheckInput!): NodeAuthoringCheck!

    """
    Render one node to a portable, self-contained file (spec cor:api).
    full: true (default) returns the CANONICAL form — byte-identical to
      "amalit node export <urn>", all sections, round-trippable via
      "amalit node import". Requires MD or JSON; sections is ignored.
    full: false returns a PRESENTATION render of the selected sections
      (default: all); not guaranteed round-trippable.
    format: PDF is always a presentation render and \`full\` does not apply
      (hrn:node:hadronmemory.com:specs:cor:int:020:02, #395). The node's content
      is always printed; the sections you name are ADDED after it (naming
      CONTENT changes nothing), in the fixed order Abstract, Data, Properties,
      Edges, Metadata whatever order you gave: Data and Properties as two-column
      tables (a value that is not an object prints as a fenced JSON block), Edges as a list, Metadata as a list, a section with nothing in it
      left out. No sections named prints the content only. Comments is not a
      section yet.
    Edges: an outgoing edge is exported only when the caller can read its
    TARGET's memory (the Edge.target rule, denied ≡ absent), so a
    partial-access caller's file — full: true included — omits those edges.
    The round trip is additive: "amalit node import --with-edges" wires the
    edges the file carries and never deletes an edge the file lacks, so an
    omitted edge survives a restore into a memory that still has it.
    An edge to a soft-deleted target is exported in MD and JSON only to a
    caller who may recover deleted nodes in the target's memory
    (hrn:node:hadronmemory.com:specs:cor:dmo:010:04); it is left out for
    everyone else. The PDF's Edges section applies the same readability rule
    and leaves out soft-deleted targets for every caller.
    ref: the node's PK or URN (hrn:node:hadronmemory.com:specs:cor:api:140). Auth: the same node-read gate as
    node(ref:), including read-only PUBLIC knowledge for an App key or userless
    run (hrn:node:hadronmemory.com:specs:cor:acl:010:01). A node the caller can't read, a missing ref and a
    soft-deleted node all refuse as NODE_NOT_FOUND. (HTML + asUrl delivery land
    later; the result shape is forward-compatible.)
    """
    nodeExport(
      ref: ID!
      format: NodeExportFormat = MD
      full: Boolean = true
      sections: [NodeExportSection!]
    ): NodeExportResult!

    """
    Unified node search (cor:api:090) — the single node list + retrieval
    surface (it replaced the removed \`nodes\` filter/list and \`nodeSearch\`
    rank queries in PR3). Omit \`query\` for a filtered list in deterministic
    order (subsumes \`nodes\`); pass \`query\` to rank by \`mode\`
    (keyword | vector | hybrid | regex). Lexical modes honor boolean operators
    (\`(a OR b) AND c\`, quoted phrases, NOT/-) — operator words are
    UPPERCASE-ONLY, so natural phrases like 'not sure' search literally —
    and \`fields\` as a ranking weight-mask. Malformed boolean syntax
    (unmatched parenthesis, unterminated quote) DEGRADES to a literal phrase
    search flagged \`degraded: 'literal_fallback'\` instead of erroring; only
    mode: regex fails loudly on bad syntax. \`filter\` is the structured, AND-combined filter context
    (SYSTEM memory class excluded by default; explicit wins). Returns a
    scored-hit envelope. Access-scoped identically to the per-kind node queries,
    except that a search which names no memory leaves out the PUBLIC memories you
    have no tie to (your organization owns or subscribes to it, it is yours or
    shared with you, or it reaches you through an App you take part in; a platform
    role is not a tie). A search that names a memory (filter.memoryRefs, a memory
    URN in the query, a saved scope that lists it) still searches it, and direct
    reads are unchanged (hrn:node:hadronmemory.com:specs:cor:api:100:01).

    #5169: in every mode but regex, a query that names an identifier finds the
    node it names ahead of nodes that only mention it. A node URN
    (hrn:node:<root>:<memory>:<loc>) searches its loc within its memory; a
    memory URN followed by text (hrn:mem:<root>:<memory> <text>) searches the
    text within that memory; one colon-joined token with no spaces (a loc,
    such as dev:preflight) searches as written. The memory is a narrowing
    filter (hrn:node:hadronmemory.com:specs:cor:api:090:02): it is intersected
    with filter.memoryRefs and with your access, and a memory that does not
    exist answers the same empty result as one you cannot read. These queries
    rank with an identifier weight order (name, alias, loc and tags above
    content; hrn:node:hadronmemory.com:specs:cor:rag:010:02): a weight, not a
    guarantee.

    orgRef (optional) narrows the accessible scope to a single organization the
    caller is a member of; a non-member orgRef returns an empty envelope
    (total 0, no existence disclosure). Combined with filter.isRunnable: true
    this is the canonical "the caller's runnable task nodes in one org" query
    (there is no separate myTasks surface — a task is simply an isRunnable node).
    """
    findNodes(
      query: String
      mode: FindNodesMode
      filter: NodeFilter
      fields: [NodeField!]
      sort: NodeSort
      "#719 — order by a properties/data JSON path; overrides sort when present."
      sortProperty: NodePropertySort
      expand: Int
      granularity: SearchGranularity
      orgRef: ID
      "#437 — primary page size, default 20 (also null), clamped to 1–200. Expansion neighbors are additional. hrn:node:hadronmemory.com:specs:cor:api:090"
      limit: Int
      "#437 — page offset, default 0 (also null); negative values become 0. No offset ceiling. #2991: in vector and hybrid modes, offset pages are not snapshot-stable while the memory's vector index is filling (an embedding landing between reads can repeat one hit and skip another); callers who need complete, duplicate-free paging use mode: keyword on one memory, ordered score DESC then loc (unique within a memory; across memories, hits with equal score and loc have no defined order). hrn:node:hadronmemory.com:specs:cor:api:090"
      offset: Int
      "Optional absolute relevance floor (cor:api:090 / #497): drop ranked hits whose score is below this value. Scores are NOT comparable across modes, so the meaningful scale differs per mode (keyword ts_rank is roughly 0..a-few; vector cosine similarity is 0..1; hybrid is a small RRF fraction) — pick a floor for the mode in use. Ignored on the no-query browse list (unscored) and never trims expand-neighbours. A floor returns fewer hits, never weaker ones."
      minScore: Float
      "Spec 049: search under a named scope — a scope id, a bare scope name (needs appRef), 'app' (the App's attached memories; needs appRef), or 'global' (the active organization's view — orgRef, or your single membership). The scope's memories are intersected with your access (a lens never grants; the rest is disclosed as scope.droppedCount) and filter.memoryRefs narrows WITHIN it. Omitted: the pre-049 behaviour — your accessible set, optionally narrowed by orgRef."
      scope: String
      "Spec 049: the App context for a bare scope name or for scope: 'app' (ID or URN)."
      appRef: ID
    ): FindNodesResult!

    """
    #745 — read one object by its id (the object store's flat projection of a
    node). Returns a JSON object { id, type, ...fields } or null if not
    found/inaccessible. The object store is the legible sugar surface over
    structured storage (an object IS a node); see createObject / findObjects.
    """
    object(ref: ID!): JSON

    """
    #745 — query a collection. Returns objects of the given type (the collection
    / node objectType) in the memory, projected flat. 'match' is an equality
    shorthand ({ field: value }) desugared to a where predicate with each field's
    cast inferred from the memory schema; 'where' is the full #719 predicate
    (ANDed with match); 'sort' is a single-field shorthand desugared to a
    property-path sort.
    In a STRICT collection (the memory's schema declares the type with strict:
    true) a field the query names that the collection does not declare is refused
    with FIELD_NOT_DECLARED (extensions: field, objectType), before any row is read
    (hrn:node:hadronmemory.com:specs:cor:api:170:03): the first segment of each
    properties path in match, where and sort; where on data, and exports, are never
    refused. A non-strict collection, a memory with no schema and a type the schema
    does not declare are unchanged, and a caller who cannot read the memory gets the
    answer it always got. Malformed input is still BAD_USER_INPUT. The declared
    fields are discovered through Memory.schema.
    A collection is scoped by objectType, never by node type: the info-only default of an unqualified findNodes does not
    apply, so every object of the collection is returned and counted whatever its nodeType (#5452).
    """
    findObjects(
      "Memory ID or fully-qualified URN (hrn:memory:...) — relative refs are rejected (spec 022)."
      memoryRef: String!
      type: String!
      "Equality shorthand: { field: value, ... } becomes an AND of eq predicates (cast inferred from the schema)."
      match: JSON
      "Full #719 structured predicate over the object's fields (ANDed with match)."
      where: JSON
      "Single-field sort: a map of one field to the direction string 'asc' or 'desc', e.g. { fundingUsd: 'desc' }."
      sort: JSON
      limit: Int
      offset: Int
    ): ObjectList!

    """
    The uniform single-edge read (#473) — edges are first-class, loc-addressed
    peers of nodes (spec 037). 'ref' accepts a primary key or a
    fully-qualified edge URN (\`hrn:edge:<root>:<memory>:<loc>\`; the edge's
    memory is its SOURCE node's memory). Access: the edge's memory and the memory
    of each of its nodes must be in the caller's readable set; denied and missing
    are both null.
    """
    edge(ref: ID!): Edge

    """
    Uniform paginated edge list (#473). Scope: edges whose (denormalized,
    source-side) memory, and the memory of each of whose nodes, the caller can
    read, AND-narrowed by the filter.
    orgRef follows hrn:node:hadronmemory.com:specs:cor:api:100:01 (member -> scope, non-member -> empty page,
    no disclosure, no admin bypass). Deterministic loc-ascending order
    (id tiebreak); limit default 20 / cap 200; limit: 0 -> count only.
    """
    edges(filter: EdgeFilter, orgRef: ID, limit: Int, offset: Int): EdgesPage!

    """
    Batch read (spec cor:api:040) — the full node projection (select any Node
    fields, including content + edges) for MANY nodes in one call, eliminating
    the N+1 of one node(ref:) per node (e.g. 'spec lint --all'). Provide EITHER
    'refs' (explicit set, returned in input order) OR 'memory' + 'locPrefix'
    (subtree, loc order) — not both. Each entry of 'refs' is a primary key OR a
    fully-qualified node URN (cor:api:140), so a URN-holding caller batches in
    ONE call instead of resolving each ref first. The split on a bad ref is by
    KIND, not by luck: a ref whose SHAPE is wrong errors the call — a malformed
    or unqualified / relative ref (URN_NOT_QUALIFIED) or a URN of the wrong
    entity type, e.g. 'hrn:mem:...' (BAD_USER_INPUT). The refusal names the
    FIRST bad ref of either kind by its 0-based index in 'refs' as sent, before
    any duplicate is collapsed — the message ends '(the ref at index N)' and
    the error carries 'extensions.index' (an integer; first occurrence in the
    order sent); an earlier malformed ref is named before a later wrong-type
    one and the reverse. A federated URN keeps its own typed refusal, which
    carries no index. A well-formed ref that names nothing
    the caller may read comes back in 'unavailable'. A caller mistake stays
    loud instead of hiding among denials. Per-node access is applied
    independently AFTER resolution: denied or missing refs come back in
    'unavailable' and never fail the call. Bounded by hard caps — over the
    node-count cap throws BAD_USER_INPUT; over the response-size cap returns a
    partial result with 'truncated: true' and the dropped refs in 'omitted'
    (never a silent short read). Node content is returned raw — Mustache
    templates are NOT compiled (unlike the single-node 'node' read), since this
    is a bulk source read for lint / audit / migration and compiling per node
    would re-introduce the N+1 it eliminates.
    Requested edge fields share a 2000-row budget for this batch result; exceeding
    it returns BAD_USER_INPUT. Read large edge sets through the paged edges query.
    Unselected edges and endpoint bodies are not prefetched by the batch read.
    A ref ending in '#data' reads its node exactly as node(ref:) does (#6641):
    the ref as given first, then the address without '#data'. 'unavailable' and
    'omitted' echo the caller's own string, '#data' included, and a node named
    both plainly and by '#data' is returned once, at its first position.
    """
    nodeBatch(refs: [ID!], memory: ID, locPrefix: String): NodeBatchResult!

    """
    Revision history for a node, most recent first.

    Accepts the node's ID or URN. Access-gated on the node's memory: a node
    whose memory the caller can't read returns an empty list (no existence
    disclosure).

    #8601: a limit over 200 is served as 200 (never a refusal); default 20, a negative limit is an empty list. To read
    past 200, page with nodeRevisionsPage (offset, total, hasMore).
    """
    nodeRevisions(nodeRef: ID!, limit: Int): [NodeRevision!]!
    """
    #2517 — the audit entries a HARD delete left on this node when it removed edges the node held to the deleted
    target, newest first (default 20). A separate record, never a NodeRevision: revisions stay snapshots of the node's
    own fields. A soft delete keeps its edges and records nothing. Same read gate as nodeRevisions; a node you cannot
    read returns an empty list. hrn:node:hadronmemory.com:specs:cor:dmo:010:04

    #8601: no upper bound on limit, unlike nodeRevisions and nodeUsage (capped at 200): this field has no page sibling or
    offset, so a cap would leave rows past it unreachable (the CLI documents no upper bound on --limit).
    """
    nodeEdgeRemovals(nodeRef: ID!, limit: Int): [NodeEdgeRemoval!]!
    """
    #8609 (slice of #2212) - \`nodeEdgeRemovals\` as a page: the same read gate (a miss or an unreadable node is an
    empty page), the same memory gate applied before counting, so \`total\` and the pages hold only entries you may
    read, and the same masking of the deleted target's loc and the edge's loc. Newest first with an id tiebreak.
    Default 20 per page, at most 200; a negative offset is 0. \`nodeEdgeRemovals\` is unchanged.
    """
    nodeEdgeRemovalsPage(nodeRef: ID!, limit: Int, offset: Int): NodeEdgeRemovalPage!
    """
    #2212 - \`nodeRevisions\` as a page: the same access gate (a miss or an unreadable node is an empty page),
    with the snapshot-memory gate applied before counting, so \`total\` and the pages hold only snapshots you
    may read and never fall short near the limit. Newest first with an id tiebreak. Sizes as \`tickersPage\`.
    """
    nodeRevisionsPage(nodeRef: ID!, limit: Int, offset: Int): NodeRevisionPage!
    "#1591 — the tamper check: recompute the node's approval hash from its current title/abstract/content and compare it with the approval on record. A pure read; an encrypted memory needs its session key (SESSION_EXPIRED otherwise)."
    verifyNode(nodeRef: ID!): NodeIntegrityCheck!
    "#1632 — one signing request; null when unknown or when its node is not readable to the caller."
    signingRequest(id: ID!): SigningRequest
    "#1591 — the tamper check over every live node of a memory (ID or fully-qualified URN)."
    verifyMemoryNodes(memoryRef: String!): MemoryIntegrityReport!

    "#1606 — the discussion on a node (ID or URN), newest thread first. Read-gated on the node's memory; an unreadable or missing node is COMMENT_TARGET_NOT_FOUND."
    commentThreads(targetRef: ID!, state: [CommentThreadState!], limit: Int = 20, offset: Int = 0): CommentThreadPage!
    "#1606 — one comment by ID or URN; null when missing or unreadable."
    comment(ref: ID!): Comment

    """
    A single node-revision snapshot by its id (#617 Display).

    Access-gated on the snapshot's node memory (read): null when the revision
    does not exist OR the caller cannot read the node's current memory OR the
    memory the snapshot was captured in (per-snapshot gating mirrors
    nodeRevisions — a moved node keeps its id, so a snapshot may belong to a
    memory the caller cannot read). A soft-deleted node is also null (its
    history drops out of every read surface). Null, never an error, so there
    is no existence disclosure.
    """
    nodeRevision(nodeRevRef: String!): NodeRevision

    """
    Aggregated usage counts per node and type for a memory.

    Accepts the entity's ID or URN.

    #5607 (hrn:node:hadronmemory.com:specs:cor:dmo:080:02): a node's read count includes its reads older than 90
    days, which are kept as daily per-node counts after their events are deleted. The totals do not change when
    reads are folded.
    """
    memoryUsageSummary(memoryRef: ID!): [UsageSummaryEntry!]!
    """
    #9341 (#2213 S5) - \`memoryUsageSummary\` as a page with the real total (hrn:node:hadronmemory.com:specs:cor:api:120:04): one row per node and
    event type, the same gate (a denied and a missing memory throw the same error) and the same rows in the same order (node loc, then event
    type). \`limit\` defaults to 20, 0 returns the count only, a negative limit is 0 and a limit over 200 is served as 200 (never refused).
    \`offset\` below 0 is 0.
    """
    memoryUsageSummaryPage(memoryRef: ID!, limit: Int, offset: Int): UsageSummaryEntryPage!


    """
    Fetch a single Memory (org member, shared-read gate, or platform ADMIN).
    Missing and unreadable refs both return null without an error, so a caller
    cannot use this field to test whether a private memory exists. Malformed
    refs still fail as caller errors, and operational faults still propagate.

    'ref' accepts the entity's ID or URN.
    """
    memory(ref: ID!): Memory

    """
    Uniform paginated memory list (#473) — replaces myMemories,
    publicMemories, and orgSystemMemories.

    Default scope: the caller's union — (1) their OWN personal/private
    memories (always; they are user-owned and show in every org context),
    (2) memories their member orgs own, (3) memories their member orgs
    subscribe to, (4) their OWN per-user Agent memories (#5026,
    hrn:node:hadronmemory.com:specs:cor:api:120:03: listed to their owner like
    any other user-owned memory, and to nobody else in this default list; a
    personal one its owner shared appears in the grantee's
    filter.sharedWithMe slice like any other share, #5389).
    App-key callers get the union of their installed Agents' memory items.
    A pure App key's list also holds every memory its App's links let it read
    (#5272, hrn:node:hadronmemory.com:specs:cor:api:120:03), judged at the call
    by the same rule as its reads, so a lapsed link leaves the list.

    filter.visibility: PUBLIC selects the public marketplace slice instead
    (every PUBLIC memory — the old publicMemories). filter.memoryClasses
    restricts to exactly the listed classes; omitted, the noisy agent system
    class is hidden by default (pass it explicitly to surface system
    memories, e.g. the old orgSystemMemories = orgRef + memoryClasses:
    [system]).

    orgRef follows hrn:node:hadronmemory.com:specs:cor:api:100:01: member -> the "active organization" view
    (own personal/private + that org's owned + subscribed memories);
    non-member -> empty page, no existence disclosure, no admin bypass.

    Name-ascending order (id tiebreak); limit default 20 / cap 200;
    limit: 0 -> count only.
    """
    memories(filter: MemoryFilter, orgRef: ID, limit: Int, offset: Int): MemoriesPage!

    """
    #3456 (hrn:node:hadronmemory.com:specs:cor:api:090:05): one page of the distinct next loc segments
    under parentLoc ("" for the root), including a branch with no node of its own. Reads over exactly
    the nodes findNodes would read for the same memories with no query: the same readable set, access
    intersection, defaults and inheritance. memoryRefs (each an ID or URN) is required and non-empty (an empty list is
    BAD_USER_INPUT); when no entry survives the gate the answer is the empty page, never the caller's
    default scope. An unreadable, unresolvable or empty memory, and a parent with nothing at or under
    it, all give the identical empty page. Rows are grouped by memory id; inside a memory, node-backed
    segments with a position come first by position, then every other segment by name.
    Default page 20, cap 200 (larger is served as 200); after is the previous page's endCursor.

    #5639: browsing shows every node type by default, system and chat-message included, unlike search
    (findNodes leaves those two out unless asked). nodeTypes narrows the read to those types: a branch
    appears only when at least one of its nodes has a listed type. It validates like NodeFilter.nodeTypes
    (hrn:node:hadronmemory.com:specs:cor:api:090:02): exact values, an empty list or more than 20 entries is
    BAD_USER_INPUT, the comment type is refused, null is omitted. Soft-deleted and comment nodes and the
    SYSTEM memory class stay left out as before.
    """
    memoryLocSegments(memoryRefs: [ID!]!, parentLoc: String!, limit: Int, after: String, nodeTypes: [String!]): LocSegmentsPage!

    """
    #589 (hrn:node:hadronmemory.com:specs:cor:api:020:01): the nodes of one memory whose stored file path patterns,
    properties.appliesWhen.changedPathGlobs, match any of paths. In a pattern "*" matches within one "/" segment, "**"
    as a whole segment matches any number of segments, "?" matches one character other than "/", and every other
    character matches itself, case-sensitive over the whole path. parentRel (a loc, or a node URN of the same memory)
    limits the search to that node and its subtree. A node whose stored patterns are unusable (not a list of strings,
    more than 100 patterns, or one over 1024 characters) is listed in skipped and does not fail the call. A memory the
    caller cannot read is MEMORY_NOT_FOUND. BAD_USER_INPUT: no paths or more than 1000, a path that is empty, longer
    than 1024 characters or starts with "/", more than 1000 nodes carrying patterns in the searched scope, or patterns
    too costly to match.
    """
    matchPaths(memoryRef: ID!, paths: [String!]!, parentRel: String): MatchPathsResult!

    """
    Slim, paginated node list for rendering a memory's graph view (issue #466).
    Returns ONLY the fields a node-link graph draws (id, loc, name, nodeType,
    tags) — no content / abstract / data / tokens / edges — so the payload is a
    fraction of the full node fragment. The graph view loads this to completion
    (page by page) and renders nodes, THEN loads memoryEdges to draw the links.

    memoryRef accepts the memory's ID or URN; a memory the caller can't read
    returns an empty page (total 0, no existence disclosure). Paged via limit
    (default 20, hard-capped 2000) + offset; total is the memory's full node
    count so the client can show "N of M" and know when it has paged them all.
    limit: 0 returns an empty page with just the total — the cheap "how big is
    this memory" node count. Deterministic loc-ascending order so offset paging
    never drops/duplicates.

    Cursor paging (#471, hrn:node:hadronmemory.com:specs:cor:api:120:05 and hrn:node:hadronmemory.com:specs:cor:api:110:01): after takes the
    previous page's nextCursor and continues after the last row that page returned, in loc then id order, so a
    node inserted or deleted between two pages (the anchor row included) is never skipped or repeated; offset
    paging stays alongside it, unchanged. The cursor is opaque, authenticated and bound to this list and this
    memory; a malformed, modified or mismatched one is refused BAD_USER_INPUT, the same whatever it points at.
    after together with any offset (0 included), or with a limit of 0 or less, is BAD_USER_INPUT before
    anything is read. A cursor carries no authority: the read gate runs on every page. nextCursor is null exactly
    when no row remains on a page that asked for rows (a count-only page, limit 0, is refused with after and has none); total is exact on every page.

    Temporarily OFF by default (#2990, server env GRAPH_VIEW_DISABLED): every memory,
    readable or not, answers the empty page (nodes [], total 0) without a read, with or without a cursor.
    """
    memoryNodes(memoryRef: ID!, limit: Int, offset: Int, after: String): GraphNodesPage!

    """
    Slim, paginated edge list for a memory's graph view (issue #466) — phase two
    after memoryNodes. Returns endpoint IDs only (sourceId/targetId); the client
    already holds the nodes by the time it draws edges, so it maps id -> node
    itself. Scoped by the edge's denormalized memoryId (edges whose SOURCE is in
    the memory); a cross-memory edge may reference a target outside this memory,
    which the client drops as a dangling endpoint. An edge whose target is in a
    memory the caller cannot read is left out, and total counts only the edges
    returned. Same access gate, paging, and
    deterministic loc-ascending order as memoryNodes (loc then id), and the same after cursor and
    nextCursor (#471, hrn:node:hadronmemory.com:specs:cor:api:120:05): the cursor is bound to the edge
    list, not the node list. Temporarily OFF by default like memoryNodes (#2990): the empty page
    (edges [], total 0) for every memory.
    """
    memoryEdges(memoryRef: ID!, limit: Int, offset: Int, after: String): GraphEdgesPage!

    """
    Spec 049 Phase 2 — the uniform single-scope read (cor:api:120). 'ref' is
    the scope's ID (a Scope has no URN yet). Null when missing OR when you may
    not read it — no existence disclosure. Read gate: an org scope to that
    org's members, an App scope to the App's participants, an Agent scope to
    whoever may read the Agent.
    """
    scope(ref: ID!): Scope

    """
    #6784 — a group memory's member list, paged (default 20, above 200 served as 200) in createdAt then userId order.
    The audience is that of Memory.members: a current member, an ADMIN or OWNER of the organization that owns the
    memory (a person's own credential: not an App key, a run or an impersonation), a platform ADMIN or OWNER. A member
    or a platform ADMIN or OWNER must also be able to open the memory's record (an impersonation bound to one
    organization does not list another organization's memory); the organization ADMIN or OWNER arm needs no more.
    A missing, deleted or unreadable memory answers MEMORY_NOT_FOUND alike; a memory of another class the caller can
    open answers an empty page. MemoryMember.memory applies the memory's own gate, so it may be null for this caller.
    """
    memoryMembers(memoryRef: ID!, limit: Int, offset: Int): MemoryMembersPage!

    """
    #1325 — a memory's config, for the memory's managers only. For anyone else,
    and for a missing memory, the same MEMORY_NOT_FOUND.
    """
    memoryConfig(memoryRef: ID!): MemoryConfig!

    "#1325 part (c) — one template you manage, by id; null for anything else, including a missing or deleted one."
    memoryConfigTemplate(ref: ID!): MemoryConfigTemplate

    """
    #1325 part (c) — the templates you manage, name-ascending. Default page 20,
    at most 200; limit 0 returns the count only.
    """
    memoryConfigTemplates(filter: MemoryConfigTemplateFilter, limit: Int, offset: Int): MemoryConfigTemplatesPage!

    """
    Spec 049 Phase 2 — paginated list of the scopes you may read, optionally
    narrowed by owner, by an App's resolution context, by name, and by the
    hrn:node:hadronmemory.com:specs:cor:api:100:01 orgRef (member-gated, no admin bypass; non-member ⇒ empty
    page). Name-ascending (id tiebreak); limit default 20 / cap 200; limit: 0
    ⇒ count only.
    """
    scopes(filter: ScopeFilter, orgRef: ID, limit: Int, offset: Int): ScopesPage!

    """
    Spec 049 Phase 2 — explain a scope for YOU. Pass scopeRef, or a bare name
    plus appRef (a name is unique only per owner, so it resolves in an App's
    context: App › Agent › organization, never unioned — two installed Agents
    each owning the name is SCOPE_NAME_AMBIGUOUS and you choose by scopeRef).
    Returns the readable memories in order, the dropped COUNT, the shadowed
    scopes, and with \`loc\` which memory would win for that address.
    """
    scopeExplain(scopeRef: ID, name: String, appRef: ID, loc: String): ScopeExplanation

    """
    v2 (spec 006) — memory-addressed listing. Returns every asset
    attached to the memory; the gate is the memory's read access. The
    replacement for agentAssets in the v2 surface.

    Set mine: true to narrow to the caller's own uploads — a filter on
    top of the read gate, not a substitute for it.

    Accepts the entity's ID or URN.
    """
    memoryAssets(
      memoryRef:      ID!
      mimeType:       String
      skip:           Int = 0
      count:          Int = 20
      includeDeleted: Boolean = false
      mine:           Boolean = false
      "Order by these fields (#603); left out, null or empty keeps newest first."
      sort:           [AssetSortInput!]
    ): AssetListResult!

    """
    Cross-memory asset list (#891) — every file the caller can reach,
    which is every asset held by a memory they can read. The uniform
    find-many surface for assets (spec cor:api:120); memoryAssets stays
    as the per-memory one.

    The three tabs of a top-level Assets section are filters over this,
    not separate queries: mine: true, no filter, and orgRef respectively.
    """
    assets(
      filter: AssetFilter
      orgRef:  ID
      limit:  Int = 20
      offset: Int = 0
      "Order by these fields (#603); left out, null or empty keeps newest first."
      sort:   [AssetSortInput!]
    ): AssetsPage!

    """
    Mint a short-TTL presigned GET URL for an asset. Default TTL
    5 minutes; ceiling 1 hour. Gated on the holding memory's read
    access and on scan_status = CLEAN.
    """
    assetDownloadUrl(assetId: ID!, ttlSeconds: Int = 300): AssetDownloadUrl!

    """
    The next sibling node under a parent, ordered by seq (#817) — the GraphQL
    twin of amalit_get_next_node, so guided reading order is no longer MCP-only.

    parentRef / currentRef take a node PK or a fully-qualified URN
    (cor:api:140). Omit currentRef to get the FIRST child.

    Order: seq ascending; a NULL seq sorts LAST, after every explicitly ordered
    sibling; ties break on loc ascending. Identical to the MCP tool, so the two
    surfaces cannot present different reading orders.

    Returns null at the end of the sibling chain, and for a parent that does
    not exist or the caller cannot read — denied and missing are indistinguishable. A
    currentRef that is not among the parent's direct children is likewise null
    rather than an error, so it cannot probe a node's parentage. A MALFORMED
    ref still throws: a shape error discloses nothing about what exists.

    Stateless — this is a next-sibling read, not a session-backed cursor.
    """
    nextNode(parentRef: ID!, currentRef: ID, raw: Boolean): Node

    """
    Memory health audit (#819) — the GraphQL twin of amalit_validate, which was
    MCP-only, so the CLI, the portal and CI had no way to answer "is this
    memory healthy?".

    Every check is over server-owned state a client cannot compute:
    abstractOriginHash vs current content, embedding_failed_at (not projected
    on Node at all), and property-schema conformance. So unlike other gaps
    there is no slow client-side fallback.

    Returns TYPED findings so a caller can branch. Gate health and CI on ok,
    which accounts for both problems and skipped checks. findings is capped
    by limit (default 200, max 1000); totalFindings reports the full problem
    count before truncation, excluding informational declarations. Read gate
    as the rest of the memory reads.
    """
    validateMemory(memoryRef: ID!, limit: Int): MemoryValidationResult!

    """
    #5736 (hrn:node:hadronmemory.com:specs:cor:api:280:01): whether ONE node conforms to its memory's declared schema,
    without scanning the memory: validateMemory's findings are capped at 1000, so a node's own violation can be cut off
    there. The verdict is the one validateMemory records as its SCHEMA finding. nodeRef is a node id or a fully-qualified
    URN. Missing, deleted and unreadable all raise NODE_NOT_FOUND (the node-content read gate validateMemory uses; a
    reader admitted only through a branch grant is refused, as validateMemory refuses them the memory).
    """
    checkNodeSchema(nodeRef: ID!): NodeSchemaCheck!
  }

  "Instruction claim for one act, recorded rather than verified for authorship, recency or reuse; the holder answers for the claim (hrn:node:hadronmemory.com:specs:cor:dmo:050:12)."
  enum ActInstructionKind { TEAM_CHAT_MESSAGE TASK LIVE_CHAT }
  "A typed instruction reference, never instruction text."
  input ActInstructionInput {
    kind: ActInstructionKind!
    "TASK and TEAM_CHAT_MESSAGE use a caller-readable same-App URN, including one the worker authored. LIVE_CHAT is a self-asserted opaque client address, 1-512 UTF-16 code units, without whitespace. A person's present claim is validated too, but never recorded as an instructed act."
    ref: String!
  }

  extend type Mutation {

    "Restore one retained deleted node in a live memory you can read and write. Restore deleted ancestors first; governed nodes, comments, compiled boot prompts and protected internal addresses refuse. Does not restore descendants or revisions. hrn:node:hadronmemory.com:specs:cor:acl:130:02"
    restoreNode(nodeRef: ID!): Node!

    """
    Create a single node. Rejects with NodeLocConflictError when a live node
    already exists at (memoryId, loc) — creating is create-only (spec 039
    Phase 0 D1); a soft-deleted node at the target loc is resurrected.
    'name' is required on creation, unlike updateNode. Target an explicit
    memoryId, or use install to create in an App's Agent install memory;
    supplying both targets is BAD_USER_INPUT.
    Include tags (#2040): content may carry {{> target settings}} tags. Writes
    that make a tag malformed refuse INVALID_INCLUDE; a tag the write adds or
    changes whose target is missing, deleted or not readable by the writer
    refuses INCLUDE_TARGET_UNAVAILABLE (one error for all three; tags already
    stored are not re-checked, #2041); and one that would make the node include
    itself INCLUDE_CYCLE; nothing is written. A chain deeper than 10 is not
    refused: it saves, and reads show the broken-include notice past level 10
    (#2134). Each tag's target gets a derived edge
    (governed kind INCLUDE) that only the content owns: editing or deleting it
    directly refuses INCLUDE_EDGE_DERIVED.
    """
    createNode(input: CreateNodeInput!): Node!

    """
    #1201 — the CREATE door for the spec kind. A write that would produce a
    node with role: 'spec' or a dotted 'spec.*' sub-role must come through here; the generic createNode
    refuses it.

    PURE ROUTING: it validates nothing and knows nothing beyond which kind it is
    the door for. The authoring RULES stay in the tool that owns them ('amalit
    spec', 'amalit coding'), which is a closed-list exception on the audience
    ground.

    STRENGTH: DILIGENCE. This is the intended authoring door for spec tools (#1152); the server does not attest which client binary called it. A determined caller may omit the label, and a citation resolves without it. Specs are deliberately not treated as a security concern; the destructive half is closed by #1182/#1184, which made createNode mint-or-refuse and race-safe.

    Exempt from its OWN kind only — it is fully subject to every other kind and
    to Channel address protection, so it cannot forge a chat message.
    Deliberately NOT an MCP tool: an agent's node surface is amalit_create_node,
    which refuses, and that absence is the mechanism rather than an oversight.
    """
    createSpecNode(input: CreateNodeInput!): Node!


    """
    #1201 — the UPDATE door for the spec kind, and the counterpart of
    createSpecNode. Same posture: pure routing, exempt from its own kind only,
    not an MCP tool.

    It is needed because the gate reads the RESULTING state: editing a node that
    already carries this kind still produces one, so the generic updateNode
    refuses it even when the edit touches neither signal. That is the point — a
    spec node must not be rewritable through the generic surface.

    Identical to updateNode otherwise, selectors included ('id' XOR 'memoryId' +
    'loc'); it never creates and never moves.
    """
    updateSpecNode(input: UpdateNodeInput!): Node!

    """
    #1201 — the CREATE door for the review kind. A write that would produce a
    node with role: 'review' or a dotted 'review.*' sub-role must come through here; the generic createNode
    refuses it.

    PURE ROUTING: it validates nothing and knows nothing beyond which kind it is
    the door for. The authoring RULES stay in the tool that owns them ('amalit
    spec', 'amalit coding'), which is a closed-list exception on the audience
    ground.

    STRENGTH: SECURITY. A review is not coding-specific — any work performed can be reviewed, and a review may be a SAFETY CHECK. So an attacker can modify a work assignment AND remove the reviews meant to catch that. Omitting the label is self-defeating in its own way: an unlabelled check is invisible to the review tooling, so it is not a check.

    Exempt from its OWN kind only — it is fully subject to every other kind and
    to Channel address protection, so it cannot forge a chat message.
    This mutation is not itself an MCP tool; its MCP counterpart is the
    deliberate amalit_create_review tool, separate from amalit_create_node,
    which refuses (#1301 names it in the refusal).
    """
    createReviewNode(input: CreateNodeInput!): Node!

    """
    #1201 — the UPDATE door for the review kind, and the counterpart of
    createReviewNode. Same posture: pure routing, exempt from its own kind only;
    its MCP counterpart is amalit_update_review.

    It is needed because the gate reads the RESULTING state: editing a node that
    already carries this kind still produces one, so the generic updateNode
    refuses it even when the edit touches neither signal. That is the point — a
    review node must not be rewritable through the generic surface.

    Identical to updateNode otherwise, selectors included ('id' XOR 'memoryId' +
    'loc'); it never creates and never moves.
    """
    updateReviewNode(input: UpdateNodeInput!): Node!

    """
    #1201 — the CREATE door for the task kind. A write that would produce a
    node with isRunnable: true must come through here; the generic createNode
    refuses it.

    PURE ROUTING: it validates nothing and knows nothing beyond which kind it is
    the door for. The authoring RULES stay in the tool that owns them ('amalit
    spec', 'amalit coding'), which is a closed-list exception on the audience
    ground.

    STRENGTH: CAPABILITY. The only one of the three whose gate cannot be evaded by omission, which is why it carries the security case. It keys on 'isRunnable' rather than on 'role': a label is caller-set and freely dropped, while omitting the capability means the node does not run. The threat is a memory shared with someone who authors a runnable node that reads the owner's data when the OWNER runs it (#1202).

    Exempt from its OWN kind only — it is fully subject to every other kind and
    to Channel address protection, so it cannot forge a chat message.
    This mutation is not itself an MCP tool; its MCP counterpart is the
    deliberate amalit_create_task tool, separate from amalit_create_node,
    which refuses (#1301 names it in the refusal).

    #4864 — with index, the SAME door also writes the task's tasks-index
    edge, in its one transaction: the new node and one edge from it to the node
    the Agent's tasksIndexRef names, labelled index.trigger, stored by id
    (hrn:node:hadronmemory.com:specs:cor:dmo:050:15). Either both exist or neither
    does. The node must be created in the Agent's own system memory, which is
    also where the index must lie: an Agent with no pointer, an index elsewhere,
    an existing loc and an unknown or unreadable Agent each refuse and write
    nothing. Refusals that read only the input (a malformed loc, a blank trigger,
    a skill the lint refuses) come first and disclose nothing; then the memory's
    read and write checks and the task writer level
    (hrn:node:hadronmemory.com:specs:cor:acl:010:03), so none of the refusals
    that read the Agent or the memory tells a caller who may not write the memory
    anything about it. With skill, it also writes an enabled properties.exports.claudeSkill
    block with the given name and description, validated by the skill lint; by
    default no block is written. Neither argument sets a role; without both the
    door behaves exactly as before.
    """
    createTaskNode(input: CreateNodeInput!, index: TaskIndexInput, skill: TaskSkillExportInput): Node!

    """
    #1201 — the UPDATE door for the task kind, and the counterpart of
    createTaskNode. Same posture: pure routing, exempt from its own kind only;
    its MCP counterpart is amalit_update_task.

    It is needed because the gate reads the RESULTING state: editing a node that
    already carries this kind still produces one, so the generic updateNode
    refuses it even when the edit touches neither signal. That is the point — a
    task node must not be rewritable through the generic surface.

    Identical to updateNode otherwise, selectors included ('id' XOR 'memoryId' +
    'loc'); it never creates and never moves.

    #1291 — 'mergeExports: true' makes the WHOLE 'input.properties' bag a PATCH
    (not only 'exports') instead of a replacement: named top-level keys are replaced whole, except 'exports', which
    merges per host and per field ('null' removes a host); unnamed keys stay.
    It is the merge 'updateNodeProperties' applies, run under the node's lock on
    the row read after it, so two concurrent patches to different hosts both
    land. The gate, task and schema validation judge the MERGED result;
    'expectedRevision' still applies; who may write is unchanged. 'properties'
    must then be an object (anything else is BAD_USER_INPUT). Omit or pass false
    for today's whole-bag replace. Only this door has it.
    """
    updateTaskNode(
      input: UpdateNodeInput!
      """
      Treat the whole 'input.properties' as a patch (unnamed keys kept; 'exports' merged per host and field) instead of replacing the bag. Default false.
      """
      mergeExports: Boolean
    ): Node!

    """
    Update an existing node. Identify it by 'id' (PK or fully-qualified node
    URN) XOR the ('memoryId', 'loc') combo, or by ('install', 'loc') for an
    App's Agent install memory. Supplying install together with id or
    memoryId is BAD_USER_INPUT; the ordinary selectors remain mutually
    exclusive and one selector is required. Rejects with NODE_NOT_FOUND when the target
    does not exist; updateNode never creates and never moves (relocation is
    moveNode's job, D3). Every content field is optional — omitted fields are
    preserved ('name' included, D4; 'abstract' keeps its omit/null/string
    contract; omitted 'tags' are preserved, issue #235).
    Include tags (#2040): content may carry {{> target settings}} tags. Writes
    that make a tag malformed refuse INVALID_INCLUDE; a tag the write adds or
    changes whose target is missing, deleted or not readable by the writer
    refuses INCLUDE_TARGET_UNAVAILABLE (one error for all three; tags already
    stored are not re-checked, #2041); and one that would make the node include
    itself INCLUDE_CYCLE; nothing is written. A chain deeper than 10 is not
    refused: it saves, and reads show the broken-include notice past level 10
    (#2134). Each tag's target gets a derived edge
    (governed kind INCLUDE) that only the content owns: editing or deleting it
    directly refuses INCLUDE_EDGE_DERIVED.
    """
    updateNode(input: UpdateNodeInput!): Node!

    """
    #332 — apply ONE shared classification patch (nodeType, tags, objectType, seq) to an explicit list of at most 50
    nodes, with one shared reason and an optional dry run. Every gate of updateNode applies per node; a refused node is
    SKIPPED (with that gate's code) and never fails the batch. Not all-or-nothing. A node that is missing, deleted or not
    visible to the caller is UNAVAILABLE (one answer). One authoredWith claim covers the whole batch (see
    UpdateNodesInput.authoredWith): a node whose role rule names an author task passes only when that is the claimed task,
    otherwise it is SKIPPED, and a changed ungoverned node's authorship stamp reads unknown, as on a single MCP update (a
    seq-only change keeps the stamp: seq is ordering, not authored content). A server fault on one node fails the call with
    an error rather than reporting that node as SKIPPED; the nodes handled before the fault stay written (each node is its
    own transaction) and the error does not list them. Run with dryRun: true first to see each node's outcome before
    writing; a dry run cannot rule such a fault out (#6972).
    """
    updateNodes(input: UpdateNodesInput!): UpdateNodesResult!

    """
    Shallow-merge a JSON patch into a node's 'data' bag. The supplied JSON's
    top-level keys are written over the node's existing 'data' (the patch
    wins on key collision); keys the patch doesn't mention are preserved.
    If the node has no 'data' yet, the supplied JSON becomes its 'data'
    verbatim. 'data' must be a JSON object (not an array or scalar). 'nodeRef'
    is a node ID or fully-qualified URN. Honors the same single-write
    invariants as updateNode (per-memory write auth, encryption, revision
    history, git mirror). Returns the updated node.
    """
    updateNodeData(nodeRef: ID!, data: JSON!, reason: String, authoredWith: AuthoredWithInput): Node!

    """
    #742 - Shallow-merge a JSON patch into a node's structured 'properties'
    (the schema-governed JSONB column, DISTINCT from 'data'). The patch's
    top-level keys are written over the node's existing 'properties' (patch
    wins on collision); unmentioned keys are preserved; a node with no
    'properties' takes the patch verbatim.

    ONE EXCEPTION (#1227): an OBJECT under 'exports' - the per-host skill
    export declarations, keyed by host (D12) - is applied as a JSON Merge
    Patch (RFC 7396), not replaced. Hosts and their fields merge recursively,
    a null member DELETES that host or field, and scalars/arrays replace. So
    '{exports: {codexSkill: {enable: false}}}' flips one flag and keeps the
    host's name, description and every other host, and
    '{exports: {codexSkill: null}}' removes that host. A non-object 'exports'
    in the patch (null, a scalar, an array) keeps the top-level rule and
    replaces the stored value. The merge runs under a per-node lock, so two
    callers writing different hosts at once both land - do NOT
    read-modify-write 'exports' client-side, which can lose a concurrent
    writer's host. 'properties' must be a JSON object
    (not an array or scalar). 'nodeRef' is a node ID or fully-qualified URN.
    On a schema-governed memory the MERGED result is validated against the
    memory's schema (BAD_USER_INPUT on a violation). 'properties' is plaintext
    at rest (never encrypted), so the merge + conformance check need no key —
    but the write still honors the same single-write invariants as updateNode
    (per-memory write auth, an active session on an encrypted memory, revision
    history, git mirror). Returns the updated node.
    """
    updateNodeProperties(nodeRef: ID!, properties: JSON!, reason: String, authoredWith: AuthoredWithInput): Node!

    """
    #745 — Object store: the legible sugar surface over structured storage.
    An object IS a node; these ops are thin projections onto createNode /
    updateNodeProperties / deleteNode, inheriting all their invariants
    (auth, encryption, schema conformance, revisions, atomic merge).

    Create an object in a collection. 'memoryRef' is a memory ID or
    fully-qualified URN (relative refs are rejected, spec 022). 'type' is the
    collection (node objectType); 'fields' are the flat, typed properties
    (validated against the memory schema when the collection is declared). The
    node's loc is auto-derived (<type>:<key ?? generated-id>) and hidden; pass
    'key' for a human-meaningful id (a single segment, no ':'), 'name' to
    override the derived node name. Reserved object field names: id, type;
    these cannot be supplied in fields. Returns the flat object.
    """
    createObject(memoryRef: String!, type: String!, fields: JSON!, key: String, name: String): JSON!

    """
    Merge fields into an existing object (server-side atomic shallow merge +
    schema conformance on the result). 'ref' is the object id (or node URN);
    'fields' wins on key collision, unmentioned keys preserved. Returns the
    updated flat object. The merge is shallow for EVERY field, including one
    named 'exports': the per-host merge-patch updateNodeProperties applies to
    'properties.exports' (#1227) is a node-level skill-declaration rule and
    does not apply to object fields.
    """
    updateObject(ref: ID!, fields: JSON!, reason: String): JSON!

    """
    Delete an object (soft by default; 'hard: true' removes the row). 'ref' is
    the object id (or node URN). Returns true on success.
    """
    deleteObject(ref: ID!, hard: Boolean): Boolean!

    """
    Bulk search-and-replace text across selected nodes (literal or regex).
    Honors per-memory write auth, encryption, revision history, abstract
    staleness, and re-embedding. Supports dryRun preview.
    """
    searchReplaceInNodes(input: SearchReplaceInNodesInput!): SearchReplaceResult!

    """
    Delete a node identified by 'nodeRef' (a node ID or fully-qualified URN;
    #542). Soft-delete by default (sets deletedAt; the node disappears from
    reads, matching the amalit_delete_node MCP tool). Pass hard: true to
    remove the row entirely (cascades edges + NodeRevision via FK) —
    irreversible. #391. A re-delete of an already soft-deleted node is
    idempotent (the ref resolves through the tombstone).

    If the node has descendants (nodes under its loc prefix), a plain delete
    REFUSES with NODE_HAS_DESCENDANTS (carrying the count) rather than silently
    orphaning the subtree — parity with the amalit_delete_node MCP tool. Pass
    recursive: true to delete the node's whole loc-subtree — the node at its loc
    PLUS every descendant, matched on ':' path boundaries (so deleting 'auth'
    does not touch 'authoring'). The subtree lives in one memory, so the single
    write-access check covers it; 'hard' applies to the whole subtree.

    A hard delete cascades edges on both endpoints via FK. If any affected node
    is on an edge that bridges this memory to another, the hard delete REFUSES
    with CROSS_MEMORY_EDGES (the caller may not own the other memory) unless
    cascadeCrossMemoryEdges: true. A non-recursive soft re-delete of an already
    soft-deleted node is an idempotent no-op that preserves its audit stamp.
    """
    deleteNode(nodeRef: ID!, hard: Boolean, recursive: Boolean, cascadeCrossMemoryEdges: Boolean): Boolean!

    """
    Restore a node to a previous revision (#617).

    Default (truncate: false): snapshots the CURRENT node state into history
    first, then restores the node's fields to the revision — non-destructive,
    the restore itself becomes undoable.

    truncate: true: restores the node's fields to the revision AND deletes
    every NodeRevision NEWER than the selected one (createdAt strictly greater),
    WITHOUT creating a pre-restore snapshot. Boundary is EXCLUSIVE of the
    selected row: the selected revision is KEPT and becomes the new baseline
    (the most-recent snapshot afterward); its era and older survive. The live
    revision counter still advances monotonically for the restore itself.
    Restore + truncate run in one transaction (atomic).

    A revision kept from a shared personal memory the node has since left is
    restored by that memory's owner alone: a share grantee, reader or writer,
    is refused FORBIDDEN (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    """
    restoreNodeRevision(nodeRevRef: String!, truncate: Boolean = false): Node!

    """
    Delete a single node-revision snapshot by reference (#617, #4138): nodeRevRef is a revision URN
    (hrn:noderev:...) or a revision id, resolved per hrn:node:hadronmemory.com:specs:cor:api:140:00.
    Auth: the node's memory write access (as restoreNodeRevision). Throws NOT_FOUND for an unknown,
    malformed or unreadable reference alike (a non-reader never learns whether it exists), and for a soft-deleted memory;
    a soft-deleted node's revision is still deletable by id (cleanup, as clearNodeHistory) and is a missing ref by URN.
    """
    deleteNodeRevision(nodeRevRef: String!): Boolean!

    """
    Set or clear the user-facing label on a revision snapshot (#620,
    NodeRevision.revLabel, 500-char cap). Omit revLabel to preserve; pass
    null to clear. Auth: the node's memory write access (as
    deleteNodeRevision) PLUS the nodeRevision query's read gates — it returns
    the full snapshot, so a soft-deleted node or a snapshot captured in an
    unreadable memory answers the same NOT_FOUND as an unknown id.
    """
    updateNodeRevision(nodeRevRef: String!, revLabel: String): NodeRevision!
    """
    #1332 (hrn:node:hadronmemory.com:specs:cor:dmo:160:01) — record the result of running the node's validation task on revision nodeRevision of the node. Advisory: it never edits the node or blocks a write, and a report for an older revision is stored as history without changing the current revision's state. validationTaskRef is the task the node's role rule names NOW (its id or node URN; read it from NodeRoleRule.validationTask) and validationTaskRevision the task revision that ran.

    Any writer of the node's memory may record one except the author of nodeRevision, decided from its authorship stamp: for HUMAN, that person acting as themselves through any credential is refused (a worker they hold may report); for TASK, a headless run whose entry task is the author task is refused (another run is CHECKED; any other caller is AUTHOR_UNKNOWN); with no stamp every writer is AUTHOR_UNKNOWN. The reporter is derived by the server (a run, a worker session, a person by user id, or an App key), never from the request.

    runId (1-200 characters) makes a retry idempotent: within this node in this memory, the same runId from the same reporter for the same nodeRevision and task revision returns the first report (replayed: true); any other use of it is CONTENT_VALIDATION_RUN_ID_CONFLICT, which carries nothing from the stored report.

    Refusals, in order, each writing nothing: NODE_NOT_FOUND (unreadable or missing memory, missing node); FORBIDDEN (not a writer); SESSION_NOT_BOUND (the request named a session that is not one of the caller's open sessions); CONTENT_VALIDATION_REPORTER_UNKNOWN; CONTENT_VALIDATION_NODE_REVISION_INVALID (newer than the current revision); CONTENT_VALIDATION_NOT_CONFIGURED (no validation task for the node's role); CONTENT_VALIDATION_WRONG_TASK for EVERY report from a caller who cannot read a validation task the rule names, whatever task and revision it names and whether or not that task is broken, so the later checks never run for that caller (a reference that no longer resolves, the task or its memory deleted, is TASK_BROKEN for every caller); CONTENT_VALIDATION_TASK_BROKEN; CONTENT_VALIDATION_WRONG_TASK (a task other than the one the node's rule names); CONTENT_VALIDATION_TASK_REVISION_INVALID (newer than the task's current revision); CONTENT_VALIDATION_REPORTER_IS_AUTHOR; CONTENT_VALIDATION_RUN_ID_CONFLICT. BAD_USER_INPUT for a malformed argument, and a retryable CONFLICT if the node changed during the call.
    """
    recordNodeContentValidationReport(
      nodeRef: ID!
      nodeRevision: Int!
      validationTaskRef: ID!
      validationTaskRevision: Int!
      outcome: NodeContentValidationOutcome!
      runId: String
    ): NodeContentValidationReportReceipt!
    """
    #1632 (hrn:node:hadronmemory.com:specs:cor:dmo:130:03) — ask for a node's current content to be signed. Any reader of the node may ask, agents included, never a host key (#6256, hrn:node:hadronmemory.com:specs:cor:agt:070:04: an App key that holds or ever held host:operate is refused FORBIDDEN before the node is looked up; the code is Proposed); agents never sign. expectedRevision, when given, must still be current (REVISION_MISMATCH). signerRef names one signer (a user id); omitted, any writer of the memory may sign. Refusals: NODE_NOT_FOUND, ENCRYPTED_MEMORY_NOT_APPLICABLE, and (hrn:node:hadronmemory.com:specs:cor:dmo:130:02) COMMENT_NOT_SIGNABLE, NODE_IS_PLACEHOLDER, REVISION_MISMATCH, SIGNER_NOT_FOUND, and (#1904) SIGNER_NOT_A_WRITER when the named signer may not write the node's memory (checked again when they sign or decline). No call takes an assertion: the signer signs on the server-hosted ceremony page (S2b-2).
    """
    requestNodeSignature(nodeRef: ID!, expectedRevision: Int, signerRef: ID): SigningRequest!
    "#1632 — withdraw an open signing request. Only the requester account, from any of its sessions (#10397; a worker session's credential withdraws only what its own worker requested, #1880), never a host key (#6256, hrn:node:hadronmemory.com:specs:cor:agt:070:04: FORBIDDEN before the request is looked up; the code is Proposed). Refusals (hrn:node:hadronmemory.com:specs:cor:dmo:130:03): SIGNING_REQUEST_NOT_FOUND, SIGNING_REQUEST_NOT_REQUESTER, SIGNING_REQUEST_ENDED (extensions.state)."
    withdrawSigningRequest(id: ID!): SigningRequest!

    """
    #1606 — start a thread on a node (hrn:node:hadronmemory.com:specs:cor:dmo:110). Needs write access to the
    target's memory. Commentable classes: app, knowledge, personal, group, system;
    private memories are not commentable. anchorRevision defaults to the target's current revision;
    an older one anchors there while its text is still retained. The anchor
    hash is computed by the server. Typed refusals: COMMENT_TARGET_NOT_FOUND,
    COMMENT_FORBIDDEN, COMMENT_TARGET_IS_COMMENT, COMMENT_MEMORY_NOT_COMMENTABLE,
    COMMENT_OPEN_THREAD_EXISTS, COMMENT_ANCHOR_REVISION_INVALID,
    COMMENT_ANCHOR_REVISION_UNAVAILABLE, COMMENT_BODY_INVALID,
    COMMENT_IMPERSONATION_REFUSED.
    """
    createComment(targetRef: ID!, body: String!, quote: String, anchorRevision: Int): Comment!
    "#1606 — reply in a thread; commentRef may be any comment of it. Allowed on a resolved thread, which stays resolved."
    replyToComment(commentRef: ID!, body: String!): Comment!
    "#1606 — the author edits a comment's body and/or quote. COMMENT_NOT_AUTHOR otherwise."
    editComment(commentRef: ID!, body: String, quote: String, expectedRevision: Int!): Comment!
    """
    #1721 — delete one comment: its author (with write access), or anyone who may delete others' comments (the memory's manager, or a platform admin outside personal and private memories). A top-level comment with live replies stays as a deleted stub with no text; any other comment is soft-deleted and gone from every read, and a stub goes with its last live reply (hrn:node:hadronmemory.com:specs:cor:dmo:110:05). Returns the comment as deleted. COMMENT_NOT_AUTHOR for a writer who is not the author; COMMENT_DELETED for a stub.
    """
    deleteComment(commentRef: ID!, expectedRevision: Int!): Comment!
    "#1606 — resolve a thread: its author or any writer of the memory. commentRef is the top-level comment; returns it."
    resolveCommentThread(commentRef: ID!, expectedRevision: Int!): Comment!
    "#1606 — reopen a resolved thread: its author or any writer of the memory."
    reopenCommentThread(commentRef: ID!, expectedRevision: Int!): Comment!
    "#1606 — a memory admin deletes a whole thread (soft: gone from every read, limit and check; the rows stay for audit, with no revision history, #1721). commentRef may be any comment of it."
    deleteCommentThread(commentRef: ID!, reason: String!): Boolean!

    """
    Delete ALL NodeRevision rows for a node, returning the count deleted (#617).
    'nodeRef' is the node's PK or fully-qualified URN. Auth: the node's memory
    write access. An unknown ref throws NODE_NOT_FOUND. Reachable on a
    soft-deleted node (purging residual history is a cleanup op).
    """
    clearNodeHistory(nodeRef: ID!): Int!

    """
    Relocate a node (#564). 'sourceRef' is the node's PK or fully-qualified
    URN. The destination is EITHER 'targetUrn' (the node's new full URN — new
    memory and/or loc) OR 'targetMemoryRef' (a memory ID/URN; the node keeps
    its current loc, only its memory changes) — supply exactly one. The node
    keeps its id, so all incoming/outgoing edge references stay valid. Fails
    loudly with NODE_ALREADY_EXISTS if a live node already occupies the
    destination. Requires write access to both the source and destination
    memories. Moving out of a shared personal memory is its owner's: a share
    grantee is refused FORBIDDEN, writer included
    (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    On a cross-memory move, select Node.moveLinkWarnings to see
    raw relative content links that now miss or resolve to another node.
    A move also keeps the edges that touch the moved subtree in step: a DERIVED
    edge loc follows its endpoints, an authored loc is left as written, and
    every edge URN the move changes keeps its old URN resolving; select
    Node.moveEdgeUrnChanges to see them.
    """
    moveNode(sourceRef: ID!, targetUrn: String, targetMemoryRef: ID): Node!
    "Plan with the real move's gates and raised refusals, without locks, reconciliation, writes or mirror effects. Nodes in loc order; limit clamps to 1–1000 (default 100), with total and truncation disclosed. No edges. A point-in-time answer, not a reservation. This plan-only call is on the mutation root, so impersonation sessions are refused even though planning writes nothing. A share grantee planning a move out of a shared personal memory is refused FORBIDDEN, as the move is (hrn:node:hadronmemory.com:specs:cor:dmo:060:08). hrn:node:hadronmemory.com:specs:cor:api:190:03."
    planNodeMove(sourceRef: ID!, targetUrn: String, targetMemoryRef: ID, limit: Int = 100): NodeMovePlan!


    """
    Clone a node to a new location, returning the NEW node with a fresh id
    (#564). Same selector shape as moveNode ('sourceRef' + exactly one of
    'targetUrn' / 'targetMemoryRef'). Copies the source's own fields; outgoing
    edges are copied only where they naturally resolve — a live node exists at
    the target's loc in the destination memory. Incoming edges are not copied.
    Fails loudly if the destination loc is already occupied. Requires read
    access to the source memory and write access to the destination. Copying
    out of a shared personal memory is its owner's: a share grantee is refused
    FORBIDDEN (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    """
    cloneNode(sourceRef: ID!, targetUrn: String, targetMemoryRef: ID): Node!

    """
    Fold one node (source) into another (target), returning the updated
    target. Per-field strategy: text fields (CONTENT/ABSTRACT/DESCRIPTION)
    concatenate target-first; TAGS unions; DATA/PROPERTIES shallow-merge
    with the target winning on key collisions; EDGES re-points the source's
    relationships onto the target. 'include' selects which fields fold in
    (omitted = all). 'deleteSource: true' hard-deletes the source afterward.
    Honors per-memory write auth, encryption, revision history, abstract
    staleness, and re-embedding (same invariants as createNode/updateNode).
    A share grantee cannot merge a node of a shared personal memory into
    another memory, by any 'include' or 'deleteSource': that is the owner's,
    and it is refused FORBIDDEN (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    """
    mergeNodes(input: MergeNodesInput!): Node!

    """
    Merge one memory (source) into another (target), returning the updated
    target. Source nodes whose loc already exists in the target are folded
    into their counterpart via the mergeNodes field strategy ('include'
    selects which fields); source nodes with no counterpart move over with
    their loc unchanged. Edges follow. The source memory ends up empty;
    'deleteSourceMem: true' then deletes it. v1 rejects encrypted source or
    target memories and system/app classes. A target that is part of an App,
    or is a personal or private memory, takes no specs: a source node tagged
    \`spec\` that would move in, or whose tag would fold onto a node that is
    not one, refuses SPEC_NOT_ALLOWED_IN_MEMORY (#6248). An address the merge would move
    a node or a carried comment into, but which the target holds with a
    SOFT-DELETED node, refuses MERGE_TARGET_LOC_TOMBSTONED (the tombstone
    still owns the address; up to 25 locs named, with the full count). A
    tombstone present when the merge starts refuses before any batch commits;
    one that appears mid-merge refuses the batch it hits, and batches already
    committed stay committed (re-running completes the merge). Hard-delete the
    tombstone, or recreate a node there so it folds, then re-run.

    A merge of two memories of different Apps (a memory with no App counts as
    a different App; two with no App do not) is refused
    MERGE_CHAT_VALUES_OF_OTHER_APP while a chat of the source holds data a
    chatbot saved in it (its channel. or channel.user. values): moving the
    chat would give that data to another App (#9980,
    hrn:node:hadronmemory.com:specs:cor:cht:010:02). extensions.chats counts
    those chats; no value, chat or App is named. Nothing of such a chat is
    moved. It is judged before the first batch commits, and again as each
    chat moves, so a value saved mid-merge refuses there, as a partial merge.
    Within one App, a chat's values move with it.

    A caller who holds the platform ADMIN or OWNER role must also read the source in their own right; the role alone
    does not admit it (hrn:node:hadronmemory.com:specs:cor:acl:010:01). It is asked again in
    every batch, so a read that ends mid-merge refuses the next batch, as a partial merge.

    The merge commits in batches, and is resumable. A refusal raised after
    some batches committed (#1686) says so: it carries
    extensions.partialMerge { applied, relocated, channelsMoved, folded, edgesMoved,
    edgesDropped, remainingSourceNodes, sourceIntact, remedy } and keeps its
    own code, or is MERGE_PARTIALLY_APPLIED (with causeCode) when the cause
    was untyped. The source memory is never deleted by a refused merge;
    resolve the blocker and re-run the same merge to finish it. A failure
    after the merge completed (re-indexing or reading back the target)
    carries partialMerge too, with remainingSourceNodes 0 and sourceIntact
    false when deleteSourceMem had removed the source. A refusal with no
    partialMerge applied nothing.

    A share grantee cannot merge a shared personal memory into another memory,
    writer included: that is the owner's, and it is refused FORBIDDEN
    (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    A deadlock this call loses answers the retryable MEMORY_WRITE_CONFLICT
    (with partialMerge when batches had committed); re-run the same call.
    """
    mergeMemories(input: MergeMemoriesInput!): Memory!

    """
    Retired. After the ordinary concealed-memory and write-access checks,
    calls return REPLACE_SUBTREE_RETIRED without changing nodes or edges. The field remains temporarily so existing clients get a clear
    refusal rather than an unknown-field error.
    """
    replaceSubtree(ownerRepo: String!, memoryId: String!, nodes: [NodeInput!]!, edges: [EdgeInput!]!): Int!
      @deprecated(reason: "Retired (#454): every authorized call refuses with REPLACE_SUBTREE_RETIRED and writes nothing. Use the canonical node write mutations.")

    # Edge CRUD — a GROUP note covering create/update/delete, which is why it
    # is allow-listed rather than published on createEdge alone (#1232).
    #
    # Null-arg semantics (#263):
    # - condition/data: null on updateEdge CLEARS the stored value (the
    #   edge-conditions contract — a null condition means 'always fires').
    # - priority: null is treated as UNSET (createEdge falls back to the
    #   default 0; updateEdge keeps the stored value) — the column is a
    #   non-nullable Int, so null is never a meaningful value for it.
    # - type (#721): null is likewise UNSET (createEdge stores relation;
    #   updateEdge keeps the stored value); the column is NOT NULL.
    #   #721 slice 2 (temporary, removed in slice 4): a bare routing name (next or
    #   next.*) with NO type gives type next (never a priority); an explicit type
    #   always wins.
    # Clients that serialize unset args as explicit nulls must omit them
    # instead, or they will clear stored conditions/data on update.
    #
    # #322/#542: sourceRef/targetRef each accept an ID-shape PK (preferred —
    # immutable, so the edge survives a later move/rename) OR a fully-qualified
    # node URN. Resolved via resolveNodeRef. edgeRef (update/delete) likewise
    # accepts an edge PK or a fully-qualified edge URN, resolved via
    # resolveEdgeRef (#542 Tier 2).
    #
    # #2803: a createEdge onto an edge loc the memory already holds is refused
    # with the typed EDGE_LOC_CONFLICT (message names the loc), the same code
    # inline edges on a node write answer; it is judged after the memory
    # read/write gates, so a caller who cannot read the memory sees none of it.
    createEdge(sourceRef: ID!, targetRef: ID!, name: String, loc: String, description: String, isRunnable: Boolean, condition: JSON, priority: Int, data: JSON, type: String): Edge!
    updateEdge(edgeRef: ID!, name: String, loc: String, description: String, isRunnable: Boolean, condition: JSON, priority: Int, data: JSON, type: String): Edge!
    deleteEdge(edgeRef: ID!): Boolean!
    "hadron-server#6049 - deleteEdge's door (same authorization, same refusals), answering the source node's edge-set marker as the delete's own transaction left it."
    removeEdge(edgeRef: ID!): EdgeRemoval!

    # Asset upload (spec 004)
    completeAssetUpload(input: CompleteAssetUploadInput!): Asset!
    """
    #1667 — switch an asset's anonymous public link on or off. Only whoever
    manages the asset's memory; a refused request changes
    nothing. Returns the asset. On an App memory, a worker session acts only on a validated
    instruction, judged on its holder (hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the holder must manage
    the App, exactly as for the holder as a person. Without an instruction a worker session is refused. An
    admitted instructed call that changes the flag writes one team event, ids only (no asset id). Other memory
    classes keep their own rules and ignore instruction.
    """
    setAssetPublicLink(assetRef: ID!, enabled: Boolean!, instruction: ActInstructionInput): Asset!
    softDeleteAsset(assetId: ID!): Asset!
    restoreAsset(assetId: ID!): Asset!

    """
    Asset upload — v2 (spec 006-asset-upload-redesign)
    Memory-addressed begin: the caller specifies the destination
    memory directly, no agent traversal. The agent-addressed
    beginAssetUpload it replaced was removed (#6153).
    """
    beginAssetUploadV2(input: BeginAssetUploadV2Input!): BeginAssetUploadResult!
    """
    Create a reference node for an existing asset. Requires read access to the
    asset's memory and write access to the node's memory. A reference in
    another memory to an asset of a shared personal memory is the owner's
    alone: a share grantee is refused PERMISSION_DENIED
    (hrn:node:hadronmemory.com:specs:cor:dmo:060:08).
    """
    createAssetReferenceNode(input: CreateAssetReferenceNodeInput!): Node!


    # Memory management (org ADMIN)
    """
    Create a free-standing memory. orgRef accepts an organization's id, slug or hrn:org:<slug> URN.
    With orgRef, the default is knowledge-class with ORGANIZATION visibility;
    knowledge/group creation requires the org's memory.create grant. Omitting
    orgRef (or passing null) creates a user-owned memory in the authenticated
    caller's namespace and requires an explicit personal/private memoryClass.
    The default knowledge class is refused without orgRef. Pass
    memoryClass: group + visibility: GROUP for a group-class memory
    (023-app-shape US4; the caller is auto-added as the first owner),
    or memoryClass: personal | private for an owner-only memory the
    caller owns (free-standing, no app/agent). An org-anchored personal/private
    memory requires actual membership of that org container, and reusing the
    name of a deleted organization-owned memory there also requires the org's
    memory.create grant; the org-less owner-only path requires no org
    membership. system- and app-class
    memories are NOT created here — they auto-provision via
    Agent.systemMemoryId / the App install path.
    """
    createMemory(
      """
      Owning organization. OPTIONAL (spec 047 — user-owned tenancy): when
      OMITTED, the memory is owned by the authenticated caller in their own
      handle namespace (organizationId NULL, ownerUserId = caller), and its URN
      roots on the caller's handle (hrn:mem:<handle>:<slug>) rather than an org
      domain. The org-less path supports only the owner-only classes 'personal'
      and 'private'; pass orgRef for 'knowledge' / 'group'. A blank orgRef is
      BAD_USER_INPUT; omit it instead of passing a blank value.
      """
      orgRef: ID
      name: String!
      """
      #5203: the slug to store, when the caller chose one. It is validated, not derived: a reserved word or a malformed slug is BAD_USER_INPUT, and a slug a memory already holds is refused MEMORY_NAME_UNAVAILABLE, the same answer whoever holds it, naming no URN or slug (amalit-server#8637; a deleted holder the caller may reclaim is reclaimed instead). Omitted or null: the slug is derived from name, and a derived slug never refuses the create: it skips a reserved word and any taken slug, a deleted holder's included, and an address a URN alias still forwards (#5609), as base, base-2, base-3 (an empty or blank name is BAD_USER_INPUT; a name that yields no slug uses the base untitled).
      """
      slug: String
      shortDescription: String
      description: String
      """Free-form structured metadata bag (client-defined JSON). Null = unset."""
      data: JSON
      tags: [String!]
      license: String
      category0: String
      category1: String
      category2: String
      iconUrl: String
      heroUrl: String
      homeUrl: String
      source: String
      readBranch: String
      writeBranch: String
      visibility: MemoryVisibility
      """
      'knowledge' (default), 'group', or the owner-only 'personal' /
      'private'. Without orgRef, only personal/private are accepted; the
      knowledge default is refused. 'system' and 'app' are rejected here and
      auto-provision via different code paths.
      """
      memoryClass: MemoryClass
      """
      Override the vector-index defaults. A 'knowledge'-class memory defaults
      to vectorIndexEnabled=true with embeddingSource=contentChunks (so any
      node with content is retrievable immediately, no abstract authoring
      needed — #281); every other class keeps the column defaults
      (false / abstract). An explicit value here wins for any class.
      """
      vectorIndexEnabled: Boolean
      embeddingSource: EmbeddingSource
      """#621 — per-node revision-history cap (default 10, minimum 1)."""
      maxRevCount: Int
      """
      #1447/#1448 — accepted for compatibility and ignored.
      """
      draftCorpus: Boolean @deprecated(reason: "Accepted and ignored.")
    ): Memory!

    """
    #9155 (hrn:node:hadronmemory.com:specs:cor:dmo:060:01): set whether authored remote images in a memory's content are shown as images (true) or as the
    text written (false); an explicit null puts the class default back (leaving enabled out is refused, not a reset). Whoever manages the memory, as a person acting as themselves:
    a worker or agent session, an App key, a run and an impersonation are refused, and someone who cannot manage the
    memory is told it is not found. Writes one audit record (who, when, old, new) when the stored value changes.
    """
    setMemoryAuthoredRemoteImages(ref: ID!, enabled: Boolean): Memory!

    """
    Update a Memory.

    Accepts the entity's ID or URN.

    \`orgRef\` takes an organization's ID or fully-qualified URN and is compared on
    the RESOLVED organization id, not on the text passed. Naming the memory's own
    organization (by ID or URN) is a no-op. Naming any other organization answers
    USE_TRANSFER_MEMORY_OWNERSHIP: use \`transferMemoryOwnership\` to change a
    memory's owner. For a caller who may manage the memory, an organization that
    does not exist answers ORGANIZATION_NOT_FOUND. A caller who cannot read the
    memory gets its concealed MEMORY_NOT_FOUND first, and a caller who can read
    it but may not manage it gets the ordinary authorization denial; neither
    reaches the organization lookup. An empty string \`orgRef: ""\` also
    answers USE_TRANSFER_MEMORY_OWNERSHIP.

    A \`personal\` or \`private\` memory that belongs to an App keeps its slug
    (hrn:node:hadronmemory.com:specs:cor:dmo:060:20): any \`urn\` argument on one,
    the current slug included, answers APP_MEMORY_SLUG_FIXED (extension
    \`memoryClass\`) and nothing in the call is applied. This covers memories made
    before the rule, attached memories and session memories that carry an App.
    The refusal follows the access check, so a caller who may not manage the
    memory never receives it. Its display name (\`name\`) can still be changed.

    A \`urn\` a memory already holds refuses MEMORY_NAME_UNAVAILABLE, the same answer whoever holds it and whenever it took the address, naming no URN or slug (amalit-server#8637); a deleted holder the caller may reclaim is reclaimed instead.

    Spec 033 FR-026: enabling \`vectorIndexEnabled\` on an \`isEncrypted\` memory
    requires \`acknowledgeVectorInversionRisk: true\` in the same call. Without
    the flag, an \`EncryptedVectorIndexNotAcknowledgedError\` is thrown carrying
    the full four-point disclosure on \`error.disclosure\` (single source of
    truth in \`FR_026_DISCLOSURE\` — see \`src/lib/entityRef/errors.ts\`). The
    disclosure states that the vectors are stored unencrypted, that the passage
    text is not stored for an encrypted memory (#5094). Its remaining points are:
    (c) Anyone with database access is therefore a potential viewer of the stored vectors and of whatever inversion recovers from them, even though the content column itself is encrypted.
    (d) The opt-in is revocable; revoking stops further indexing AND removes the memory's already-stored vectors.
    On a non-encrypted memory the flag is a no-op.

    #6909: an encrypted personal memory takes no Git mirror binding (the mirror
    would hold its content in plaintext): a non-null \`source\`, \`readBranch\` or
    \`writeBranch\` on one is refused with BAD_USER_INPUT, extension reason
    MEMORY_ENCRYPTED, and nothing in the call is applied
    (hrn:node:hadronmemory.com:specs:cor:sec:040:02).
    """
    updateMemory(ref: ID!, name: String, urn: String, orgRef: ID, shortDescription: String, description: String, data: JSON, tags: [String!], license: String, category0: String, category1: String, category2: String, iconUrl: String, heroUrl: String, homeUrl: String, source: String, readBranch: String, writeBranch: String, visibility: MemoryVisibility, listedOnMarketplace: Boolean, vectorIndexEnabled: Boolean, embeddingSource: EmbeddingSource, acknowledgeVectorInversionRisk: Boolean, chunkTokens: Int, chunkOverlap: Int, forceFixedSize: Boolean, maxRevCount: Int, schema: JSON): Memory!

    """
    Transfer a free-standing Memory to exactly one new owner. dryRun previews
    the new URN and dependent handling without writing; apply recomputes under
    lock and can pin the preview with expectedNewUrn. A class change across
    user/org ownership must be explicit. The caller needs authority on both
    sides; unreadable source memories are concealed as not found. Group members
    block transfer by default; resetGroupMembers explicitly revokes every old
    membership inside the transfer transaction. A group destination then adds
    the caller as its first owner-member. A memory that holds a spec (a node
    tagged \`spec\`, or with the role \`spec\` or \`spec.*\`) cannot become a personal
    or private one: SPEC_NOT_ALLOWED_IN_MEMORY (#6248), also listed as a blocker by dryRun.
    A platform ADMIN or OWNER never lets themselves in (#7046, hrn:node:hadronmemory.com:specs:cor:acl:010:01): when the
    platform role is the caller's only claim to move the memory (they are not its owner, nor an ADMIN of the owning
    organization), these moves are refused FORBIDDEN, also by dryRun: a move to themselves; a move to an organization they
    are a current member of, at any role; and a move that leaves the memory a group memory, including a group memory
    moved with no targetClass. Moving a memory for someone else works as before.
    #9197 (hrn:node:hadronmemory.com:specs:cor:dmo:060:01): a transfer turns the memory's authored remote images OFF, whatever
    their old value and the target class (the new manager can turn them on again); dryRun lists it as the dependent
    "Remote images" (handling REMOVE; count 0 when the stored value is already off, 1 otherwise, a never-set memory included).
    """
    transferMemoryOwnership(memoryRef: ID!, orgRef: ID, userRef: ID, targetClass: MemoryClass, expectedNewUrn: String, resetGroupMembers: Boolean = false, dryRun: Boolean = false): MemoryOwnerTransferPreview!

    """
    #882 — re-drive every FAILED embed in a memory (the operator recovery
    surface; previously hand-written SQL). Re-stamps each live node whose
    \`embeddingFailedAt\` is set — permanent-class failures whose pending
    marker was cleared, and backed-off retryable failures (made immediately
    eligible) — resetting the failure state exactly like a fresh write, then
    wakes the embedding worker. Returns the count re-stamped; 0 when the
    memory is not vector-indexed. \`memoryRef\` accepts the memory's ID or
    URN. Requires memory-owner or org-ADMIN (same gate as updateMemory).
    """
    retryFailedEmbeddings(memoryRef: ID!): Int!

    """
    Soft-delete a Memory.

    #1734 (hrn:node:hadronmemory.com:specs:cor:acl:010:01): a platform ADMIN/OWNER, as themselves, may also delete a memory
    a person owns, without reading it; never a personal or private one, nor a per-user chat's.

    #7052 (hrn:node:hadronmemory.com:specs:cor:api:260:01): an Agent's system memory is never deleted directly, whoever asks; the refusal is BAD_USER_INPUT
    ("Cannot delete an agent system memory directly. Delete the owning agent instead."). It comes after the authorization,
    so a caller who cannot open the memory gets MEMORY_NOT_FOUND. An install memory is not affected.

    Accepts the entity's ID or URN.
    """
    deleteMemory(ref: ID!): Boolean!

    """
    Clone a Memory into a new Memory at \`targetUrn\`.

    \`ref\` accepts the source's ID or URN. \`targetUrn\` is a fully-qualified
    "root:slug" memory URN naming the clone; its org segment MAY differ from
    the source's, cloning the memory into another organization. The clone's
    display name is derived from the target slug.

    Copies the Memory row and its eligible live graph. Comment nodes,
    compiled boot-prompt nodes and question-family nodes are excluded;
    derived INCLUDE edges are re-derived rather than copied. References to
    the source memory's URN inside node content/abstract
    (canonical and legacy spellings) are rewritten to the clone's URN.
    Vector-index config carries over and the clone's nodes are stamped for
    re-embedding.

    NOT copied: revision history, subscriptions, shares, group members
    (the caller is bootstrapped as a group clone's first owner), sessions,
    licenses, log entries, assets, and git-sync config (the clone starts
    DB-only).

    Include tags (#2167; hrn:node:hadronmemory.com:specs:cor:dmo:150:04 and
    hrn:node:hadronmemory.com:specs:cor:dmo:150:06): every tag in every copied node
    counts as added, checked after the URN rewrite. A tag whose target is
    missing or that the caller can't read refuses with
    INCLUDE_TARGET_UNAVAILABLE. A tag that closes a cycle among the copied
    nodes refuses with INCLUDE_CYCLE, at any chain length. Either refusal names
    only the authored tag and nothing is created.

    Authorization: the SOURCE side requires (personal/private →
    owner only; knowledge/group → source-org memory.clone grant). The caller must also be a
    non-reader member of the target org (any target, the source's own org included);
    reusing the URN of a soft-deleted org-owned memory additionally requires memory.create there; a caller without it is refused MEMORY_NAME_UNAVAILABLE, as for any other holder (amalit-server#8861). system/app-class sources and encrypted memories are rejected.
    A caller who holds the platform ADMIN or OWNER role must also read the source in their own right, or hold memory.clone without the role; the role alone
    does not admit it (hrn:node:hadronmemory.com:specs:cor:acl:010:01).
    A personal or private source that holds a spec refuses SPEC_NOT_ALLOWED_IN_MEMORY, as the clone may hold none (#6248).
    A targetUrn a memory already holds refuses MEMORY_NAME_UNAVAILABLE, the same answer whoever holds it and whenever it took the address, naming no URN or slug (amalit-server#8637); a deleted holder the caller may reclaim is reclaimed instead.
    """
    cloneMemory(ref: ID!, targetUrn: String!): Memory!

    """
    Extract a parent node and its whole loc-subtree into a BRAND-NEW memory,
    making the parent the new memory's root.

    The subtree is loc-prefix defined: the node at the parent's loc plus every
    live descendant (loc starting with 'parentLoc:'). Locs are REBASED so the
    parent becomes the root — 'findings:auth' becomes the memory slug and
    'findings:auth:oauth' becomes '<slug>:oauth'. Edges wholly inside the
    subtree carry over (their loc re-derived from the rebased endpoints);
    boundary-crossing edges and PendingEdges are dropped.

    'parentRef' is the parent node's ID or fully-qualified URN. 'targetUrn' is
    a fully-qualified '<root>:<slug>' URN naming the new memory (it may land in
    a DIFFERENT org). 'move' = false (default) COPIES the subtree, leaving the
    source intact; 'move' = true relocates it, soft-deleting the source subtree
    (its nodes, the source memory's touching edges, and its pending edges).

    The new memory PRESERVES the source's class: group stays group (the
    caller is bootstrapped as its first owner), personal/private stays
    owner-owned, and knowledge stays knowledge. Class preservation alone is
    not a claim that the new memory has an identical membership audience.
    Governance/config (requiresLicense, chunk dials, revision cap, acceptsUploads)
    carries over from the source.

    Authorization: read access to the source memory (denial reads as
    NODE_NOT_FOUND). For knowledge/group sources the caller needs the SOURCE
    org's memory.clone grant (an export) AND the destination org's memory.create
    (plus a non-reader membership for a cross-org drop); a personal/private
    extract instead requires the owner to be a non-reader member of the destination org; reusing the URN of a soft-deleted org-owned memory additionally requires memory.create there; a caller without it is refused MEMORY_NAME_UNAVAILABLE, as for any other holder (amalit-server#8861).
    'move' additionally requires source write access and must leave a live
    node outside the extracted subtree; otherwise it would empty the source
    (clone + deleteMemory instead). The guard uses node membership, not the
    source memory's mutable name.
    Encrypted and system/app-class sources are rejected.
    A caller who holds the platform ADMIN or OWNER role must also read the source in their own right; the role alone
    does not admit it (hrn:node:hadronmemory.com:specs:cor:acl:010:01).
    From a personal or private source, a subtree that holds a spec refuses
    SPEC_NOT_ALLOWED_IN_MEMORY, as the new memory may hold none (#6248).

    Include tags (#2167; hrn:node:hadronmemory.com:specs:cor:dmo:150:04 and
    hrn:node:hadronmemory.com:specs:cor:dmo:150:06): every tag in every copied node
    counts as added and is resolved where it lands in the new memory. First, a
    tag naming a copied node is rewritten to that node's rebased loc (a URN tag
    to the source memory becomes the new memory's URN); only the target
    changes, and a rewritten node loses its contentHash and authorship. A tag
    naming anything else stays as written, so a relative tag naming a node
    left behind refuses with INCLUDE_TARGET_UNAVAILABLE (a URN tag to a memory
    the copier can read passes unchanged). A relative tag outside the subtree
    whose loc equals a rebased loc also refuses, and is never rewritten. A tag that closes a cycle refuses
    with INCLUDE_CYCLE. Either refusal names the tag as it stands in the copy,
    and nothing is created or moved.

    v1 limitation: apart from include tags, node content is copied verbatim —
    because both the slug and node locs change, other URN references among the
    moved nodes WILL break; and
    unresolved PendingEdges within the subtree are dropped.
    A deadlock this call loses answers the retryable MEMORY_WRITE_CONFLICT
    (re-run the same call).
    A targetUrn a memory already holds refuses MEMORY_NAME_UNAVAILABLE, the same answer whoever holds it and whenever it took the address, naming no URN or slug (amalit-server#8637); a deleted holder the caller may reclaim is reclaimed instead.
    """
    extractParentNodeToMemory(parentRef: ID!, targetUrn: String!, move: Boolean = false): Memory!

    """
    Set encrypted source token for non-GitHub-App repos.

    #6909: a token is part of a Git mirror binding, which an encrypted personal
    memory never takes: on one the call is refused with BAD_USER_INPUT,
    extension reason MEMORY_ENCRYPTED, and nothing is written
    (hrn:node:hadronmemory.com:specs:cor:sec:040:02).

    Accepts the entity's ID or URN.
    """
    setMemorySourceToken(ref: ID!, token: String!, expiresAt: String): Memory!

    # Memory subscriptions (cross-org)
    """
    Create a cross-org Memory subscription.

    Accepts the entity's ID or URN; orgRef also takes the organization's slug.
    """
    createMemorySubscription(
      "#764 — the memory as an id or URN."
      memoryRef: ID!
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
      role: Role!
    ): MemorySubscription!

    """
    Update a cross-org Memory subscription.

    Accepts the entity's ID or URN; orgRef also takes the organization's slug.
    """
    updateMemorySubscription(
      "#764 — the memory as an id or URN."
      memoryRef: ID!
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
      role: Role!
    ): MemorySubscription!

    """
    Delete a cross-org Memory subscription.

    Accepts the entity's ID or URN; orgRef also takes the organization's slug.
    """
    deleteMemorySubscription(
      "#764 — the memory as an id or URN."
      memoryRef: ID!
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
    ): Boolean!

    """
    Spec 049 Phase 2 — create a named scope on exactly one owner. Auth by
    owner: organization CONTRIBUTOR+; App or Agent ADMIN of the owning org, or
    the owner of a user-owned one. Name 1–64 [a-z0-9_-], unique per owner
    among live scopes (SCOPE_NAME_TAKEN), never \`global\` / \`app\`.
    """
    createScope(input: CreateScopeInput!): Scope!

    """
    #1325 — add a rule to a memory's config (creating the config on first use).
    Managers only; anyone else gets MEMORY_NOT_FOUND. A role that already has a
    rule is refused NODE_ROLE_RULE_EXISTS.
    """
    createNodeRoleRule(memoryRef: ID!, input: CreateNodeRoleRuleInput!): NodeRoleRulePayload!

    """
    #1325 — change a rule by its id. With expectedRevision, a rule changed since
    you read it is refused CONFLICT (extensions.currentRevision) and nothing is
    written; omitted, the last writer wins. A rule you may not manage reads as
    NOT_FOUND. A LOCKED rule (#1334) is refused with RULE_LOCKED (extensions
    ruleId, role, and sourceTemplateId, which is null unless you may manage the
    template's owner) for EVERY caller: unlock it first
    (unlockNodeRoleRule) or re-apply its required template.
    """
    updateNodeRoleRule(ref: ID!, input: UpdateNodeRoleRuleInput!, expectedRevision: Int): NodeRoleRulePayload!

    "#1325 — delete a rule by its id; expectedRevision as for updateNodeRoleRule. A LOCKED rule (#1334) is refused with RULE_LOCKED for every caller: unlock it first (unlockNodeRoleRule)."
    deleteNodeRoleRule(ref: ID!, expectedRevision: Int): Boolean!

    """
    #1334 — the deliberate step before a rule a required template LOCKED can be
    edited or deleted (nobody changes a locked rule through
    an ordinary edit). Needs lock authority: an org ADMIN/OWNER of the memory's
    org; on a personal/private or org-less memory, its manager. Anyone else who
    manages the memory gets RULE_LOCKED. Visible: bumps revision and stamps
    updatedBy. Unlocking an unlocked rule changes nothing. expectedRevision as
    for updateNodeRoleRule.
    """
    unlockNodeRoleRule(ref: ID!, expectedRevision: Int): NodeRoleRulePayload!

    """
    #1334 — copy a template's rules into ONE memory's config. A one-off copy:
    later template edits never reach this memory, and re-applying is explicit.

    Needs MANAGE on the memory (else MemoryNotFound) and on the template,
    which exists for you only if you manage its owner (else
    MEMORY_CONFIG_TEMPLATE_NOT_FOUND). The rules are validated as a whole,
    under a share lock, as createNodeRoleRule validates a new rule's
    references (NODE_NOT_FOUND for one you cannot read, NOT_A_TASK), and a
    template rule whose required task was deleted refuses the whole apply
    (NODE_ROLE_RULE_REF_BROKEN). All-or-nothing per memory.

    When the memory already has a rule for a role, a non-required template
    skips it and a required template replaces it. A LOCKED rule is only
    replaced by a caller with lock authority (see unlockNodeRoleRule);
    otherwise SKIPPED_LOCKED. Rules written by a required template are locked.

    expectedTemplateRevision: CONFLICT (with currentRevision) if the template
    changed since you read it. dryRun: the same report with nothing written.
    """
    applyMemoryConfigTemplate(templateRef: ID!, memoryRef: ID!, expectedTemplateRevision: Int, dryRun: Boolean): MemoryConfigApplyResult!

    """
    #1334 bulk apply — applyMemoryConfigTemplate over a list of memories (at most 50; more is
    BULK_TARGETS_TOO_MANY naming the cap and the count, checked before any work, never a truncation).
    Targets run one at a time, in input order, each in its OWN transaction exactly as the singular
    mutation runs one: one target failing never rolls back another, and there is no promise that the
    whole call saw one version of the template. Each success reports the templateRevision it applied.

    Refused for the whole call, nothing written: an empty or blank list (BAD_USER_INPUT), an unknown or
    unmanageable template (MEMORY_CONFIG_TEMPLATE_NOT_FOUND), a stale expectedTemplateRevision (CONFLICT
    with currentRevision). expectedTemplateRevision is also enforced per target, so a template edited
    mid-call fails every later target with CONFLICT while earlier ones stay applied. Everything else is
    per target (see MemoryConfigBulkApplyError). MANAGE on each memory and on the template is asked
    fresh for every target. A memory you cannot manage reads exactly like one that does not exist, and
    a memory named twice (by any spelling) is applied once: later positions are DUPLICATE_TARGET with no
    write, but only for memories you manage.

    Retrying is safe for FAILED targets only: re-sending a target that succeeded under a required
    template replaces its rule again. dryRun rolls every target back and is not a preview of a later
    apply; bind them with expectedTemplateRevision.
    """
    applyMemoryConfigTemplateToMemories(templateRef: ID!, memoryRefs: [ID!]!, expectedTemplateRevision: Int, dryRun: Boolean): MemoryConfigBulkApplyResult!

    """
    #1325 part (c) — create a template. ownerRef names the organization, user
    or App; omit it for HADRON_SERVER (platform admins only; refused
    HADRON_SERVER_NOT_CONFIGURED when this server has no row) and for USER
    (yourself — you own templates for no one else). A second live template of
    the same name under the same owner is MEMORY_CONFIG_TEMPLATE_EXISTS.
    """
    createMemoryConfigTemplate(
      ownerType: MemoryConfigTemplateOwnerType!
      ownerRef: ID
      input: CreateMemoryConfigTemplateInput!
    ): MemoryConfigTemplatePayload!

    """
    #1325 part (c) — change a template by its id. With expectedRevision, a
    template changed since you read it is refused CONFLICT
    (extensions.currentRevision) and nothing is written. A template you may not
    manage reads as MEMORY_CONFIG_TEMPLATE_NOT_FOUND.
    """
    updateMemoryConfigTemplate(ref: ID!, input: UpdateMemoryConfigTemplateInput!, expectedRevision: Int): MemoryConfigTemplatePayload!

    "#1325 part (c) — soft-delete a template. Configs it was applied to keep their copies."
    deleteMemoryConfigTemplate(ref: ID!, expectedRevision: Int): Boolean!

    "Spec 049 Phase 2 — update a scope you may write (auth as createScope). memoryRefs replaces the ordered list."
    updateScope(ref: ID!, input: UpdateScopeInput!): Scope!

    "Spec 049 Phase 2 — soft-delete a scope you may write; its name is free again at once."
    deleteScope(ref: ID!): Boolean!

    """
    023-app-shape US3 — asymmetric cross-user grant on a personal-class
    Memory. The principal (memory.userId) grants a grantee read or
    write access. Used for the per-pairing pattern (Alice's
    paired-with-Mentor-A memory is distinct from her
    paired-with-Mentor-B memory; each gets its own MemoryShare).

    Upsert semantics: re-calling with a different role on an existing
    (memoryId, granteeId) pair updates the role rather than throwing.

    For v1 the caller MUST be the principal themselves (memory.userId
    === ctx.userId). The Agent-mediated path (App backend acting on
    the principal's behalf via MCP) is supported by the access-control
    predicate but not by this GraphQL surface — see the deferred
    policy discussion linked from joinApp.ts.

    Share-audience rule (#778): a plain ORG-OWNED personal memory
    (organizationId set, no agent scope) may be shared ONLY with a
    current member of that org; a FREE-STANDING (org-less) personal
    memory may be shared with any user. Agent-scoped personal memories
    (the spec-023 per-pairing App pattern) are exempt — their audience
    is governed by AppMember + AgentSubscription, not org membership.

    Error codes (extensions.code, Error.name style):
      - UNAUTHENTICATED — no logged-in user in context.
      - FORBIDDEN — caller is not the Memory's principal. The
        caller-authority guard runs first and deliberately does not
        differentiate between a missing/deleted memory and a memory the
        caller does not own — both return FORBIDDEN before grantee lookup.
        An owner of a wrong-class memory (for example private) can pass that
        principal check and receive InvalidMemoryClassForShareError.
      - MemoryShareGranteeMissingError — the grantee doesn't resolve to
        an existing User. Only reachable when the caller passes the
        principal guard.
      - CrossOrgShareNotAllowedError — the grantee is not a member of an
        org-owned personal memory's org (the #778 audience rule above).
      - InvalidMemoryClassForShareError — the principal addressed a memory
        whose class is not personal; private memories cannot be shared.
      - MemoryNotFoundForShareError — retained controller-level lifecycle
        refusal; the ordinary GraphQL principal precheck conceals absence.
      - EncryptedMemoryNotShareableError — #6909: the memory is encrypted, and
        an encrypted memory is not shared until the first kind of encrypted
        share is built (hrn:node:hadronmemory.com:specs:cor:sec:040:02). Judged
        after the principal check, so only the principal learns the memory is
        encrypted; nothing is written. Code convention (#9384): the share
        writes answer each refusal's error class name, as listed here, and this
        one follows them; the other #6909 refusals use SCREAMING_CASE codes
        (MEMORY_HAS_SHARES, MEMORY_HAS_GIT_MIRROR, PERSONAL_MEMORY_ENCRYPTED,
        and BAD_USER_INPUT with reason MEMORY_ENCRYPTED).
    """
    createMemoryShare(
      "#4137 — the memory as an id or hrn:mem URN (was memoryId)."
      memoryRef: ID!
      "#769 — the grantee as a reference resolved server-side: a user id, email, handle, or hrn:user:<handle> URN. Resolution sees the full user table, so a cross-org personal-memory share works by email/handle. #4137: the only way to name the grantee (the deprecated granteeId is gone)."
      granteeRef: ID!
      role: MemoryShareRole!
      """
      #6561: when the share ends. Omitted: an existing share's end time is left as it is and a new share never ends. Null clears
      an existing end time. A time at or before now is refused with BAD_USER_INPUT and nothing is written. Only the memory's
      principal sets it (the caller rule above).
      """
      endsAt: DateTime
    ): CreateMemorySharePayload!

    """
    023-app-shape US3 — delete a MemoryShare. Per FR-022, revocation
    takes effect on the next read (there's no "deactivated" state;
    just a row delete). Renamed from revokeMemoryShare in #785.

    Caller-authority rule (#785) — principal OR self, the same shape
    removeMemoryMember uses:
      - The memory's principal (memory.userId) may delete ANY grantee
        row on their memory. Idempotent: deleting a share that is
        already gone succeeds.
      - A GRANTEE may delete THEIR OWN row — the
        stop-sharing-with-me / leave path. Omit granteeRef entirely and
        the mutation targets the caller's own share.
      - Everyone else gets FORBIDDEN.

    On the self path the SHARE ROW itself is the authorization, so that
    path is idempotent only up to the row's lifetime: repeating a
    successful leave answers FORBIDDEN (you already left). That is what
    keeps every unauthorized outcome identical — a caller who is
    neither principal nor grantee cannot tell "no such memory" from
    "not shared with me" from "not yours", by error code or by the
    difference between an error and a successful no-op. The same rule
    covers the grantee reference: a non-principal caller gets FORBIDDEN
    whether the named user exists or not, so neither memories nor
    users can be enumerated here. (A principal, who by definition
    already knows the memory exists, still gets NOT_FOUND for a
    granteeRef that resolves to nobody.)

    A grantee may leave a memory whose owner has soft-deleted it (the
    row would otherwise be stranded); the principal path still treats a
    soft-deleted memory as FORBIDDEN.
    """
    deleteMemoryShare(
      "The memory, by id or URN (#785)."
      memoryRef: ID!
      "#769 — the grantee as a server-resolved reference (id / email / handle / hrn:user URN). Omit it to target the caller's own share (self-removal). #4137: the deprecated granteeId is gone."
      granteeRef: String
    ): DeleteMemorySharePayload!

    """
    023-app-shape US3 — change the role and/or the end time of an existing
    MemoryShare. Throws MemoryShareNotFoundError if the (memory, grantee)
    row doesn't exist — use createMemoryShare to upsert.

    #7258: role may be left out (or null), which keeps the stored role, as a
    left-out endsAt keeps the end time; an end-time change then cannot
    overwrite a role another write set in between. A call that gives neither
    a role nor an endsAt (null counts as given) is refused BAD_USER_INPUT and
    nothing is written. Authorization and the not-found answer do not depend
    on role. See hrn:node:hadronmemory.com:specs:cor:dmo:060:08.

    Caller-authority rule matches createMemoryShare.

    #6909: on an encrypted memory the change is refused with
    EncryptedMemoryNotShareableError (as createMemoryShare answers), so a share
    row left on one is never renewed or re-roled; nothing is written.
    deleteMemoryShare still removes such a row.
    """
    updateMemoryShareRole(
      "#4137 — the memory as an id or hrn:mem URN (was memoryId)."
      memoryRef: ID!
      "#769 — the grantee as a server-resolved reference (id / email / handle / hrn:user URN). #4137: the deprecated granteeId is gone."
      granteeRef: ID!
      "#7258: omitted (or null) keeps the stored role. At least one of role and endsAt is required."
      role: MemoryShareRole
      """
      #6561: omitted leaves the end time as it is; a future time sets it, which renews a share that has ended; null clears it. A
      time at or before now is refused with BAD_USER_INPUT and nothing is written.
      """
      endsAt: DateTime
    ): UpdateMemoryShareRolePayload!

    """
    023-app-shape US4 — add a team member to a group-class Memory.
    Idempotent on the (memoryId, userId) PK: re-calling with a
    different role upserts the role.

    The caller MUST be an owner of the Memory (role = owner), or, while the
    Memory has no owner member (its last owner deleted their account), an
    OWNER of its organization, acting as themself (#801, hrn:node:hadronmemory.com:specs:cor:dmo:060:07). The
    bootstrap case is handled by createMemory itself, which adds the
    creator as the first owner of a newly-created group memory.

    Error codes (extensions.code, Error.name style):
      - UNAUTHENTICATED — no logged-in user in context.
      - FORBIDDEN — caller is not an owner of the memory. (Uniform
        for missing-memory / wrong-class / not-an-owner cases, by
        the same don't-leak-metadata rule as MemoryShare mutations.)
      - InvalidMemoryClassForMemberError — memory is not group-class
        (only reachable from non-GraphQL callers in v1 — the
        caller-authority guard short-circuits to FORBIDDEN first).
      - MemoryMemberUserMissingError — the userId doesn't resolve.
      - LastOwnerProtectedError (FR-038) — reachable via the
        idempotent upsert path when the call would demote an
        existing sole owner to reader/writer.
    """
    addMemoryMember(
      "#764 — the memory as an id or URN. #4137: the deprecated memoryId is gone."
      memoryRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN. #4137: the deprecated userId is gone."
      userRef: ID!
      role: MemoryMemberRole!
    ): AddMemoryMemberPayload!

    """
    023-app-shape US4 — change the role on an existing team member.
    Throws MemoryMemberNotFoundError when the row doesn't exist;
    use addMemoryMember to upsert. Throws LastOwnerProtectedError
    (FR-038) when demoting the sole remaining owner.

    Caller-authority rule matches addMemoryMember.

    Error codes (extensions.code, Error.name style):
      - UNAUTHENTICATED — no logged-in user in context.
      - FORBIDDEN — caller is not an owner of a live group memory.
      - MemoryNotFoundForMemberError — memory absent or soft-deleted
        (only reachable from non-GraphQL callers in v1 — the guard
        short-circuits to FORBIDDEN first).
      - InvalidMemoryClassForMemberError — memory is not group-class
        (same; guard short-circuits to FORBIDDEN first).
      - MemoryMemberNotFoundError — no row at (memoryId, userId).
      - LastOwnerProtectedError (FR-038) — would demote the sole owner.
    """
    updateMemoryMemberRole(
      "#764 — the memory as an id or URN. #4137: the deprecated memoryId is gone."
      memoryRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN. #4137: the deprecated userId is gone."
      userRef: ID!
      role: MemoryMemberRole!
    ): UpdateMemoryMemberRolePayload!

    """
    023-app-shape US4 — remove a team member. Idempotent. Removing
    the LAST owner is rejected with LastOwnerProtectedError (FR-038)
    — group memories must always have ≥1 owner; the path to fully
    empty one is to delete the Memory.

    Removing the last non-owner does NOT delete the Memory (FR-031);
    the row persists with its remaining owner(s).

    Caller-authority: either an owner of the Memory, or the member
    being removed (self-removal).
    """
    removeMemoryMember(
      "#764 — the memory as an id or URN. #4137: the deprecated memoryId is gone."
      memoryRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN. #4137: the deprecated userId is gone."
      userRef: ID!
    ): RemoveMemoryMemberPayload!

    """
    Link this App's live plaintext anonymous memory to a real user.
    Providing x-amalit-operation-key in the request header claims private
    ownership and encrypts live nodes; remaining fields and history complete
    in bounded passes. Only one key-consuming operation may use the header
    per request; a second is BAD_UNLOCK_INPUT. After a committed claim,
    interrupted completion allows the strict owner or owning App key to call
    encryptMemory with the existing key. A registered holding cannot be linked again.

    Under createUserPermission DENY, an externalUserId this App has no end user
    for is refused USER_NOT_FOUND (#6607), with the same message as
    startAgentSession gives under DENY, and nothing is written. Under EXPLICIT
    and IMPLICIT the missing user is created, as before.

    An encrypted promotion refuses WHOLE when a chat-engine state's envelope
    fails authentication: ENCRYPTION_INCOMPLETE with operation
    PROMOTE_ANONYMOUS_MEMORY, progressCommitted false and the same extensions
    as encryptMemory, and nothing is committed.

    The linked memory gets a new URN and the one it had stays an alias. An
    encrypted promotion roots it under the user's handle; where the stored
    handle cannot be a URN root, or the user does not hold that name, the
    organization root is kept and the promotion still succeeds. A plaintext
    promotion keeps the organization root
    (hrn:node:hadronmemory.com:specs:cor:urn:010:01).

    An encrypted promotion refuses APP_MEMBER_HOLDING_MIGRATION_REQUIRED while
    the user has an App-scoped personal or private holding, in any App, that the
    offline split has not marked (the question startChat asks); split first, then
    link. A split does not always unblock the link: for an unmarked holding in
    this App it yields a marked canonical holding here, and the link then answers
    APP_MEMBER_HOLDING_EXISTS. Nothing is written when it refuses (#8859).

    Accepts the entity's ID or URN.
    """
    linkMemoryToUser(memoryRef: ID!, externalUserId: String!): Memory!

    """
    Convert a plaintext PRIVATE or PERSONAL memory to encrypted (spec 041,
    caller-held keys; hrn:node:hadronmemory.com:specs:cor:sec:040:02, #6909).
    knowledge, group, app and system memories are refused (BAD_USER_INPUT).
    Exactly one of dataKey (base64, 32 bytes) / passphrase (scrypt-
    derived; salt + params stored on the memory, the key itself never).
    First encryption requires the strict owner. The owning App key may only
    complete already-encrypted private memory using its existing dataKey and
    matching verifier; impersonation and sibling Apps grant no authority.
    A personal memory is encrypted only by its owner signed in as themselves
    (a sign-in or one of their own user keys, an OAuth-issued key included): an
    App key is refused even when it carries the owner's own session, and so are a
    run, a worker session and an impersonator (FORBIDDEN, nothing converted),
    because none of them is served the key it would set. Once a person
    encrypts the personal memory an App's Agent keeps for them, that App can no
    longer start a session for them: startAgentSession answers
    PERSONAL_MEMORY_ENCRYPTED, even with the right key
    (hrn:node:hadronmemory.com:specs:cor:sec:040:02). Live and
    historical node fields are converted in bounded locked passes. One-way
    without the key: the server cannot recover the content.

    What is encrypted: node content, abstract and data, and their revisions.
    Not encrypted: node names and the other node fields, and attachments: an
    attachment's bytes and its file name and type stay readable at rest.

    #6909: a memory with a share (live or ended) is refused, MEMORY_HAS_SHARES
    (an encrypted memory is not shared yet: remove the shares first), and a
    personal memory with a Git mirror binding is refused, MEMORY_HAS_GIT_MIRROR
    (the mirror keeps what it already pushed: remove the binding first). While
    the owner holds the key of an encrypted personal memory, only the owner
    acting as themselves is served it; any other reader reads it locked.

    A chat-engine state whose stored envelope fails authentication is never
    treated as plaintext and is never repaired. The conversion still converts
    everything healthy (including that chat root's own node fields), then
    answers ENCRYPTION_INCOMPLETE and never a Memory: the message is fixed, and
    the extensions carry operation ENCRYPT_MEMORY, phase CHAT_ENGINE_STATE,
    reason UNAUTHENTICATED_ENVELOPE, blockedEngineStateCount (exact, or null
    when the scan did not finish), blockedEngineStateRootIds (the chat roots'
    node ids, ascending, at most 100), progressCommitted (whether this call
    converted anything) and retryable false. A retry with the same key repeats
    the refusal while the envelope remains. No name, content, path or key
    material is ever in the error.

    The secret travels beside the operation, never in it (hrn:node:hadronmemory.com:specs:cor:sec:040:04, #1796).
    The strict owner sends exactly one of dataKey or passphrase in an x-amalit-memory-keys entry
    naming this memory; on a first encryption that entry establishes the verifier, and it counts only
    when encryptMemory is the operation's sole root field. The owning App sends its key in
    x-amalit-operation-key, for completion only.

    Accepts the entity's ID or URN.
    """
    encryptMemory(memoryRef: ID!): Memory!
  }

  "#2212 — one page of a node's revision snapshots, counted over the snapshots the caller may read."
  type NodeRevisionPage {
    items: [NodeRevision!]!
    total: Int!
    hasMore: Boolean!
  }

  "#8609 - one page of a node's edge-removal entries, counted over the entries the caller may read."
  type NodeEdgeRemovalPage {
    items: [NodeEdgeRemoval!]!
    total: Int!
    hasMore: Boolean!
  }
`;
