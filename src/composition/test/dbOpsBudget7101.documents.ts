/**
 * amalit-server#7101 — the GraphQL documents of the common requests, copied verbatim (comments dropped) from hadron-cli main
 * 80d867254 (internal/api/queries/*.graphql), each with the fragments it spreads. The node read's five requests come from
 * nodeGetStatements7053.fixture.ts. Refresh a document here when the CLI changes the one it sends.
 */

/** The CLI's `TeamChatReadHead`. */
export const CHAT_READ_HEAD = `
query TeamChatReadHead($appRef: ID!) {
  teamChatMessages(appRef: $appRef, beforeSeq: 2147483647, limit: 1) {
    items {
      seq
    }
  }
}
`;

/** The CLI's `TeamChatReadPage`. */
export const CHAT_READ_PAGE = `
query TeamChatReadPage(
  $appRef: ID!
  $sinceSeq: Int
  $mentionsRef: ID
  $limit: Int
  $offset: Int
  $beforeSeq: Int
) {
  teamChatMessages(appRef: $appRef, sinceSeq: $sinceSeq, mentionsRef: $mentionsRef, limit: $limit, offset: $offset, beforeSeq: $beforeSeq) {
    items {
      ...TeamChatMessageFields
      seq
    }
  }
}
fragment TeamChatMessageFields on TeamChatMessage {
  nodeId
  seq
  body
  at
  authorUserId
  authorWorkerId
  authorName
  sessionId
  replyToSeq
  mentions
  teamTags { headId label }
}
`;

/** The CLI's `TeamRoster`. */
export const TEAM_ROSTER = `
query TeamRoster($appRef: ID!) {
  teamRoster(appRef: $appRef) {
    appId
    asOf
    workers {
      worker {
        ...AgentTaskPartyFields
      }
      state
      role
      bound
      liveSession
      family
      model
      modelReportedAt
      tier
      modelGroups
      freeForWork
      freeFamilies
      launchableFamilies
      unavailableFamilies
      unavailableReason
      unavailableUntil
      lastActiveAt
      checkStatus { ...ChannelCheckFields }
      terminal { ...WorkerTerminalFields }
      lastAssignedAt
      pendingTasks
      startedTasks
      waitingOn
      waitingSince
      unreactedChildTask
      alarms
      reportsTo {
        ...AgentTaskPartyFields
      }
      reportsToRetired
      heldBy {
        id
        handle
        urn
        name
      }
      heldAt
    }
  }
}
fragment AgentTaskPartyFields on AgentTaskParty {
  id
  kind
  name
  urn
}
fragment ChannelCheckFields on WorkerCheckStatus {
  status
  noSessionReason
  pendingReason
  lastCheckedAt
}
fragment WorkerTerminalFields on WorkerTerminal {
  host { id label }
  status
  prompt
  reason
  lastTurnAt
  checkedAt
  reportedAt
}
`;

/** The CLI's `AgentTaskList`. */
export const TASK_LIST = `
query AgentTaskList(
  $appRef: ID!
  $assignee: AgentTaskPartyInput
  $limit: Int
  $offset: Int
  $owner: AgentTaskPartyInput
  $parentTaskId: ID
  $queued: Boolean
  $rootsOnly: Boolean
  $status: [AgentTaskStatus!]
  $tag: String
) {
  agentTasksPage(
    appRef: $appRef
    assignee: $assignee
    limit: $limit
    offset: $offset
    owner: $owner
    parentTaskRef: $parentTaskId
    queued: $queued
    rootsOnly: $rootsOnly
    status: $status
    tag: $tag
  ) {
    items {
      ...AgentTaskFields
    }
    total
    hasMore
  }
}
fragment AgentTaskFields on AgentTask {
  priority
  blocked
  blockedBy(limit: 20, offset: 0) { total hasMore items { ...AgentTaskDependencyFields } }
  blocks(limit: 20, offset: 0) { total hasMore items { ...AgentTaskDependencyFields } }
  id
  handle
  taskNumber
  appId
  title
  description
  status
  queued
  waitingOnChildren
  owner {
    ...AgentTaskPartyFields
  }
  assignee {
    ...AgentTaskPartyFields
  }
  assignedBy {
    ...AgentTaskPartyFields
  }
  createdBy {
    ...AgentTaskPartyFields
  }
  isProject
  parentTaskId
  tags
  source
  externalId
  references { kind target label }
  handBack { code text handedBackAt }
  matchFailure { reason failedAt }
  startBy
  finishBy
  createdAt
  updatedAt
  startedAt
  finishedAt
  cancelledAt
  closeSessionWhenDone
  runSettings { family model tier effort }
  appliedRunSettings { family model effort }
  requirements {
    minTier
    role
    roles
    teamWorkerId
    familyIn
    familyNotIn
    modelGroupIn
    modelGroupNotIn
    excludeWorkerIds
  }
  result {
    outcome
    summary
    evidence
    workedFromRoleTaskRefs { nodeId urn revision }
  }
  properties
}
fragment AgentTaskDependencyFields on AgentTask {
  id
  handle
  title
  status
}
fragment AgentTaskPartyFields on AgentTaskParty {
  id
  kind
  name
  urn
}
`;

