/** #4494: the seat and verdict refusals name the remedy. Codes and outcomes are unchanged; only the message text moves. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as Record<string, (...args: any[]) => Promise<any>>;
const H = 'a'.repeat(40), H2 = 'b'.repeat(40);
const REMEDY = 'Post the verdict as a signed PR receipt at the exact head, which is the record when a seat cannot bind.';
const UNBINDABLE = 'post the verdict as a signed PR receipt at the exact head, which is then the record.';
let owner: any, author: any, reviewer: any, app: any, build: any;
const ctx = (userId: string) => ({ workerCredential: null, db, userId, roles: ['READER' as const] });
const refused = (code: string, message: string) => ({ extensions: { code }, message });
const PR = [{ kind: 'PULL_REQUEST', target: 'https://github.com/example/project/pull/1' }];
const child = (parent: string, who = author.id) => M.createAgentTask!({}, { input: { parentTaskRef: parent, title: 'Seat', source: 'synthetic', assignee: { user: reviewer.id } } }, ctx(who));
const seatCmd = (taskRef: string, head = H, who = author.id) => M.assignReviewSeat!({}, { taskRef, slot: 'local', head }, ctx(who));
const verdictCmd = (taskRef: string, head = H, who = reviewer.id) => M.recordReviewVerdict!({}, { taskRef, head, verdict: 'APPROVE' }, ctx(who));
const finishTask = async (id: string, who: string, outcome = 'done') => {
  await M.startAgentTask!({}, { taskRef: id }, ctx(who));
  await M.finishAgentTask!({}, { taskRef: id, result: { outcome } }, ctx(who));
};
async function readyBuild() {
  await M.setReviewSchedule!({}, { taskRef: build.id, slots: ['local'] }, ctx(owner.id));
  await M.freezePullRequestHead!({}, { taskRef: build.id, head: H }, ctx(author.id));
}

beforeEach(async () => {
  await cleanDb(db);
  [owner, author, reviewer] = await Promise.all(['owner', 'author', 'reviewer'].map(handle => db.user.create({ data: { handle } })));
  const org = await db.organization.create({ data: { name: 'Remedy', urn: `remedy-${generateId()}.test` } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Remedy', urn: `${org.urn}:app` } });
  for (const u of [owner, author, reviewer]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  build = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Build', source: 'synthetic', assignee: { user: author.id }, references: PR } }, ctx(owner.id));
});

describe('#4494 refusal texts name the remedy (rows 1-7)', () => {
  it('row 1: a new seat under an ended PR build task', async () => {
    await readyBuild(); await finishTask(build.id, author.id);
    await expect(child(build.id)).rejects.toMatchObject(refused('TASK_ENDED',
      `This task is finished; an ended task never moves again. A child task cannot be created under an ended build task. If it was meant as a review seat, post the verdict as a signed PR receipt at the exact head, which is the record when a seat cannot bind.`));
  });
  it('row 1 generic: a child under an ended ordinary task keeps the plain refusal, no PR advice', async () => {
    const plain = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Plain', source: 'synthetic', assignee: { user: author.id } } }, ctx(owner.id));
    await finishTask(plain.id, author.id);
    await expect(child(plain.id)).rejects.toMatchObject(refused('TASK_ENDED', 'This task is finished; an ended task never moves again.'));
  });
  it('row 2: pr seat on a seat that has itself ended', async () => {
    await readyBuild(); const t = await child(build.id); await finishTask(t.id, reviewer.id);
    await expect(seatCmd(t.id)).rejects.toMatchObject(refused('TASK_ENDED',
      `This task is finished; an ended task never moves again. A seat binds only while its task is live. ${REMEDY}`));
  });
  it('row 3: pr verdict on a seat that has itself ended', async () => {
    await readyBuild(); const t = await child(build.id); await seatCmd(t.id); await finishTask(t.id, reviewer.id, 'failed'); // #5036: no verdict, so only failed or cancelled finishes it
    await expect(verdictCmd(t.id)).rejects.toMatchObject(refused('TASK_ENDED',
      `This task is finished; an ended task never moves again. A verdict is recorded only on a live seat. ${REMEDY}`));
  });
  it('row 4: pr verdict on a live seat that was never bound', async () => {
    await readyBuild(); const t = await child(build.id); await M.startAgentTask!({}, { taskRef: t.id }, ctx(reviewer.id));
    await expect(verdictCmd(t.id)).rejects.toMatchObject(refused('REVIEW_SEAT_UNASSIGNED',
      `The task has no assigned review seat: it was never bound with pr seat. ${REMEDY}`));
  });
  it('row 5: pr seat on a parentless task', async () => {
    const root = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Root', project: true, source: 'synthetic', assignee: { user: author.id } } }, ctx(owner.id));
    await expect(seatCmd(root.id, H, owner.id)).rejects.toMatchObject(refused('REVIEW_SEAT_UNASSIGNED',
      `A seat must be a child of the build task. ${REMEDY}`));
  });
  it('row 6: pr seat on a child of a task with no frozen head names pr freeze with the build task and the head (#8237)', async () => {
    const other = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Not frozen', source: 'synthetic', assignee: { user: author.id } } }, ctx(owner.id));
    const t = await child(other.id);
    await expect(seatCmd(t.id)).rejects.toMatchObject(refused('REVIEW_HEAD_MISMATCH',
      `This build task has no frozen head. Freeze it first; only the build task's assignee records it: pr freeze ${other.handle} --head ${H}. Then bind the seat. If the seat truly cannot bind, ${UNBINDABLE}`));
  });
  it('row 6b: pr seat at a head other than the frozen one says which head is frozen, binds there by default and names pr freeze only for a moved head (#8237)', async () => {
    await readyBuild(); const t = await child(build.id);
    await expect(seatCmd(t.id, H2)).rejects.toMatchObject(refused('REVIEW_HEAD_MISMATCH',
      `This is not the build task's frozen head (frozen: ${H}; given: ${H2}). Bind at the frozen head. Only if the head has really moved, the build assignee re-freezes: pr freeze ${build.handle} --head <new head>. If the seat truly cannot bind, ${UNBINDABLE}`));
  });
  it('#8383: the head-mismatch refusal says who runs pr freeze, and a non-assignee who follows it is refused', async () => {
    const other = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Not frozen', source: 'synthetic', assignee: { user: author.id }, references: PR } }, ctx(owner.id));
    const t = await child(other.id);
    await expect(seatCmd(t.id)).rejects.toMatchObject({ extensions: { code: 'REVIEW_HEAD_MISMATCH' }, message: expect.stringContaining("only the build task's assignee records it: pr freeze") });
    await expect(M.freezePullRequestHead!({}, { taskRef: other.id, head: H }, ctx(owner.id))).rejects.toBeDefined(); // the seat's owner is not the build assignee
  });
  it('#8383: pr seat lower-cases the head it is given, so an upper-case SHA binds the frozen head', async () => {
    await readyBuild(); const t = await child(build.id);
    await M.assignReviewSeat!({}, { taskRef: t.id, slot: 'local', head: H.toUpperCase() }, ctx(author.id));
    const seat = await db.agentTeamEvent.findFirst({ where: { taskId: t.id, type: 'review.seat.assigned' } });
    expect((seat!.payload as any).head).toBe(H);
  });
  it('#8383: the readiness caller keeps the default text of frozen()', async () => {
    await M.setReviewSchedule!({}, { taskRef: build.id, slots: ['local'] }, ctx(owner.id));
    await expect(resolvers.Query.pullRequestReadiness!({}, { taskRef: build.id, head: H }, ctx(owner.id)))
      .rejects.toMatchObject(refused('PR_HEAD_NOT_FROZEN', "This is not the build task's frozen head."));
  });
  it('row 7: pr verdict at a head other than the assigned one', async () => {
    await readyBuild(); const t = await child(build.id); await seatCmd(t.id); await M.startAgentTask!({}, { taskRef: t.id }, ctx(reviewer.id));
    await expect(verdictCmd(t.id, H2)).rejects.toMatchObject(refused('REVIEW_HEAD_MISMATCH',
      `The verdict head differs from the assigned head. Record at the head the seat was bound to. If the seat truly cannot record, ${UNBINDABLE}`));
  });
  it('the unchanged outcomes: a live seat at the frozen head still binds and records', async () => {
    await readyBuild(); const t = await child(build.id); await seatCmd(t.id); await M.startAgentTask!({}, { taskRef: t.id }, ctx(reviewer.id));
    await expect(verdictCmd(t.id)).resolves.toBeTruthy();
  });
});
