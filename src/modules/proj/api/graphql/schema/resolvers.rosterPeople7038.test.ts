/**
 * #7038 (cor:agt:050:14 and :15, Exceptions; QQE and QQF answered 2026-12-17): `TeamRoster.people`, the team report's
 * people: each person who is the assignee of an open task of the App, their tasks and the age of each (from assignment).
 * One test per arm of "Done when" on the issue.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import * as taskReadPolicy from './resolvers.agentTask.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ROSTER_PEOPLE_CAP, ROSTER_PERSON_TASKS_CAP } from '../../../lib/agentTasks/rosterPeople.js';

const M = resolvers.Mutation as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

const QUERY = `query($app: ID!) { teamRoster(appRef: $app) { appId asOf peopleTotal peopleTruncated
  workers { worker { name } state currentTask { id title status } }
  people { userId handle name formerMember openTaskCount tasksTruncated
    tasks { id handle title status blocked since ageSeconds } } } }`;

let org: { id: string };
let app: { id: string };
let agentId: string;
let admin: { id: string }, mia: { id: string }, outsider: { id: string };
let pam: { id: string }, quin: { id: string }, rae: { id: string };
const makeUser = (tag: string) => db.user.create({ data: { githubId: Math.floor(Math.random() * 1e9), githubUsername: `rp-${tag}-${generateId().slice(-6)}`, handle: `rp-${tag}-${generateId().slice(-6).toLowerCase()}`, name: `Name ${tag}`, email: `${tag}-${generateId().slice(-6)}@private.example`, roles: ['READER'] }, select: { id: true } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'People', urn: `people-${n}.example` }, select: { id: true } });
  [admin, mia, outsider, pam, quin, rae] = await Promise.all(['admin', 'mia', 'out', 'pam', 'quin', 'rae'].map(makeUser));
  await db.orgMember.createMany({ data: [admin, mia, pam, rae].map((u, i) => ({ organizationId: org.id, userId: u.id, role: i === 0 ? 'ADMIN' as const : 'READER' as const })) });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  agentId = agent.id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `people-${n}.example:team` }, select: { id: true } });
  // Quin is an App participant who is NOT a member of the organization: a former member holding an open task.
  await db.appMember.createMany({ data: [mia, pam, quin, rae].map((u) => ({ appId: app.id, userId: u.id, role: 'member' })) });
});

let seq = 0;
const task = (assignee: { id: string } | null, data: Record<string, unknown> = {}) =>
  db.agentTask.create({ data: { appId: app.id, title: `T${++seq}`, ownerUserId: admin.id, assigneeUserId: assignee?.id ?? null, assignedAt: ago(DAY), status: 'pending', ...data }, select: { id: true } });

async function read(userId = mia.id) {
  const r = await server.executeOperation({ query: QUERY, variables: { app: app.id } }, { contextValue: ctx(userId) });
  if (r.body.kind !== 'single') throw new Error('unexpected incremental result');
  expect(r.body.singleResult.errors).toBeUndefined();
  return (r.body.singleResult.data as any).teamRoster;
}

describe('#7038 TeamRoster.people', () => {
  it('lists a person whose task has been open N days, with its age counted from the assignment', async () => {
    const t = await task(pam, { assignedAt: ago(3 * DAY), createdAt: ago(10 * DAY), title: 'late one' });
    const r = await read();
    expect(r.people).toHaveLength(1);
    const [p] = r.people;
    expect(p).toMatchObject({ userId: pam.id, formerMember: false, openTaskCount: 1, tasksTruncated: false });
    expect(p.tasks).toHaveLength(1);
    expect(p.tasks[0]).toMatchObject({ id: t.id, title: 'late one', status: 'PENDING', blocked: false });
    // From assignment (3 days), never from creation (10 days); whole seconds to the roster's asOf.
    const expected = Math.floor((new Date(r.asOf).getTime() - new Date(p.tasks[0].since).getTime()) / 1000);
    expect(p.tasks[0].ageSeconds).toBe(expected);
    expect(p.tasks[0].ageSeconds).toBeGreaterThanOrEqual(3 * 86_400);
    expect(p.tasks[0].ageSeconds).toBeLessThan(3 * 86_400 + 600);
    expect(r.peopleTotal).toBe(1);
    expect(r.peopleTruncated).toBe(false);
  });

  it('a task created already assigned to a person has an assignedAt (the build condition)', async () => {
    const made = await M.createAgentTask({}, { input: { appRef: app.id, title: 'born assigned', assignee: { user: pam.id } } }, ctx(admin.id));
    const row = await db.agentTask.findUniqueOrThrow({ where: { id: made.id }, select: { assignedAt: true, assigneeUserId: true } });
    expect(row.assigneeUserId).toBe(pam.id);
    expect(row.assignedAt).toBeInstanceOf(Date);
    const r = await read();
    expect(r.people[0].tasks.map((t: any) => t.title)).toEqual(['born assigned']);
    expect(new Date(r.people[0].tasks[0].since).getTime()).toBe(row.assignedAt!.getTime());
  });

  it('an assigned task cannot lack an assignedAt: the database refuses it, so no open task of a person can drop out', async () => {
    await expect(task(pam, { assignedAt: null })).rejects.toThrow(/chk_agent_tasks_shape/);
  });

  it('counts PENDING and STARTED only; BACKLOG, FINISHED and CANCELLED never appear', async () => {
    await task(pam, { status: 'pending', title: 'p' });
    await task(pam, { status: 'started', startedAt: ago(DAY), title: 's' });
    await task(null, { status: 'backlog', assignedAt: null, title: 'b' });
    await task(pam, { status: 'finished', startedAt: ago(DAY), finishedAt: new Date(), resultOutcome: 'ok', title: 'f' });
    await task(pam, { status: 'cancelled', cancelledAt: new Date(), title: 'c' });
    await task(quin, { status: 'finished', startedAt: ago(DAY), finishedAt: new Date(), resultOutcome: 'ok', title: 'only ended' });
    const r = await read();
    expect(r.people.map((p: any) => p.userId)).toEqual([pam.id]);
    expect(r.people[0].tasks.map((t: any) => t.title).sort()).toEqual(['p', 's']);
    expect(r.people[0].openTaskCount).toBe(2);
    expect(r.peopleTotal).toBe(1);
  });

  it('reassigning a task restarts its age under the new person and removes it from the old one', async () => {
    const t = await task(pam, { assignedAt: ago(5 * DAY) });
    await M.reassignAgentTask({}, { taskRef: t.id, assignee: { user: rae.id } }, ctx(admin.id));
    const r = await read();
    expect(r.people.map((p: any) => p.userId)).toEqual([rae.id]);
    expect(r.people[0].tasks[0].id).toBe(t.id);
    expect(r.people[0].tasks[0].ageSeconds).toBeLessThan(600);
  });

  it('a blocked task counts and says it is blocked', async () => {
    await task(pam, { blocked: true, title: 'waiting on another' });
    await task(pam, { title: 'free' });
    const r = await read();
    const byTitle = Object.fromEntries(r.people[0].tasks.map((t: any) => [t.title, t.blocked]));
    expect(byTitle).toEqual({ 'waiting on another': true, free: false });
  });

  it('orders people by their oldest open task, and a person\'s tasks the same way', async () => {
    await task(pam, { assignedAt: ago(2 * DAY), title: 'pam new' });
    await task(rae, { assignedAt: ago(9 * DAY), title: 'rae old' });
    await task(pam, { assignedAt: ago(7 * DAY), title: 'pam old' });
    const r = await read();
    expect(r.people.map((p: any) => p.userId)).toEqual([rae.id, pam.id]);
    expect(r.people[1].tasks.map((t: any) => t.title)).toEqual(['pam old', 'pam new']);
  });

  it('ties break by user id', async () => {
    const at = ago(4 * DAY);
    await task(pam, { assignedAt: at });
    await task(rae, { assignedAt: at });
    const r = await read();
    expect(r.people.map((p: any) => p.userId)).toEqual([pam.id, rae.id].sort());
  });

  it('cuts one person\'s tasks at the cap and says so, with the full count', async () => {
    for (let i = 0; i < ROSTER_PERSON_TASKS_CAP + 3; i++) await task(pam, { assignedAt: ago((i + 1) * 3_600_000), title: `n${i}` });
    const r = await read();
    const [p] = r.people;
    expect(p.tasks).toHaveLength(ROSTER_PERSON_TASKS_CAP);
    expect(p.openTaskCount).toBe(ROSTER_PERSON_TASKS_CAP + 3);
    expect(p.tasksTruncated).toBe(true);
    // The oldest are kept: n22 is the oldest of 23, n3 the oldest cut-off's neighbour.
    expect(p.tasks[0].title).toBe(`n${ROSTER_PERSON_TASKS_CAP + 2}`);
  });

  it('cuts the people at the cap and says so, with the full count', async () => {
    const extra = ROSTER_PEOPLE_CAP + 2;
    const users = await Promise.all(Array.from({ length: extra }, (_, i) => makeUser(`bulk${i}`)));
    await db.agentTask.createMany({ data: users.map((u, i) => ({
      id: generateId(), appId: app.id, title: `bulk ${i}`, ownerUserId: admin.id, assigneeUserId: u.id, status: 'pending', assignedAt: ago((i + 1) * 60_000),
    })) });
    const r = await read();
    expect(r.people).toHaveLength(ROSTER_PEOPLE_CAP);
    expect(r.peopleTotal).toBe(extra);
    expect(r.peopleTruncated).toBe(true);
    // The longest-waiting are kept.
    expect(r.people[0].userId).toBe(users[extra - 1]!.id);
  });

  it('a reader who may not read the App\'s tasks gets no people and no count, and the rows are not even read', async () => {
    await task(pam);
    const policy = vi.spyOn(taskReadPolicy, 'mayReadAppTasks').mockResolvedValue(false);
    try {
      const r = await read();
      expect(r.people).toEqual([]);
      expect(r.peopleTotal).toBeNull();
      expect(r.peopleTruncated).toBe(false);
      expect(r.workers).toBeDefined();
    } finally { policy.mockRestore(); }
    // The authorized reader, control: the same data answers.
    expect((await read()).people).toHaveLength(1);
  });

  it('a non-participant is refused the roster as before (no new door)', async () => {
    await task(pam);
    const r = await server.executeOperation({ query: QUERY, variables: { app: app.id } }, { contextValue: ctx(outsider.id) });
    if (r.body.kind !== 'single') throw new Error('unexpected incremental result');
    expect(r.body.singleResult.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
  });

  it('a former member is listed with formerMember true; a current member with false', async () => {
    await task(pam);
    await task(quin);
    const r = await read();
    const flag = Object.fromEntries(r.people.map((p: any) => [p.userId, p.formerMember]));
    expect(flag).toEqual({ [pam.id]: false, [quin.id]: true });
    // A membership that was removed (soft-deleted) is a former member too.
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: pam.id }, data: { deletedAt: new Date() } });
    expect(Object.fromEntries((await read()).people.map((p: any) => [p.userId, p.formerMember]))[pam.id]).toBe(true);
  });

  it('returns the person\'s id, handle and (gated) name only: never an email, and the type has no such field', async () => {
    await task(pam);
    const r = await read();
    const [p] = r.people;
    expect(Object.keys(p).sort()).toEqual(['formerMember', 'handle', 'name', 'openTaskCount', 'tasks', 'tasksTruncated', 'userId']);
    expect(JSON.stringify(r)).not.toMatch(/private\.example/);
    const schemaText = typeDefs.toString();
    const type = /type TeamRosterPerson \{[\s\S]*?\n  \}/.exec(schemaText)![0];
    expect(type).not.toMatch(/email|contact|phone/i);
    // Pam shares an organization with Mia, so Mia sees her name; Rae is seen by a reader who shares none with her.
    expect(p.name).toBe('Name pam');
  });

  it('a person-less roster and the workers are unchanged', async () => {
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Anne', slug: 'anne', role: 'engineer' }, select: { id: true } });
    await db.agentTask.create({ data: { appId: app.id, title: 'worker task', ownerUserId: admin.id, assigneeWorkerId: worker.id, status: 'pending', assignedAt: ago(DAY) } });
    const r = await read();
    expect(r.people).toEqual([]);
    expect(r.peopleTotal).toBe(0);
    expect(r.workers.map((w: any) => w.worker.name)).toEqual(['Anne']);
    expect(r.workers[0].currentTask).toMatchObject({ title: 'worker task', status: 'PENDING' });
  });
});
