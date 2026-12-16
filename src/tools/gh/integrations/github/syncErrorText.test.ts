/**
 * #4731: a sync's stored and returned failure text names no host; an operator-facing refusal keeps its words.
 * #2808 (cor:api:260:01; coordinator ruling https://github.com/hadron-memory/hadron-server/issues/2808#issuecomment-7753777606):
 * only a TYPED sync refusal keeps its words. A plain Error, any class not on the list and a thrown non-Error are faults.
 */
import { describe, expect, it } from 'vitest';
import { INTERNAL_SYNC_FAILURE, infrastructureFaultText, syncFailureText } from './syncErrorText.js';
import * as syncErrorText from './syncErrorText.js';
import { GitCommandError } from './execGit.js';
import { GitSourceError } from '../../lib/gitSource.js';
import { InvalidNodeNameError } from '../localFs/loadGraphFromFs.js';
import { GitSyncEncryptedMemoryError, GitSyncTargetMovedError, GitSyncUnreadableFileError } from './syncGraphFromGithub.js';
import { GraphQLError } from 'graphql';
import { GitRefError } from '../../lib/gitRef.js';
import { EncryptedMemoryFenceError } from './mirrorCheckoutLock.js';
import { INVALID_ROOT_MEMORY_TEXT, InvalidNodeLocError, InvalidRootMemoryError } from '../localFs/loadNodeFromFs.js';

describe('#4731 syncFailureText', () => {
  it.each([
    ['a Node connect error', Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED', syscall: 'connect', errno: -111 }), `${INTERNAL_SYNC_FAILURE} (ECONNREFUSED)`],
    ['a Postgres error with a SQLSTATE', Object.assign(new Error('terminating connection on host db-7.internal'), { code: '57P01', severity: 'FATAL' }), `${INTERNAL_SYNC_FAILURE} (57P01)`],
    ['a Prisma-coded error', Object.assign(new Error("Can't reach database server at `db-7.internal:5432`"), { code: 'P1001' }), `${INTERNAL_SYNC_FAILURE} (P1001)`],
    ['a Prisma client error without a code', Object.assign(new Error('engine failed at host 10.0.0.5'), { name: 'PrismaClientInitializationError' }), INTERNAL_SYNC_FAILURE],
  ])('%s becomes fixed text plus its code', (_label, error, expected) => {
    expect(syncFailureText(error)).toBe(expected);
    expect(syncFailureText(error)).not.toMatch(/10\.0\.0\.5|db-7|internal:/);
  });

  it.each([
    // #2808: the source refusal is typed (GitSourceError), as validateMemorySource throws it; a plain Error no longer keeps its words.
    ['an operator-facing refusal', new GitSourceError('Invalid memory source: ext::whoami')],
    ['a git failure (fixed, credential-free text)', new GitCommandError(new Error('x'))],
  ])('%s keeps its own message', (_label, error) => {
    expect(infrastructureFaultText(error)).toBeNull();
    expect(syncFailureText(error)).toBe((error as Error).message);
  });

  it('a plain error with a short code that is not a SQLSTATE is not an infrastructure fault, and as a plain Error is fixed text (#2808)', () => {
    const error = Object.assign(new Error('odd'), { code: 'GIT_COMMAND_FAILED' });
    expect(infrastructureFaultText(error)).toBeNull();
    expect(syncFailureText(error)).toBe(INTERNAL_SYNC_FAILURE);
  });

  it('a non-object is not an infrastructure fault', () => {
    expect(infrastructureFaultText('boom')).toBeNull();
    expect(infrastructureFaultText(null)).toBeNull();
  });

  it('a thrown non-Error is a fault: fixed text, never undefined (#4731 BLIND F6, #2808)', () => {
    expect(syncFailureText('boom')).toBe(INTERNAL_SYNC_FAILURE);
    expect(syncFailureText(null)).toBe(INTERNAL_SYNC_FAILURE);
    expect(syncFailureText({ message: 'obj' })).toBe(INTERNAL_SYNC_FAILURE);
  });
});

describe('#2808 each class that reaches the sync catch, classified', () => {
  const refusal = (message: string) => new (syncErrorText as unknown as { GitSyncRefusalError: new (m: string) => Error }).GitSyncRefusalError(message);

  it.each([
    ['GitCommandError (fixed text)', () => new GitCommandError(new Error('fatal: https://x-access-token:t@github.com'))],
    ['GitSourceError (the memory\'s own source)', () => new GitSourceError('Invalid memory source "x"')],
    ['InvalidNodeNameError (a file of the repo)', () => new InvalidNodeNameError('a/b.md')],
    ['GitSyncUnreadableFileError (files of the repo)', () => new GitSyncUnreadableFileError([{ file: 'a/b.md' }] as never)],
    ['GitSyncEncryptedMemoryError (fixed text)', () => new GitSyncEncryptedMemoryError()],
    ['InvalidRootMemoryError (fixed text)', () => new InvalidRootMemoryError(INVALID_ROOT_MEMORY_TEXT.slugOccupiedByFile)],
    ['GitRefError (the memory\'s own readBranch)', () => new GitRefError('Invalid readBranch "a..b": a git branch name must not contain "..".')],
    ['EncryptedMemoryFenceError (fixed text)', () => new EncryptedMemoryFenceError()],
    ['GitSyncRefusalError (a refusal typed at its throw site)', () => refusal('Git root README must carry the existing live root id before migration; add its id to frontmatter.')],
  ])('%s keeps its own message', (_label, make) => {
    const error = make();
    expect(syncFailureText(error)).toBe(error.message);
  });

  it.each([
    ['a plain Error', () => new Error('could not open /srv/hadron/secret/key.pem')],
    ['GitSyncTargetMovedError (names another memory\'s id)', () => new GitSyncTargetMovedError('n1', 'm-other')],
    ['the boot-prompt guard (unreachable by design in a sync, so a fault if it fires)', () => new GraphQLError('BOOT_PROMPT_COMPILED_WRITE: a generic import cannot turn a compiled boot prompt into another node. A compiled boot prompt is written only by a compile.', { extensions: { code: 'BOOT_PROMPT_COMPILED_WRITE' } })],
    ['InvalidNodeLocError (its text can carry a checkout path)', () => new InvalidNodeLocError('Path does not derive a valid loc: x (/srv/graphs/org/repo/x)', undefined, '/srv/graphs/org/repo/x')],
    ['an unlisted Error subclass', () => new (class SomethingElse extends Error {})('detail /srv/x')],
  ])('%s is stored as fixed text', (_label, make) => {
    expect(syncFailureText(make())).toBe(INTERNAL_SYNC_FAILURE);
  });
});
