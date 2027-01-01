/**
 * #7338 — a run tool refuses a NUL byte in `authoredWith.task` as BAD_USER_INPUT, like every other claiming door
 * (cor:dmo:060:16). Only that: run tools still record no task-used claim.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { amalitCreateNode, amalitUpdateNode } from '../../lib/runner/tools/nodeTools.js';
import type { RunToolContext } from '../../lib/runner/tools/types.js';

const NUL_TASK = 'author\u0000task';
const REFUSAL = { message: 'authoredWith.task holds no NUL byte.', extensions: { code: 'BAD_USER_INPUT' } };
const urn = (loc: string) => `hrn:node:nul-org:mem:${loc}`;

let run: RunToolContext;
let memoryId: string;
let taskId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'nul-org', urn: 'nul-org' } });
  const userId = (await db.user.create({ data: { githubId: 73380, githubUsername: 'nul-admin', handle: 'nul-admin' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'nul-org:mem', name: 'mem', class: 'knowledge' },
  })).id;
  taskId = (await db.node.create({
    data: { id: generateId(), memoryId, loc: 'author-task', name: 'Author task', isRunnable: true, content: 'instructions' },
  })).id;
  const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId } });
  await db.nodeRoleRule.create({
    data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: taskId, authorTaskRequired: true },
  });
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'free', name: 'free', content: 'body' } });
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'governed', name: 'governed', content: 'body', role: 'guide' } });
  const principal = { workerCredential: null, db, roles: [], userId } as Context;
  run = { principal, db, run: { id: 'run', organizationId: org.id } } as unknown as RunToolContext;
});

const node = (loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId } } });

describe('#7338 a NUL byte in a run tool claim', () => {
  // A claim on an ungoverned node is otherwise ignored, so before #7338 these two writes went through.
  it('create refuses it and writes no node', async () => {
    await expect(amalitCreateNode.execute(run, { urn: urn('new'), name: 'new', authoredWith: { task: NUL_TASK, revision: 1 } }))
      .rejects.toMatchObject(REFUSAL);
    expect(await node('new')).toBeNull();
  });

  it('update refuses it and changes nothing', async () => {
    await expect(amalitUpdateNode.execute(run, { urn: urn('free'), content: 'changed', authoredWith: { task: NUL_TASK, revision: 1 } }))
      .rejects.toMatchObject(REFUSAL);
    expect(await node('free')).toMatchObject({ content: 'body' });
  });

  it('refuses it on a governed node, and with no revision, as malformed input rather than an attestation answer', async () => {
    await expect(amalitUpdateNode.execute(run, { urn: urn('governed'), content: 'changed', authoredWith: { task: NUL_TASK, revision: 1 } }))
      .rejects.toMatchObject(REFUSAL);
    await expect(amalitUpdateNode.execute(run, { urn: urn('free'), content: 'changed', authoredWith: { task: NUL_TASK } }))
      .rejects.toMatchObject(REFUSAL);
    expect(await node('governed')).toMatchObject({ content: 'body' });
    expect(await node('free')).toMatchObject({ content: 'body' });
  });

  it('adds no other claim rule: a run tool write still records no task-used claim', async () => {
    await amalitUpdateNode.execute(run, { urn: urn('free'), content: 'changed', authoredWith: { task: 'none', revision: 1 } });
    await amalitUpdateNode.execute(run, { urn: urn('governed'), content: 'changed', authoredWith: { task: taskId, revision: 1 } });
    expect(await node('free')).toMatchObject({ content: 'changed', updatedUsing: null, updatedUsingReason: null });
    expect(await node('governed')).toMatchObject({ content: 'changed', authoredByTask: taskId, updatedUsing: null });
  });
});
