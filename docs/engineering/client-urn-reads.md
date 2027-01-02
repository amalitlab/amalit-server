# Reading a URN a client sent (#9440)

A URN that arrives as a GraphQL or MCP argument is **client text**. It reaches a lookup only through a parser of
`src/shared/lib/urn.ts`: `parseUrnInput`, `splitNodeUrn`, or `splitWholeNodeUrn` (`src/modules/core/lib/splitNodeUrnTolerant.ts`).
The parser maps the spelling (the scheme prefix, a former organization root, the legacy separators) in one place, and
refuses what is not a URN. Its result is clean.

## The three readers take a stored value only

`normalizeUrnForLookup`, `legacyMemoryUrnToCanonical` and `parseFor` are **stored-value-only**: give them a row's own
`urn`, a value the server minted, or a parser's output. They neither validate nor map a client's spelling, and they hand
back their input's scheme (`normalizeUrnForLookup('ama:node:o:m:a')` is `ama:node:o:m:a`), so a client's text read through
one is not checked. `src/shared/lib/urn.ts` says so next to `WRITES_NO_SCHEME`.

The same holds for a Prisma `where` keyed on `urn` or `legacyUrn`: its value is a parser's output, a stored value or a
minted one, never a client argument. A ref that misses on a raw read can fall through to another lookup, so this is an
authorization surface, not style.

## The guard

`src/shared/test/clientUrnRawRead9440.test.ts` (the analysis is in `clientUrnRawRead9440.ts` beside it) reads the source
and fails on a client value read raw: a `where` key `urn`/`legacyUrn`, or a call of one of the three readers. It follows a
client value inside one function (the second parameter of a GraphQL resolver, the first of an MCP tool handler, the ref of
a door helper). Every call or `new` with a client value in its receiver or arguments stays client-derived (`trim`,
`String(...)`, `new String(...)`, any helper) unless the callee is a parser, a wrapper of one (its body is read), a database
call or a test that answers a fact. A client value pushed or added into a local array or `Set` taints it. **It fails closed**
on a `where` with a computed key or an unreadable spread fed by a client value: write a plain `urn`/`legacyUrn` key. A
parser is the function its import names (#10042): `parseUrnInput` or `splitNodeUrn` imported from `shared/lib/urn`, or
`splitWholeNodeUrn` from `modules/core/lib/splitNodeUrnTolerant`, by a named import (an alias included) or a namespace
import. A local of a parser's name, or the name imported from any other module, is a helper, and its result is
client-derived.

- **There is no allowlist, and never an entry for a resolver.** A resolver that reads raw is fixed, not listed.
- **A new door** that takes a client's ref from its caller and reads it (a helper outside a resolver or a tool handler) is
  added to `DOOR_HELPERS` in `clientUrnRawRead9440.ts`, with its test; otherwise the guard cannot see into it.
- **Blind spots** (the header of `clientUrnRawRead9440.ts` lists them, and the test pins the named ones as they are): a
  helper that is not a door helper and receives a client's URN as a plain parameter; a URN column under another name; a
  lookup keyed on a part of a URN after a parser split it; raw SQL; a value stored in a field first. The review checklist
  (`hrn:node:hadronmemory.com:hadron-server:review`) covers them by hand. Also not seen:
  - **A resolver that is a named `const` or `function`**, referenced from the map, and a tool handler passed by name, are not
    sources; an inline wrapped resolver (`withAuth(async (p, args) => ...)`) is.
  - **Other names are matched by their text, in the whole file.** A `CLEAN_RESULT` name (`count`, `has`, ...) on any object
    (a database call or a test that answers a fact), a `PARSER_WRAPPERS` name and a `COMPOSED` name anywhere in its file
    read as clean. A parser is not (it is resolved through its import, above); a re-export of a parser from a third module is
    not followed, so a call through one is refused (it fails closed: import the parser from its own module).
  - **The client's own `where` object**, whole (`where: args`), as a const alias (`const w = args.where`) or as a
    destructured name (`const { where } = args`), is refused where it is the filter of a Prisma delegate call
    (`db.x.findMany({ where: w })`) and stays clean elsewhere (a NodeWhere predicate,
    `firstUndeclaredField(schema, t, { match, where })`). The delegate call is found through an `as` or `satisfies` on its
    argument, through a `const q = { where: w }` passed as the argument, and from a relation's `where` nested under
    `include`/`select` (#10042); `updateManyAndReturn` is one. Not found: an argument built by a helper, a `let` or a
    reassigned argument, and a delegate that is not called by its method name (`db.memory[op](...)`).
  - **The fail-closed channels follow an alias for every caller** (#10042 N1): a spread (`{ ...w }`) or an
    `AND`/`OR`/`NOT` fed by a const alias or a destructured name of the client's object is refused wherever it is, not only in
    a delegate call's `where`. That refuses more, on purpose; write plain keys.
  - **A relation filter fed by a client value** (`{ memory: args.rel }`) is **not** refused: a known hole (#10042). Its value
    may be an object with a URN key, but the guard reads syntax only and cannot tell it from a scalar (`{ id: args.id }`), so
    refusing it would refuse every plain key. The review checklist covers it by hand; the test pins it as unchanged.
  - **A collector that is not a bare local** (`acc.urns.push(args.urn)`, `splice`, `Object.assign`) and a filter built by a
    named callback (`args.urns.map(toFilter)`), `Array.from(args.urns, cb)` or `reduce` are not read; only an inline `map`.
  - **The index of an element access** (`args.urns[i]`) is not read apart from the array; a value put into a local by index
    (`us[0] = args.urn`) or by `Map.set` is not followed; only `.ts` files are read.
- **`hintInCurrentForm`** (`src/composition/mcp/runTools.ts`) maps a run-task hint by hand and is not a lookup: the
  hint is ranked as text against stored values after `matchRunTaskMemoryUrn` has read it through `parseUrnInput`. It
  keeps the whitespace around a hint that may also be a plain name (#8290 item 11); the guard does not read it.
