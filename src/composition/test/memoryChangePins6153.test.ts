/**
 * #6153: pins for the three places where `core`'s memory doors run a module above's work inside their own transaction,
 * written on the code before the hooks were cut (so they hold what the doors did, not what the hooks promise):
 *
 * - `encryptMemory` converts the state kept for each chat root and clears the stored answers of its turns, in the node's
 *   conversion transaction, and refuses afterwards when a row could not be converted;
 * - `linkMemoryToUser` (an anonymous memory promoted with a key) does the same for every root of the memory in the
 *   promotion's transaction, and a row it cannot convert refuses the whole promotion;
 * - `updateMemory` checks a visibility change before its transaction and again inside it, and then revokes the Agent
 *   links that only a PUBLIC memory justified.
 *
 * Each door's operations are RECORDED through the client it is given (model, action and arguments; raw SQL with its
 * text; where each transaction begins and ends) and held to a recording made on the code before the cut
 * (`__fixtures__/memoryChangeStatementOrder6153.<case>.txt`; `AMALIT_RECORD_MEMORY_CHANGE_ORDER=1` writes them). So a
 * statement that moved, left the transaction or changed its arguments fails here, by its number. The other tests
 * hold what a recording cannot show: that a write is undone with the transaction it ran in (a failure injected right
 * after the door's transaction callback returns), the whole refusal, and where each check stands among the door's
 * own checks.
 */
import { readRenamedEnv } from '../../shared/lib/renamedEnv.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { withTestOperationKey } from '../../shared/test/operationKey.js';
import { isAuthenticatedDataEnvelope } from '../../modules/core/lib/nodeCrypto.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

/** Fixed ids, so every list ordered by id is ordered the same in every run, and a recording names them. */
const fid = (n: number): string => `6153c${String(n).padStart(27, '0')}`;
const IDS = {
  ORG: fid(1), OTHER_ORG: fid(2), OWNER: fid(3), APP_USER: fid(4), AGENT: fid(5), APP: fid(6), FOREIGN_AGENT: fid(7),
  OWN_AGENT: fid(8), MEMORY: fid(10), ROOT: fid(11), PLAIN: fid(12), BLOCKED: fid(13), TOMB: fid(14), TURN_PLAIN: fid(20),
  TURN_SEALED: fid(21), FOREIGN_LINK: fid(30), OWN_LINK: fid(31), OWN_PUBLIC_AGENT: fid(32), OWN_PUBLIC_LINK: fid(33),
} as const;
const NAMES = new Map<string, string>(Object.entries(IDS).map(([k, v]) => [v, k]));

const DATA_KEY = Buffer.alloc(32, 7).toString('base64');
const KEY = parseDataKey(DATA_KEY);
const TAMPERED = { __enc: 'tampered-envelope' };
const PLAIN_STATE = { conversationName: 'intake', stageName: 'first' };
const PLAIN_ANSWER = { displayMessage: 'SYNTHETIC-PLAIN-ANSWER' };

// ── The recorder ───────────────────────────────────────────────────────────────────────────────────────────────

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');
const RECORD = readRenamedEnv('RECORD_MEMORY_CHANGE_ORDER') === '1';

/** What differs between two runs (the clock, generated ids, ciphertext, hashes) is replaced by a word. */
function plain(value: unknown, key = ''): unknown {
  if (value instanceof Date) return '<date>';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') {
    if (NAMES.has(value)) return `<${NAMES.get(value)}>`;
    if (/^enc:v1:/.test(value) || /enc$|verifier|hash/i.test(key)) return '<opaque>';
    let s = value;
    for (const [raw, name] of NAMES) s = s.split(raw).join(`<${name}>`);
    return s
      .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<date>')
      .replace(/\b[0-9a-f]{32}\b/g, '<id>')
      .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '<id>')
      .replace(/\bc[a-z0-9]{24}\b/g, '<id>');
  }
  if (Array.isArray(value)) {
    const items = value.map((v) => plain(v, key));
    return (key === 'in' || key === 'notIn') && items.every((v) => typeof v === 'string') ? [...(items as string[])].sort() : items;
  }
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (Array.isArray(o.strings) && Array.isArray(o.values)) return { sql: (o.strings as string[]).join('?').replace(/\s+/g, ' ').trim(), values: plain(o.values) };
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, plain(o[k], k)]));
  }
  return value;
}

