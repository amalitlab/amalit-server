/**
 * #10032 — a session may hold any well-formed family, and the platform says when it is not a known one.
 * "Known" is the classifier's own table (MODEL_FAMILIES, TOOL_FAMILIES), never a second list.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import {
  deriveFamily,
  familyNote,
  familyRosterLabel,
  isKnownFamily,
  KNOWN_FAMILIES,
  normalizeFamily,
} from './family.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';

describe('#10032 the known families are the classifier table', () => {
  it('KNOWN_FAMILIES is exactly what deriveFamily can produce (no second list, no kimi)', () => {
    const derived = new Set(
      [
        ...['glm-5', 'claude-opus-5', 'gpt-6', 'gemini-3'].map((llmModel) => deriveFamily({ llmModel })),
        ...['codex', 'codex-cli', 'gemini-cli'].map((tool) => deriveFamily({ tool })),
      ],
    );
    expect([...derived].sort()).toEqual([...KNOWN_FAMILIES]);
    expect([...KNOWN_FAMILIES]).toEqual(['claude', 'codex', 'gemini', 'glm']);
    expect(isKnownFamily('kimi')).toBe(false);
  });

  it('a known family is unmarked; a provider alias reads as its canonical family', () => {
    for (const f of KNOWN_FAMILIES) {
      expect(isKnownFamily(f)).toBe(true);
      expect(familyNote(f)).toBeNull();
      expect(familyRosterLabel(f)).toBe(f);
    }
    expect(isKnownFamily('Anthropic')).toBe(true);
    expect(isKnownFamily(' OpenAI ')).toBe(true);
    expect(familyNote('anthropic')).toBeNull();
  });

  it('an unknown well-formed family (a typo, or a deliberate custom one) is still legal, and is marked', () => {
    for (const f of ['claud', 'kimi', 'my-own.model_7']) {
      expect(normalizeFamily(f)).toBe(f);
      expect(isKnownFamily(f)).toBe(false);
      expect(familyRosterLabel(f)).toBe('custom');
      const note = familyNote(f);
      expect(note).toContain('not one the platform knows');
      for (const known of KNOWN_FAMILIES) expect(note).toContain(known);
    }
  });

  it('the roster label is the normalized family (an alias shows as its canonical family); a family named custom is still unknown', () => {
    expect(familyRosterLabel('Anthropic')).toBe('claude');
    expect(familyRosterLabel('openai')).toBe('codex');
    expect(isKnownFamily('custom')).toBe(false);
    expect(familyRosterLabel('custom')).toBe('custom');
  });

  it('a stored value that is no family token is not called a custom family: no note, and the label says custom', () => {
    expect(normalizeFamily('Has Space')).toBeNull();
    expect(familyNote('Has Space')).toBeNull();
    expect(familyRosterLabel('Has Space')).toBe('custom');
  });

  it('no family stays no family: not known, no note, no label', () => {
    for (const f of [null, undefined, '', '   ']) {
      expect(isKnownFamily(f)).toBe(false);
      expect(familyNote(f)).toBeNull();
      expect(familyRosterLabel(f)).toBeNull();
    }
  });

  it('the note is one constant text: it echoes no value, so it names no session', () => {
    expect(familyNote('claud')).toBe(familyNote('zzz-other'));
    expect(familyNote('claud')).not.toContain('claud ');
    expect(familyNote('zzz-other')).not.toContain('zzz');
  });

  it('normalizeFamily is unchanged: a malformed token is still null, aliases still map', () => {
    expect(normalizeFamily('Has Space')).toBeNull();
    expect(normalizeFamily('-lead')).toBeNull();
    expect(normalizeFamily('anthropic')).toBe('claude');
    expect(normalizeFamily('openai')).toBe('codex');
  });

  it('the SDL fields are additive: the old family fields keep their type, the new ones are new', () => {
    const schema = buildSchema(typeDefs);
    const session = schema.getType('Session') as import('graphql').GraphQLObjectType;
    expect(String(session.getFields().family.type)).toBe('String');
    expect(String(session.getFields().familyKnown.type)).toBe('Boolean!');
    expect(String(session.getFields().familyNote.type)).toBe('String');
    const roster = schema.getType('TeamRosterEntry') as import('graphql').GraphQLObjectType;
    expect(String(roster.getFields().family.type)).toBe('String');
    expect(String(roster.getFields().familyKnown.type)).toBe('Boolean!');
    expect(String(roster.getFields().familyLabel.type)).toBe('String');
  });
});
