/**
 * #8238 item 8.F1: `withScans` (deletionRecording.ts) changes a database default, so the name it puts in the statement is
 * quoted as an identifier, whatever the name is. `isTestDatabaseName` already refuses a name that is not plain; this is the
 * second line.
 */
import { describe, expect, it } from 'vitest';
import { scanSettingSql } from './deletionRecording.js';

describe('withScans statements quote the database name', () => {
  it('a plain name is double-quoted', () => {
    expect(scanSettingSql('hadron_test_rabc_p1_2', 'off', 'enable_seqscan')).toBe('ALTER DATABASE "hadron_test_rabc_p1_2" SET enable_seqscan = off');
    expect(scanSettingSql('hadron_test_rabc_p1_2', 'reset', 'enable_seqscan')).toBe('ALTER DATABASE "hadron_test_rabc_p1_2" RESET enable_seqscan');
  });

  it('a quote in a name is doubled, so it cannot end the identifier', () => {
    expect(scanSettingSql('hadron_test_x"; DROP DATABASE y; --', 'off', 'enable_seqscan'))
      .toBe('ALTER DATABASE "hadron_test_x""; DROP DATABASE y; --" SET enable_seqscan = off');
    expect(scanSettingSql('a"b', 'reset', 'enable_seqscan')).toBe('ALTER DATABASE "a""b" RESET enable_seqscan');
  });
});