function rawOf(args: unknown): unknown {
  if (Array.isArray(args) && Array.isArray(args[0]) && 'raw' in (args[0] as object)) {
    return { sql: (args[0] as string[]).join('?').replace(/\s+/g, ' ').trim(), values: plain(args.slice(1)) };
  }
  return plain(args);
}

/** A client that writes down every operation sent through it and through any transaction opened on it, and where each transaction begins and ends. */
function recording(): { client: PrismaClient; lines: string[] } {
  const lines: string[] = [];
  const extended = db.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        lines.push(`${model ? `${model}.` : ''}${operation} ${JSON.stringify(model ? plain(args) : rawOf(args))}`);
        return query(args);
      },
    },
  }) as unknown as PrismaClient;
  const client = new Proxy(extended, {
    get(target, prop, receiver) {
      if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => {
        lines.push('BEGIN');
        try {
          const r = await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
          lines.push('COMMIT');
          return r;
        } catch (e) {
          lines.push('ROLLBACK');
          throw e;
        }
      };
    },
  });
  return { client, lines };
}

function holdAgainstRecording(name: string, lines: string[]): void {
  const file = join(FIXTURES, `memoryChangeStatementOrder6153.${name}.txt`);
  const text = `${lines.join('\n')}\n`;
  if (RECORD) { mkdirSync(FIXTURES, { recursive: true }); writeFileSync(file, text); return; }
  expect(existsSync(file), `no recording for "${name}": see the head of this file`).toBe(true);
  const recorded = readFileSync(file, 'utf8');
  if (text === recorded) return;
  const want = recorded.split('\n');
  const at = lines.findIndex((line, i) => line !== want[i]);
  const i = at === -1 ? lines.length : at;
  expect.fail(`"${name}": operation ${i + 1} differs from the recording (${lines.length} sent, ${want.length - 1} recorded).\n  recorded: ${(want[i] || '(none)').slice(0, 600)}\n  sent:     ${(lines[i] ?? '(none)').slice(0, 600)}`);
}

/**
 * The shared client, except that the `n`th `$transaction` it opens (counted from 1) fails right AFTER its callback
 * returned, so whatever the callback wrote is rolled back with it. `opened` counts them.
 */
function failingAfter(n: number): { client: PrismaClient; opened: () => number } {
  let count = 0;
  const client = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
      return (fn: unknown, ...rest: unknown[]) => {
        count += 1;
        if (count !== n || typeof fn !== 'function') return (target.$transaction as (...a: unknown[]) => unknown)(fn, ...rest);
        return (target.$transaction as (...a: unknown[]) => unknown)(async (tx: unknown) => {
          await (fn as (t: unknown) => Promise<unknown>)(tx);
          throw new Error('INJECTED: after the transaction callback');
        }, ...rest);
      };
    },
  }) as PrismaClient;
  return { client, opened: () => count };
}

const refusalOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};

// ── The worlds ──────────────────────────────────────────────────────────────────────────────────────────────────

beforeEach(async () => {
  await cleanDb(db);
  await db.organization.create({ data: { id: IDS.ORG, name: 'pins6153', urn: 'pins6153.example' } });
  await db.organization.create({ data: { id: IDS.OTHER_ORG, name: 'other6153', urn: 'other6153.example' } });
  await db.user.create({ data: { id: IDS.OWNER, handle: 'owner6153pins', roles: [] } });
  await db.orgMember.create({ data: { organizationId: IDS.ORG, userId: IDS.OWNER, role: 'ADMIN' } });
  await db.agent.create({ data: { id: IDS.AGENT, organizationId: IDS.ORG, name: 'pins agent', urn: 'pins6153.example:agent' } });
});

