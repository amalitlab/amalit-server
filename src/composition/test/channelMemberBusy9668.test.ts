import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { prismaRuntime } from '../../shared/integrations/db/prismaRuntime.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { endChannelMember, isLockTimeout, memberBusyError, memberWriteTransaction } from '../../modules/platform/lib/channelMembers.js';
import * as memberResolvers from '../../modules/platform/api/graphql/schema/resolvers.channelMembers.js';

// #9668: follow-ups of #9590 (#9585). isLockTimeout reads the SQLSTATE first and the text only in the engine's own form, and
// cannot throw; the CHANNEL_MEMBER_BUSY message and SDL sentence are neutral; the ADD_* aliases are gone; a non-lock
// error is never turned into CHANNEL_MEMBER_BUSY.

const { PrismaClientKnownRequestError, PrismaClientUnknownRequestError } = prismaRuntime;

/** A raw query's lock timeout, as the installed client raises it (probed: `$executeRaw` behind a held advisory lock). */
const rawLockTimeout = () =>
  new PrismaClientKnownRequestError('Raw query failed. Code: `55P03`. Message: `ERROR: canceling statement due to lock timeout`', {
    code: 'P2010', clientVersion: '6.19.2', meta: { code: '55P03', message: 'ERROR: canceling statement due to lock timeout' },
  });

/** A model query's lock timeout: no code, the SQLSTATE only in the engine's text (probed: an insert behind an uncommitted duplicate key). */
const modelLockTimeout = () =>
  new PrismaClientUnknownRequestError(
    'Invalid `tx.organization.create()` invocation:\n\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "55P03", message: "canceling statement due to lock timeout", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })',
    { clientVersion: '6.19.2' },
  );

describe('#9668 item 1: isLockTimeout', () => {
  it('reads the SQLSTATE where the client puts it, and the engine text of a model query', () => {
    expect(isLockTimeout(rawLockTimeout())).toBe(true);
    expect(isLockTimeout(modelLockTimeout())).toBe(true);
    expect(isLockTimeout({ code: '55P03' })).toBe(true);
    expect(isLockTimeout({ meta: { driverAdapterError: { cause: { originalCode: '55P03' } } } })).toBe(true);
  });

  it('does not throw on a circular or BigInt value in the error, and still reads the code', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const big = { n: 10n };
    for (const extra of [circular, big]) {
      const err = Object.assign(new Error('boom'), { meta: { driverAdapterError: extra } });
      expect(() => isLockTimeout(err)).not.toThrow();
      expect(isLockTimeout(err)).toBe(false);
      const lock = Object.assign(rawLockTimeout(), { meta: { code: '55P03', driverAdapterError: extra } });
      expect(isLockTimeout(lock)).toBe(true);
    }
  });

  it('text alone is not a lock timeout: the phrase outside the engine form, on any other error class, does not match', () => {
    expect(isLockTimeout(new Error('lock timeout'))).toBe(false);
    expect(isLockTimeout(new Error('could not obtain lock on row'))).toBe(false);
    expect(isLockTimeout(new Error('55P03'))).toBe(false);
    expect(isLockTimeout(new PrismaClientUnknownRequestError('the user wrote "lock timeout" in a title', { clientVersion: '6.19.2' }))).toBe(false);
    expect(isLockTimeout(new PrismaClientKnownRequestError('Raw query failed. Message: `lock timeout`', {
      code: 'P2010', clientVersion: '6.19.2', meta: { code: 'XX000', message: 'lock timeout' },
    }))).toBe(false);
    // The engine form on a plain Error is not the engine's error.
    expect(isLockTimeout(new Error('PostgresError { code: "55P03", message: "x" }'))).toBe(false);
    for (const v of [null, undefined, 0, '55P03', 'lock timeout']) expect(isLockTimeout(v)).toBe(false);
  });
});

describe('#9668 items 2 and 5: neutral wording', () => {
  it('the BUSY message names no act the call may not have waited for', () => {
    const e = memberBusyError();
    expect(e.extensions).toEqual({ code: 'CHANNEL_MEMBER_BUSY', retryable: true });
    expect(e.message).not.toMatch(/merge|transfer|erasure|delete/i);
    expect(e.message).toMatch(/nothing was written/i);
  });

  it('the SDL states CHANNEL_MEMBER_BUSY in one client-facing sentence on each member write, with no internals', () => {
    const sentence = 'When another change holds what this call needs for more than a few seconds, the call is refused with CHANNEL_MEMBER_BUSY (extensions.retryable true); nothing was written, and calling again is safe.';
    const flat = typeDefs.replace(/\s+/g, ' ');
    expect(flat.split(sentence).length - 1, 'join, leave, add, update, remove').toBe(5);
    expect(flat.split('CHANNEL_MEMBER_BUSY').length - 1).toBe(5);
    expect(flat).not.toMatch(/a person's row an erasure holds/);
  });
});

describe('#9668 item 4: the add uses the MEMBER_* bounds', () => {
  it('the ADD_* aliases are gone', () => {
    for (const name of ['ADD_TX_TIMEOUT_MS', 'ADD_TX_MAX_WAIT_MS', 'ADD_LOCK_TIMEOUT_MS']) expect(name in memberResolvers).toBe(false);
  });
});

describe('#9668 item 8: a non-lock error is never CHANNEL_MEMBER_BUSY', () => {
  beforeEach(async () => {
    await cleanDb(db);
  });

  it('memberWriteTransaction rethrows a refusal from inside the transaction unchanged', async () => {
    const refusal = new GraphQLError('paused', { extensions: { code: 'CHANNEL_MEMBER_PAUSED' } });
    await expect(memberWriteTransaction(db, async () => { throw refusal; })).rejects.toBe(refusal);
    const other = new PrismaClientKnownRequestError('Raw query failed.', { code: 'P2010', clientVersion: '6.19.2', meta: { code: '23505', message: 'duplicate' } });
    await expect(memberWriteTransaction(db, async () => { throw other; })).rejects.toBe(other);
  });

  it('endChannelMember with no active row answers false, not BUSY', async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    const org = await db.organization.create({ data: { id: generateId(), name: 'r9668', urn: `r9668-${t}` } });
    const user = await db.user.create({ data: { id: generateId(), githubId: 966801, githubUsername: `r9668-${t}` } });
    const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } });
    const { channel } = await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: user.id });
    const row = await db.channelMember.create({ data: { channelId: channel.id, userId: user.id, removedAt: new Date() } });
    expect(await endChannelMember(db, row.id, user.id)).toBe(false);
  });
});