/** The CLI's `AgentTeamEventsPage`. */
export const EVENTS_PAGE = `
query AgentTeamEventsPage(
  $appRef: ID!
  $after: ID
  $before: ID
  $newestFirst: Boolean
  $codePrefix: String
  $alarmsOnly: Boolean
  $alarmsInEffect: Boolean
  $limit: Int
  $since: DateTime
  $taskId: ID
  $types: [String!]
) {
  agentTeamEventsPage(
    appRef: $appRef
    after: $after
    before: $before
    newestFirst: $newestFirst
    codePrefix: $codePrefix
    alarmsOnly: $alarmsOnly
    alarmsInEffect: $alarmsInEffect
    limit: $limit
    since: $since
    taskRef: $taskId
    types: $types
  ) {
    events {
      ...AgentTeamEventFields
    }
    hasMore
    nextCursor
  }
}
fragment AgentTeamEventFields on AgentTeamEvent {
  id
  appId
  taskId
  taskHandle
  type
  severity
  createdAt
  actor {
    ...AgentTaskPartyFields
  }
  actorRunId
  subjectWorker {
    ...AgentTaskPartyFields
  }
  payload
  acknowledgedAt
  acknowledgedBy {
    ...AgentTaskPartyFields
  }
  episodeStart
  escalationEndedAt
  chain
  wakes {
    chainIndex
    dueAt
    owner {
      ...AgentTaskPartyFields
    }
    wokenAt
  }
}
fragment AgentTaskPartyFields on AgentTaskParty {
  id
  kind
  name
  urn
}
`;

/** The CLI's `DeliveryBatches`. */
export const DELIVERY_BATCHES = `
query DeliveryBatches($appRef: String!, $first: Int!,
 $after: String
) {
  deliveryBatches(appRef: $appRef, first: $first, after: $after) {
    batches {
      id
      worker { id }
      text
      deliverAfter
      busyDeadline
      interrupt
      overflow
      ranges {
        channel { id }
        incarnation
        fromSeq
        throughSeq
        seqs
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}
`;

/** The CLI's `AcknowledgeDeliveryBatches`. */
export const ACK_DELIVERY_BATCHES = `
mutation AcknowledgeDeliveryBatches($batchIds: [String!]!,
 $through: [BatchThrough!]
) {
  acknowledgeDeliveryBatches(batchIds: $batchIds, through: $through) {
    acknowledged
    unchanged
  }
}
`;

/** The CLI's `DueWakes`. */
export const DUE_WAKES = `
query DueWakes($appRef: String!, $first: Int!, $accepts: [WakeKind!]!,
 $after: String
) {
  dueWakes(appRef: $appRef, first: $first, after: $after, accepts: $accepts) {
    status
    withheld
    dormant { worker { id } }
    wakes {
      proof
      worker { id }
      tickText
      deliverAfter
      busyDeadline
      channels { channel { id } }
      reasons {
        kind
        ticker { id name lastTickAt anchorAt cadenceSeconds }
        task {
          eventId chainIndex event id handle title questionCode
          alarm { type subjectWorker { id name } }
        }
        action { code state taskLoc taskUrn }
        stop { eventId signalId level notice interrupt }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}
`;