const turn = (id: string, chatRootNodeId: string, userId: string, result: unknown) =>
  db.chatTurn.create({ data: { id, chatRootNodeId, userId, kind: 'TURN', clientKey: id, state: 'APPLIED', result: result as never } });

/** A private memory with a chat root (state kept in plaintext, one plaintext and one sealed stored answer), a plain node, and optionally a root whose state cannot be converted. */
async function privateMemory(opts: { blocked?: boolean } = {}): Promise<void> {
  await db.memory.create({ data: { id: IDS.MEMORY, organizationId: IDS.ORG, urn: 'pins6153.example:enc', name: 'enc', class: 'private', userId: IDS.OWNER, createdBy: IDS.OWNER, userMemoryOfAgentId: IDS.AGENT } });
  await db.node.create({ data: { id: IDS.ROOT, memoryId: IDS.MEMORY, loc: 'chats:root', name: 'root', nodeType: 'record', createdBy: IDS.OWNER, content: 'ROOT-CONTENT', data: { title: 'root' } } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: IDS.ROOT, state: PLAIN_STATE } });
  await turn(IDS.TURN_PLAIN, IDS.ROOT, IDS.OWNER, PLAIN_ANSWER);
  const { encryptNodeFieldsWithKey } = await import('../../modules/core/lib/nodeCrypto.js');
  await turn(IDS.TURN_SEALED, IDS.ROOT, IDS.OWNER, encryptNodeFieldsWithKey({ data: { displayMessage: 'already sealed' } }, KEY).data);
  await db.node.create({ data: { id: IDS.PLAIN, memoryId: IDS.MEMORY, loc: 'notes', name: 'notes', createdBy: IDS.OWNER, content: 'PLAIN-CONTENT' } });
  if (opts.blocked) {
    await db.node.create({ data: { id: IDS.BLOCKED, memoryId: IDS.MEMORY, loc: 'chats:bad', name: 'bad', nodeType: 'record', createdBy: IDS.OWNER, content: 'BAD-CONTENT', data: {} } });
    await db.chatRootEngineState.create({ data: { chatRootNodeId: IDS.BLOCKED, state: TAMPERED } });
  }
}

const ownerCtx = (client: PrismaClient = db): Context => ({ workerCredential: null, db: client, userId: IDS.OWNER, roles: [], portalHumanUserId: IDS.OWNER } as Context);
const encrypt = (client: PrismaClient = db) => encryptWithSecret(null, { memoryRef: IDS.MEMORY, dataKey: DATA_KEY }, ownerCtx(client));

