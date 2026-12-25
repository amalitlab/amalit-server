/**
 * #6403 — the first worklog write and the first team chat post in a team App
 * whose Team Agent cannot be identified. Both doors take no `teamAgentRef`, so
 * the refusal must not tell the caller to pass one; it names the step that
 * works today (role definitions on exactly one installed Agent). The codes and
 * the lookup rule are unchanged; the candidates of TEAM_AGENT_AMBIGUOUS stay.
 * Doors that DO take a `teamAgentRef` may still name it (see locateTeamAgent).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../../platform/test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;

function ctx(userId?: string): Context {
  return { workerCredential: null, db, userId, roles: ['READER'] };
}

let org: { id: string; urn: string };
let admin: { id: string };
let contrib: { id: string };
let app: { id: string; urn: string };
let session: { id: string };
let agents: { id: string; urn: string; systemMemoryId: string }[];

async function addAgent(name: string, withRoles: boolean) {
  const created = await M.createAgent({}, { orgRef: org.id, name }, ctx(admin.id));
  if (withRoles) {
    await db.node.create({
      data: {
        id: generateId(),
        memoryId: created.systemMemoryId,
        loc: 'roles:backend-engineer',
        name: 'backend-engineer',
        content: 'You are {{worker.name}}, a {{worker.role}}.',
        data: { names: ['Iris'] },
      },
    });
  }
  await db.appAgent.create({ data: { appId: app.id, agentId: created.id } });
  agents.push({ id: created.id, urn: created.urn, systemMemoryId: created.systemMemoryId });
}

beforeEach(async () => {
  await cleanDb(db);
  agents = [];
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({
    data: { id: generateId(), name: 'ts-org', urn: `ts-org-${suffix}.com` },
  });
  admin = await db.user.create({
    data: { id: generateId(), githubId: 96401, githubUsername: `ts-admin-${suffix}`, roles: ['READER'] },
  });
  contrib = await db.user.create({
    data: { id: generateId(), githubId: 96402, githubUsername: `ts-contrib-${suffix}`, roles: ['READER'] },
  });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: contrib.id, role: 'CONTRIBUTOR' } });
  app = await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` },
  });
});

async function startSession() {
  session = await M.startSession(
    {},
    { input: { id: generateId(), appRef: app.id, transcriptPath: '/tmp/ts-transcript.jsonl', host: 'devbox', tool: 'claude-code' } },
    ctx(contrib.id),
  );
  await serveEveryAgent(db);
}

const writeWorklog = () =>
  M.recordTeamWork(
    {},
    { appRef: app.id, sessionRef: session.id, tool: 'github', kind: 'pr', ref: 'o/r#6403', action: 'opened' },
    ctx(contrib.id),
  );
const postChat = () => M.createTeamChatMessage({}, { appRef: app.id, body: 'hello team' }, ctx(admin.id));

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return e as GraphQLError;
  }
  throw new Error('expected a refusal');
}

const doors: [string, () => Promise<unknown>][] = [
  ['the first worklog write', writeWorklog],
  ['the first team chat post', postChat],
];

describe.each(doors)('#6403 — %s with several Agents and no Team Agent', (_name, door) => {
  it('TEAM_AGENT_NOT_FOUND: no teamAgentRef advice; names role definitions on exactly one Agent', async () => {
    await addAgent('Alpha', false);
    await addAgent('Beta', false);
    await startSession();
    const e = await refusal(door());
    expect(e.extensions?.code).toBe('TEAM_AGENT_NOT_FOUND');
    expect(e.message).not.toMatch(/teamAgentRef/i);
    expect(e.message).toMatch(/role definitions/i);
    expect(e.message).toMatch(/exactly one installed Agent/i);
  });

  it('TEAM_AGENT_AMBIGUOUS: keeps its candidates; no teamAgentRef advice; names the step that works', async () => {
    await addAgent('Alpha', true);
    await addAgent('Beta', true);
    await startSession();
    const e = await refusal(door());
    expect(e.extensions?.code).toBe('TEAM_AGENT_AMBIGUOUS');
    expect((e.extensions?.candidates as { id: string }[]).map((c) => c.id).sort()).toEqual(agents.map((a) => a.id).sort());
    expect(e.message).not.toMatch(/teamAgentRef/i);
    expect(e.message).toMatch(/exactly one installed Agent/i);
    for (const a of agents) expect(e.message).toContain(a.urn);
  });
});
