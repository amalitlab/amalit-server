/**
 * hadron-server#4534 (SECURITY F1 on #7865): a stored `entry_node_urn` is kept verbatim, so once the server reads `ama:`
 * it can be stored under `ama:node:` too. An owner's rename and a merge re-root every spelling the server reads, and keep
 * the scheme each row was stored with.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { platformOwnerRootRenamed, platformUsersMerged } from './ownerRootHandlers.js';

const T = `${Date.now()}`.slice(-6);
const old = `old${T}`, fresh = `new${T}`;
/** Every spelling of one entry node the server reads, the bare form included. */
const SPELLINGS = (root: string) => [`ama:node:${root}:diary:start`, `hrn:node:${root}:diary:start`, `urn:node:${root}:diary:start`, `${root}:diary:start`];

let user: { id: string };
let other: { id: string };
let scheduleIds: string[];

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { id: generateId(), githubId: 4534_000 + Math.floor(Math.random() * 900), githubUsername: `src${T}`, handle: old } });
  other = await db.user.create({ data: { id: generateId(), githubId: 4534_900 + Math.floor(Math.random() * 90), githubUsername: `tgt${T}`, handle: fresh } });
  const org = await db.organization.create({ data: { id: generateId(), name: `org${T}`, urn: `org${T}` } });
  const app = await db.app.create({ data: { id: generateId(), name: 'A', urn: `org${T}:tool`, organizationId: org.id } });
  scheduleIds = [];
  for (const [i, entryNodeUrn] of SPELLINGS(old).entries()) {
    const id = generateId();
    await db.agentSchedule.create({ data: { id, organizationId: org.id, appId: app.id, name: `s${i}`, cron: '0 * * * *', entryNodeUrn } });
    scheduleIds.push(id);
  }
});

const entries = async () => {
  const rows = await db.agentSchedule.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, entryNodeUrn: true } });
  return scheduleIds.map((id) => rows.find((r) => r.id === id)!.entryNodeUrn);
};

describe('#4534: an owner root change re-roots an entry node URN under every scheme the server reads', () => {
  it('a rename', async () => {
    await db.$transaction((tx) => platformOwnerRootRenamed(tx, { owner: { kind: 'user', id: user.id }, oldRoot: old, newRoot: fresh }));
    expect(await entries()).toEqual(SPELLINGS(fresh));
  });

  it('a merge', async () => {
    await db.$transaction((tx) =>
      platformUsersMerged(tx, {
        sourceUserId: user.id, targetUserId: other.id, targetHandle: fresh, sourceHandle: old,
        memoryRemap: [[`${old}:diary`, `${fresh}:diary`]],
      }),
    );
    expect(await entries()).toEqual(SPELLINGS(fresh));
  });
});