/** An App's anonymous memory, with a chat root and its stored answers, a plain node, a tombstoned root, and optionally a root whose state cannot be converted. The App's user exists already, so no random handle is minted. */
async function anonymousMemory(opts: { blocked?: boolean } = {}): Promise<void> {
  await db.app.create({ data: { id: IDS.APP, name: 'pins app', urn: 'pins6153.example:app', organizationId: IDS.ORG, identifyUserMethod: 'SECRET', createUserPermission: 'IMPLICIT' } });
  await db.appAgent.create({ data: { appId: IDS.APP, agentId: IDS.AGENT } });
  await db.user.create({ data: { id: IDS.APP_USER, handle: 'appuser6153pins', externalAppId: IDS.APP, externalId: 'pins-6153', identityProvider: 'APP', createdBy: IDS.APP } });
  await db.memory.create({ data: { id: IDS.MEMORY, organizationId: IDS.ORG, appId: IDS.APP, userMemoryOfAgentId: IDS.AGENT, userId: null, createdBy: null, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86_400_000), urn: 'pins6153.example:anon', name: 'anon' } });
  await db.node.create({ data: { id: IDS.ROOT, memoryId: IDS.MEMORY, loc: 'chats:root', name: 'root', nodeType: 'record', content: 'ROOT-CONTENT', data: {} } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: IDS.ROOT, state: PLAIN_STATE } });
  await turn(IDS.TURN_PLAIN, IDS.ROOT, IDS.APP_USER, PLAIN_ANSWER);
  await db.node.create({ data: { id: IDS.PLAIN, memoryId: IDS.MEMORY, loc: 'notes', name: 'notes', content: 'PLAIN-CONTENT' } });
  await db.node.create({ data: { id: IDS.TOMB, memoryId: IDS.MEMORY, loc: 'chats:gone', name: 'gone', nodeType: 'record', content: 'GONE', data: {}, deletedAt: new Date() } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: IDS.TOMB, state: PLAIN_STATE } });
  if (opts.blocked) {
    await db.node.create({ data: { id: IDS.BLOCKED, memoryId: IDS.MEMORY, loc: 'chats:bad', name: 'bad', nodeType: 'record', content: 'BAD-CONTENT', data: {} } });
    await db.chatRootEngineState.create({ data: { chatRootNodeId: IDS.BLOCKED, state: TAMPERED } });
  }
}

const appCtx = (client: PrismaClient = db): Context => ({ workerCredential: null, db: client, appId: IDS.APP, roles: [] } as Context);
const promote = (client: PrismaClient = db) =>
  withTestOperationKey(DATA_KEY, IDS.APP, () => M.linkMemoryToUser(null, { memoryRef: IDS.MEMORY, externalUserId: 'pins-6153' }, appCtx(client)));

/** A PUBLIC knowledge memory of the organization, linked read-only by another organization's Agent and by the organization's own (not PUBLIC) Agent. */
async function publicKnowledge(opts: { ownPublicAgent?: boolean } = {}): Promise<void> {
  await db.memory.create({ data: { id: IDS.MEMORY, organizationId: IDS.ORG, urn: 'pins6153.example:pub', name: 'pub', class: 'knowledge', visibility: 'PUBLIC' } });
  await db.agent.create({ data: { id: IDS.FOREIGN_AGENT, organizationId: IDS.OTHER_ORG, name: 'foreign', urn: 'other6153.example:foreign', visibility: 'PUBLIC' } as never });
  await db.agent.create({ data: { id: IDS.OWN_AGENT, organizationId: IDS.ORG, name: 'own', urn: 'pins6153.example:own' } });
  await db.agentMemoryItem.create({ data: { id: IDS.FOREIGN_LINK, agentId: IDS.FOREIGN_AGENT, memoryId: IDS.MEMORY, role: 'read' } });
  await db.agentMemoryItem.create({ data: { id: IDS.OWN_LINK, agentId: IDS.OWN_AGENT, memoryId: IDS.MEMORY, role: 'read' } });
  if (opts.ownPublicAgent) await ownPublicAgentLinking();
}
async function ownPublicAgentLinking(): Promise<void> {
  await db.agent.create({ data: { id: IDS.OWN_PUBLIC_AGENT, organizationId: IDS.ORG, name: 'ownpublic', urn: 'pins6153.example:ownpublic', visibility: 'PUBLIC' } as never });
  await db.agentMemoryItem.create({ data: { id: IDS.OWN_PUBLIC_LINK, agentId: IDS.OWN_PUBLIC_AGENT, memoryId: IDS.MEMORY, role: 'read' } });
}
const narrow = (client: PrismaClient = db, extra: Record<string, unknown> = {}) =>
  M.updateMemory(null, { ref: IDS.MEMORY, visibility: 'ORGANIZATION', ...extra }, ownerCtx(client));
