/**
 * The kinds of owner of a scope or a memory config template, as `core`'s doors ask for them (#6153; `core/needs.ts`,
 * "What can own a scope or a template").
 *
 * `core` answers the owners it keeps itself ({@link CORE_OWNER_WORDS}: an organization, a person, this server). A kind
 * a module above owns is registered in `core`'s slot `ownerKinds`, and the doors read it here by its word or by the
 * owner column it fills. A word or a column no kind claims answers undefined: a request that names it is refused as an
 * unknown kind, and a row found with such an owner answers nothing (no door reads, lists, manages or uses it).
 */
import { GraphQLError } from 'graphql';
import { coreNeeds, CONTEXT_COLUMN, type OwnerColumn, type OwnerKind } from '../needs.js';

/** The owner words `core` answers itself. No module above may claim one. */
export const CORE_OWNER_WORDS: readonly string[] = ['ORGANIZATION', 'USER', 'HADRON_SERVER'];

/**
 * Raised when two kinds claim one word or one column, when a kind claims a word `core` answers itself, or when a kind
 * that is not of the context column says it can be a context. Names what was claimed and both claimants.
 */
export class OwnerKindTakenError extends Error {
  readonly claimed: string;
  constructor(claimed: string, holder: string, claimant: string) {
    super(
      `The owner ${claimed} is claimed by "${holder}", so "${claimant}" is refused. A word and a column name one kind of ` +
        "owner; which kind answers is never decided by load order (core's slot ownerKinds, src/modules/core/needs.ts).",
    );
    this.name = 'OwnerKindTakenError';
    this.claimed = claimed;
  }
}

/**
 * Raised when a row's owner column is filled and no kind claims the column. The gates never hand such a row on, so
 * reaching this is a fault, never an answer.
 */
export class OwnerKindMissingError extends Error {
  readonly column: string;
  constructor(column: string) {
    super(`No owner kind claims the column "${column}" of this row (core's slot ownerKinds, src/modules/core/needs.ts).`);
    this.name = 'OwnerKindMissingError';
    this.column = column;
  }
}

/** Every kind the modules above registered, by word, in the order they were registered. Checks every claim. */
export function ownerKindsByWord(): ReadonlyMap<string, OwnerKind> {
  const fillers = coreNeeds.each('ownerKinds');
  const modules = coreNeeds.providers().ownerKinds;
  const words = new Map<string, string>(CORE_OWNER_WORDS.map((word) => [word, 'core']));
  const columns = new Map<string, string>();
  const kinds = new Map<string, OwnerKind>();
  fillers.forEach((filler, i) => {
    const module = modules[i]!;
    for (const kind of filler()) {
      const wordHolder = words.get(kind.word);
      if (wordHolder !== undefined) throw new OwnerKindTakenError(`word "${kind.word}"`, wordHolder, module);
      const columnHolder = columns.get(kind.column);
      if (columnHolder !== undefined) throw new OwnerKindTakenError(`column "${kind.column}"`, columnHolder, module);
      if (kind.context && kind.column !== CONTEXT_COLUMN) {
        throw new OwnerKindTakenError(`context column "${CONTEXT_COLUMN}"`, 'core', `${module}'s kind "${kind.word}"`);
      }
      words.set(kind.word, module);
      columns.set(kind.column, module);
      kinds.set(kind.word, kind);
    }
  });
  return kinds;
}

/** The kinds that fill the owner of a scope (with `scope`), in the order they were registered. */
export function scopeOwnerKinds(): OwnerKind[] {
  return [...ownerKindsByWord().values()].filter((k) => k.scope);
}

/** The kinds that fill the owner of a template (with `template`), in the order they were registered. */
export function templateOwnerKinds(): OwnerKind[] {
  return [...ownerKindsByWord().values()].filter((k) => k.template);
}

/** The kind registered for `column`, or undefined. */
export function ownerKindByColumn(column: OwnerColumn): OwnerKind | undefined {
  for (const kind of ownerKindsByWord().values()) if (kind.column === column) return kind;
  return undefined;
}

/** The kind registered under `word` that has `part`, or undefined (no such kind, or the kind lacks that part). */
export function ownerKindFor(word: string, part: 'scope' | 'template'): OwnerKind | undefined {
  const kind = ownerKindsByWord().get(word);
  return kind?.[part] ? kind : undefined;
}

/** The kind that can be a context (the one of {@link CONTEXT_COLUMN}, with `context`), or undefined. */
export function contextOwnerKind(): OwnerKind | undefined {
  const kind = ownerKindByColumn(CONTEXT_COLUMN);
  return kind?.context ? kind : undefined;
}

/** The refusal of an owner word no kind claims: the template doors' text, which echoes the word the caller sent. */
export function unknownOwnerType(word: unknown): GraphQLError {
  return new GraphQLError(`Unknown ownerType "${String(word)}".`, { extensions: { code: 'BAD_USER_INPUT', field: 'ownerType' } });
}

/** The refusal of a scope owner field whose kind is not registered. It names the field, never the value. */
export function unknownOwnerKind(field: string): GraphQLError {
  return new GraphQLError(`Unknown owner kind "${field}".`, { extensions: { code: 'BAD_USER_INPUT', field } });
}

type Part = 'scope' | 'template' | 'context';

/**
 * A kind whose word, column and parts are stated here and whose members are loaded on the call. A module above
 * registers its kinds this way, so registering them and the start check load no body; a member's call loads it. A
 * failed load is the call's rejection, and so is a loaded kind with another word or column, or without a part the
 * list states.
 */
export function ownerKindLoadedOnCall(
  word: string,
  column: OwnerColumn,
  parts: { readonly [P in Part]?: true },
  load: () => Promise<OwnerKind>,
): OwnerKind {
  const body = async (): Promise<OwnerKind> => {
    const kind = await load();
    if (kind.word !== word || kind.column !== column) {
      throw new Error(`The owner kind registered as "${word}" (${column}) loaded the body of "${kind.word}" (${kind.column}).`);
    }
    return kind;
  };
  const part = async <P extends Part>(p: P): Promise<NonNullable<OwnerKind[P]>> => {
    const loaded = (await body())[p];
    if (!loaded) throw new Error(`The owner kind "${word}" was registered with a ${p} part its body does not have.`);
    return loaded as NonNullable<OwnerKind[P]>;
  };
  return {
    word,
    column,
    resolve: async (ask) => (await body()).resolve(ask),
    urnOf: async (ask) => (await body()).urnOf(ask),
    ...(parts.scope
      ? {
          scope: {
            ownerForWrite: async (ask) => (await part('scope')).ownerForWrite(ask),
            manages: async (ask) => (await part('scope')).manages(ask),
            reads: async (ask) => (await part('scope')).reads(ask),
            readableWhere: async (ask) => (await part('scope')).readableWhere(ask),
            inOrganizationWhere: async (ask) => (await part('scope')).inOrganizationWhere(ask),
          },
        }
      : {}),
    ...(parts.template
      ? {
          template: {
            manages: async (ask) => (await part('template')).manages(ask),
            lockLive: async (ask) => (await part('template')).lockLive(ask),
            managedWhere: async (ask) => (await part('template')).managedWhere(ask),
          },
        }
      : {}),
    ...(parts.context
      ? {
          context: {
            of: async (ask) => (await part('context')).of(ask),
            listedMemories: async (ask) => (await part('context')).listedMemories(ask),
            organizationOf: async (ask) => (await part('context')).organizationOf(ask),
          },
        }
      : {}),
  };
}
