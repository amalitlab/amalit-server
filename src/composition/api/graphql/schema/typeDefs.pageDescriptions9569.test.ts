import { describe, expect, it } from 'vitest';
import { parse, print } from 'graphql';
import type { ObjectTypeDefinitionNode } from 'graphql';
import { typeDefs } from './typeDefs.js';
import { PAGE_ARGS_TEXT } from '../../../../shared/api/graphql/schema/typeDefs.js';
import { PAGE_ARGS_DEFAULT, PAGE_ARGS_MAX, pageArgs } from '../../../../shared/api/graphql/pageBounds.js';

// #9569 (follow-ups of #9402): the eighteen `<field>Page` siblings state their size arguments once, in one shared sentence; they name
// no internal spec id or issue number; the lists that said "in its order" name the final tie-breaker; Session.eventsPage says how its
// default differs from events; and the page of Agent rows of an App is no longer named like the page of installs.

const PAGES: Array<[string, string]> = [
  ['Organization', 'membersPage'], ['Organization', 'memoriesPage'], ['Organization', 'subscriptionsPage'],
  ['Organization', 'agentsPage'], ['Organization', 'appsPage'], ['Organization', 'agentOrgGrantsPage'],
  ['App', 'membersPage'], ['App', 'appAgentsPage'], ['App', 'agentsPage'], ['App', 'attachedMemoriesPage'],
  ['Memory', 'sharesPage'], ['Memory', 'subscriptionsPage'],
  ['Agent', 'orgGrantsPage'], ['Agent', 'importsPage'], ['Agent', 'importedByPage'], ['Agent', 'appAgentsPage'], ['Agent', 'memoryItemsPage'],
  ['Session', 'eventsPage'],
];

const document = parse(typeDefs);
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The field's description, over every definition and extension of the type (Organization is declared in three parts). */
function fieldOf(type: string, field: string) {
  for (const n of document.definitions) {
    if ((n.kind === 'ObjectTypeDefinition' || n.kind === 'ObjectTypeExtension') && n.name.value === type) {
      const f = (n as ObjectTypeDefinitionNode).fields?.find((x) => x.name.value === field);
      if (f) return f;
    }
  }
  throw new Error(`Missing field ${type}.${field}`);
}
const description = (type: string, field: string) => norm(fieldOf(type, field).description?.value ?? '');
const typeNames = () => new Set(document.definitions.flatMap((n) => ('name' in n && n.name ? [n.name.value] : [])));

describe('#9569 the eighteen Page descriptions', () => {
  it('there are eighteen, and each carries the one shared sentence about limit and offset', () => {
    expect(PAGES).toHaveLength(18);
    for (const [type, field] of PAGES) expect(description(type, field), `${type}.${field}`).toContain(norm(PAGE_ARGS_TEXT));
  });

  it('the shared sentence states the default, the count-only and negative cases, the cap, and the null and negative offset', () => {
    const text = norm(PAGE_ARGS_TEXT);
    expect(text).toContain(`limit defaults to ${PAGE_ARGS_DEFAULT}`);
    expect(text).toMatch(/null/);
    expect(text).toMatch(/negative limit/);
    expect(text).toContain(`over ${PAGE_ARGS_MAX} is served as ${PAGE_ARGS_MAX}`);
    expect(text).toMatch(/negative offset is 0/);
  });

  it('what the sentence says is what the page bounds do', () => {
    expect(pageArgs({}).take).toBe(PAGE_ARGS_DEFAULT);
    expect(pageArgs({ limit: null }).take).toBe(PAGE_ARGS_DEFAULT);
    expect(pageArgs({ limit: -5 }).take).toBe(0);
    expect(pageArgs({ limit: 0 }).take).toBe(0);
    expect(pageArgs({ limit: 1000 }).take).toBe(PAGE_ARGS_MAX);
    expect(pageArgs({ offset: null }).skip).toBe(0);
    expect(pageArgs({ offset: -3 }).skip).toBe(0);
  });

  it('none names an internal spec identifier or an issue number', () => {
    for (const [type, field] of PAGES) {
      const text = description(type, field);
      expect(text, `${type}.${field}`).not.toMatch(/hrn:node:/);
      expect(text, `${type}.${field}`).not.toMatch(/#\d{3,}/);
    }
  });

  it('the lists that said "in its order" name the order, down to the last tie-breaker', () => {
    expect(description('App', 'membersPage')).toMatch(/createdAt, then user id/);
    expect(description('App', 'appAgentsPage')).toMatch(/install's createdAt, then Agent id/);
    expect(description('App', 'agentsPage')).toMatch(/install's createdAt, then Agent id/);
    expect(description('Agent', 'importsPage')).toMatch(/position/);
    expect(description('Agent', 'importsPage')).toMatch(/unique/);
  });

  it('Session.eventsPage says its default is 20 where events returns 50, and tells a migrating client to pass limit', () => {
    const text = description('Session', 'eventsPage');
    expect(text).toMatch(/events returns 50/);
    expect(text).toMatch(/pass limit/);
  });
});

describe('#9569 item 3: the page of an App\'s Agents is named for its items', () => {
  it('App.agentsPage returns the new name; the old name is gone and not given to anything else', () => {
    expect(fieldOf('App', 'agentsPage').type.kind === 'NamedType' ? (fieldOf('App', 'agentsPage').type as { name: { value: string } }).name.value : '').toBe('AppInstalledAgentsPage');
    const names = typeNames();
    expect(names.has('AppInstalledAgentsPage')).toBe(true);
    expect(names.has('AppAgentsPage'), 'the old name is never reused').toBe(false);
  });

  it('the other two names keep their names, and each description states its item type', () => {
    expect(typeNames().has('AppAppAgentsPage')).toBe(true);
    expect(typeNames().has('AgentAppAgentsPage')).toBe(true);
    expect(description('App', 'appAgentsPage')).toMatch(/\bAppAgent\b/);
    expect(description('Agent', 'appAgentsPage')).toMatch(/\bAppAgent\b/);
  });

  it('the three fields keep their arguments (names and types), their result type and their nullability', () => {
    const shape = (type: string, field: string) => {
      const f = fieldOf(type, field);
      return { args: f.arguments?.map((a) => `${a.name.value}: ${print(a.type)}`), result: print(f.type) };
    };
    expect(shape('App', 'agentsPage')).toEqual({ args: ['limit: Int', 'offset: Int'], result: 'AppInstalledAgentsPage' });
    expect(shape('App', 'appAgentsPage')).toEqual({ args: ['limit: Int', 'offset: Int'], result: 'AppAppAgentsPage' });
    expect(shape('Agent', 'appAgentsPage')).toEqual({ args: ['limit: Int', 'offset: Int'], result: 'AgentAppAgentsPage!' });
  });

  it('the new type has the envelope of its siblings: items of Agent, total, hasMore', () => {
    const def = document.definitions.find((n) => n.kind === 'ObjectTypeDefinition' && n.name.value === 'AppInstalledAgentsPage') as ObjectTypeDefinitionNode;
    expect(def.fields?.map((f) => `${f.name.value}: ${print(f.type)}`)).toEqual(['items: [Agent!]!', 'total: Int!', 'hasMore: Boolean!']);
  });
});