const link = (id: string) => db.agentMemoryItem.findUniqueOrThrow({ where: { id } });
const visibilityOf = async () => (await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } })).visibility;
const OWN_PUBLIC_REFUSAL = 'Cannot make this memory non-public: it is knowledge of the PUBLIC agent "ownpublic". Make the agent non-public first, or unlink the memory (cor:acl:080:03).';

const stateOf = async (id: string) => (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: id } })).state;
const answerOf = async (id: string) => (await db.chatTurn.findUniqueOrThrow({ where: { id } })).result;

// ── The recordings ──────────────────────────────────────────────────────────────────────────────────────────────

describe('each door sends the operations it sent before the hooks, in the same order and transactions', () => {
  it('encryptMemory, a clean conversion', async () => {
    await privateMemory();
    const { client, lines } = recording();
    await encrypt(client);
    holdAgainstRecording('encrypt-clean', lines);
  });

  it('encryptMemory, a root it cannot convert (refused after the history passes)', async () => {
    await privateMemory({ blocked: true });
    const { client, lines } = recording();
    const e = await refusalOf(encrypt(client));
    expect(e.extensions?.code).toBe('ENCRYPTION_INCOMPLETE');
    holdAgainstRecording('encrypt-held-back', lines);
  });

  it('linkMemoryToUser, a promotion with a key', async () => {
    await anonymousMemory();
    const { client, lines } = recording();
    await promote(client);
    holdAgainstRecording('promote-clean', lines);
  });

  it('linkMemoryToUser, a root it cannot convert (the promotion is refused whole)', async () => {
    await anonymousMemory({ blocked: true });
    const { client, lines } = recording();
    const e = await refusalOf(promote(client));
    expect(e.extensions?.code).toBe('ENCRYPTION_INCOMPLETE');
    holdAgainstRecording('promote-held-back', lines);
  });

  it('updateMemory, a narrowing that revokes a foreign link', async () => {
    await publicKnowledge();
    const { client, lines } = recording();
    await narrow(client);
    holdAgainstRecording('narrow', lines);
  });

  it('updateMemory, a narrowing refused before the transaction', async () => {
    await publicKnowledge({ ownPublicAgent: true });
    const { client, lines } = recording();
    const e = await refusalOf(narrow(client));
    expect(e.message).toBe(OWN_PUBLIC_REFUSAL);
    holdAgainstRecording('narrow-refused', lines);
  });
});

// ── encryptMemory ───────────────────────────────────────────────────────────────────────────────────────────────

describe('encryptMemory: the conversion of a chat root runs in the node\'s conversion transaction', () => {
  it('converts the state and clears the plaintext answer, keeps the sealed one', async () => {
    await privateMemory();
    await encrypt();
    expect(isAuthenticatedDataEnvelope(await stateOf(IDS.ROOT), KEY)).toBe(true);
    expect(await answerOf(IDS.TURN_PLAIN)).toBeNull();
    expect(isAuthenticatedDataEnvelope(await answerOf(IDS.TURN_SEALED), KEY)).toBe(true);
  });

  it('a failure right after the root\'s conversion transaction undoes its state conversion and its cleared answer', async () => {
    await privateMemory();
    // Transaction 1 is the flip; transaction 2 converts the first node by id, the chat root.
    const { client, opened } = failingAfter(2);
    const e = await refusalOf(encrypt(client));
    expect(e.message).toBe('INJECTED: after the transaction callback');
    expect(opened()).toBe(2);
    expect((await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } })).isEncrypted).toBe(true);
    expect(await stateOf(IDS.ROOT)).toEqual(PLAIN_STATE);
    expect(await answerOf(IDS.TURN_PLAIN)).toEqual(PLAIN_ANSWER);
    expect((await db.node.findUniqueOrThrow({ where: { id: IDS.ROOT } })).content).toBe('ROOT-CONTENT');
  });

  it('a root it cannot convert: the other rows convert, then the whole refusal, after the history passes', async () => {
    await privateMemory({ blocked: true });
    const e = await refusalOf(encrypt());
    expect(e.message).toBe('Encryption conversion is incomplete.');
    expect(e.extensions).toEqual({
      code: 'ENCRYPTION_INCOMPLETE', memoryId: IDS.MEMORY, operation: 'ENCRYPT_MEMORY', phase: 'CHAT_ENGINE_STATE',
      reason: 'UNAUTHENTICATED_ENVELOPE', blockedEngineStateCount: 1, blockedEngineStateRootIds: [IDS.BLOCKED],
      progressCommitted: true, retryable: false,
    });
    expect(await stateOf(IDS.BLOCKED)).toEqual(TAMPERED);
    expect(isAuthenticatedDataEnvelope(await stateOf(IDS.ROOT), KEY)).toBe(true);
    expect(await answerOf(IDS.TURN_PLAIN)).toBeNull();
    // A retry converts nothing more: the same refusal, now with no progress committed.
    const again = await refusalOf(encrypt());
    expect(again.extensions).toMatchObject({ blockedEngineStateCount: 1, blockedEngineStateRootIds: [IDS.BLOCKED], progressCommitted: false });
  });

  it('a retry after a clean conversion converts nothing (the answer is counted as progress only when cleared)', async () => {
    await privateMemory();
    await encrypt();
    const { client, lines } = recording();
    await encrypt(client);
    // No node update and no answer cleared on the second run.
    expect(lines.some((l) => l.startsWith('Node.update '))).toBe(false);
    expect(lines.some((l) => /UPDATE chat_turns/.test(l))).toBe(false);
  });
});

// ── linkMemoryToUser ────────────────────────────────────────────────────────────────────────────────────────────

describe('linkMemoryToUser: the conversion runs in the promotion\'s transaction', () => {
  it('converts the state of every root (a tombstoned one too) and clears the plaintext answer', async () => {
    await anonymousMemory();
    await promote();
    expect(isAuthenticatedDataEnvelope(await stateOf(IDS.ROOT), KEY)).toBe(true);
    expect(isAuthenticatedDataEnvelope(await stateOf(IDS.TOMB), KEY)).toBe(true);
    expect(await answerOf(IDS.TURN_PLAIN)).toBeNull();
    expect((await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } })).isEncrypted).toBe(true);
  });

  it('a root it cannot convert refuses the whole promotion: nothing converted, nothing cleared, the memory as it was', async () => {
    await anonymousMemory({ blocked: true });
    const before = await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } });
    const e = await refusalOf(promote());
    expect(e.message).toBe('Encryption conversion is incomplete.');
    expect(e.extensions).toEqual({
      code: 'ENCRYPTION_INCOMPLETE', memoryId: IDS.MEMORY, operation: 'PROMOTE_ANONYMOUS_MEMORY', phase: 'CHAT_ENGINE_STATE',
      reason: 'UNAUTHENTICATED_ENVELOPE', blockedEngineStateCount: 1, blockedEngineStateRootIds: [IDS.BLOCKED],
      progressCommitted: false, retryable: false,
    });
    expect(await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } })).toEqual(before);
    expect(await stateOf(IDS.ROOT)).toEqual(PLAIN_STATE);
    expect(await stateOf(IDS.TOMB)).toEqual(PLAIN_STATE);
    expect(await answerOf(IDS.TURN_PLAIN)).toEqual(PLAIN_ANSWER);
  });

  it('a failure right after the promotion\'s transaction undoes the conversion and the cleared answer', async () => {
    await anonymousMemory();
    // The App's user exists, so the first transaction the door opens is the promotion's.
    const { client, opened } = failingAfter(1);
    const e = await refusalOf(promote(client));
    expect(e.message).toBe('INJECTED: after the transaction callback');
    expect(opened()).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } })).isEncrypted).toBe(false);
    expect(await stateOf(IDS.ROOT)).toEqual(PLAIN_STATE);
    expect(await stateOf(IDS.TOMB)).toEqual(PLAIN_STATE);
    expect(await answerOf(IDS.TURN_PLAIN)).toEqual(PLAIN_ANSWER);
  });
});

// ── updateMemory ────────────────────────────────────────────────────────────────────────────────────────────────

describe('updateMemory: a visibility change is checked before and inside its transaction, and revokes inside it', () => {
  it('revokes the foreign link, stamped with the caller, and keeps the organization\'s own', async () => {
    await publicKnowledge();
    await narrow();
    expect(await visibilityOf()).toBe('ORGANIZATION');
    expect(await link(IDS.FOREIGN_LINK)).toMatchObject({ deletedBy: IDS.OWNER });
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).not.toBeNull();
    expect((await link(IDS.OWN_LINK)).deletedAt).toBeNull();
  });

  it('a change that keeps the memory PUBLIC revokes nothing', async () => {
    await publicKnowledge();
    await M.updateMemory(null, { ref: IDS.MEMORY, visibility: 'PUBLIC' }, ownerCtx());
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).toBeNull();
  });

  it('an update that names no visibility neither checks nor revokes', async () => {
    await publicKnowledge({ ownPublicAgent: true });
    await db.memory.update({ where: { id: IDS.MEMORY }, data: { visibility: 'ORGANIZATION' } });
    await M.updateMemory(null, { ref: IDS.MEMORY, name: 'renamed' }, ownerCtx());
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).toBeNull();
  });

  it('a failure right after the update\'s transaction undoes the revocation and the visibility', async () => {
    await publicKnowledge();
    const { client, opened } = failingAfter(1);
    const e = await refusalOf(narrow(client));
    expect(e.message).toBe('INJECTED: after the transaction callback');
    expect(opened()).toBe(1);
    expect(await visibilityOf()).toBe('PUBLIC');
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).toBeNull();
  });

  it('before the transaction: the refusal comes before the maxRevCount check, and no transaction opens', async () => {
    await publicKnowledge({ ownPublicAgent: true });
    const { client, opened } = failingAfter(99);
    const e = await refusalOf(narrow(client, { maxRevCount: 0 }));
    expect(e.message).toBe(OWN_PUBLIC_REFUSAL);
    expect(e.extensions).toEqual({ code: 'BAD_USER_INPUT' });
    expect(opened()).toBe(0);
    // With no such Agent the same call meets the maxRevCount check: the visibility check stood before it.
    await db.agentMemoryItem.delete({ where: { id: IDS.OWN_PUBLIC_LINK } });
    expect((await refusalOf(narrow(db, { maxRevCount: 0 }))).message).toBe('maxRevCount must be at least 1.');
  });

  it('inside the transaction: an Agent made PUBLIC after the first check refuses, and nothing is written', async () => {
    await publicKnowledge();
    // The check before the transaction finds no PUBLIC Agent of the organization; one appears before the transaction opens.
    let published = false;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return async (...args: unknown[]) => {
          if (!published) { published = true; await ownPublicAgentLinking(); }
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as PrismaClient;
    const e = await refusalOf(narrow(racing, { name: 'renamed-too' }));
    expect(published).toBe(true);
    expect(e.message).toBe(OWN_PUBLIC_REFUSAL);
    expect(e.extensions).toEqual({ code: 'BAD_USER_INPUT' });
    const row = await db.memory.findUniqueOrThrow({ where: { id: IDS.MEMORY } });
    expect([row.visibility, row.name]).toEqual(['PUBLIC', 'pub']);
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).toBeNull();
  });

  it('inside the transaction the check reads the row as written: a foreign PUBLIC Agent does not refuse, it is revoked', async () => {
    await publicKnowledge();
    expect((await db.agent.findUniqueOrThrow({ where: { id: IDS.FOREIGN_AGENT } })).visibility).toBe('PUBLIC');
    await narrow();
    expect((await link(IDS.FOREIGN_LINK)).deletedAt).not.toBeNull();
  });
});
