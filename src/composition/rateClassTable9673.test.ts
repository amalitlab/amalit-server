/**
 * amalit-server#9673 (follow-ups from #9618, which closed #9611): the rate class table's own checks, in memory.
 *
 * - F13: building a table refuses a `charged` block with no class.
 * - F14: each borderline row has a one-line rationale, and every rationale names a row of the table.
 * - F9: no Subscription root exists: the entrances charge Query and Mutation only, so one added fails here until it is classed.
 * - The wrapper leaves every root field the table does not charge as it was (the same function), and wraps every one it charges.
 * - F12: the guard that no MCP tool calls a charged field's resolver reads the source's syntax, so it sees a call through an
 *   alias, a destructured name and a bracket access, which the #9611 regex did not.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, Kind } from 'graphql';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { typeDefs } from './api/graphql/schema/typeDefs.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { BORDERLINE_RATIONALE, buildRateClassTable, RATE_CLASS_TABLE } from './rateClassTable.js';
import { withRootFieldClassCharge } from './rateClassCharge.js';

/** `src/`, from this file's own place (#9673: never the process's working directory). */
const SRC = fileURLToPath(new URL('..', import.meta.url));

describe('#9673 F13: building a table', () => {
  it('refuses a charged block with no class', () => {
    expect(() => buildRateClassTable([['charged', null, 'Mutation', ['probe']]])).toThrow(/charged Mutation block has no class/);
  });
  it('refuses a name given twice', () => {
    expect(() => buildRateClassTable([['own-check', 'WRITES', 'Query', ['a']], ['own-check', 'WRITES', 'Query', ['a']]])).toThrow(/Query\.a is named twice/);
  });
  it('gives a charged row its class and count-only, and any other row neither flag', () => {
    const t = buildRateClassTable([['charged', 'CREDENTIALS', 'MCP', ['x']], ['not-charged-yet', null, 'Query', ['y']]]);
    expect(t.get('MCP.amalit_x')).toEqual({ status: 'charged', fieldClass: 'CREDENTIALS', countOnly: true });
    expect(t.get('Query.y')).toEqual({ status: 'not-charged-yet', fieldClass: null });
  });
});

describe('#9673 F14: the borderline rows', () => {
  const SIX = ['Mutation.mintActionTickets', 'Mutation.createResumeClaim', 'Mutation.setMemorySourceToken', 'Mutation.registerHost',
    'Mutation.issueHostOperation', 'Query.assetDownloadUrl'];
  it('each of the six has one line, which starts with the class its row has', () => {
    for (const k of SIX) {
      const line = BORDERLINE_RATIONALE[k];
      expect(line, k).toMatch(/^[A-Z_]+: \S/);
      expect(line, k).not.toMatch(/\n/);
      expect(line!.split(':')[0], k).toBe(RATE_CLASS_TABLE.get(k)?.fieldClass);
    }
  });
  it('every rationale names a row of the table, has one line, and starts with the class its row has (#9781: any entry, not only the six)', () => {
    for (const k of SIX) expect(BORDERLINE_RATIONALE, k).toHaveProperty([k]);
    for (const [k, line] of Object.entries(BORDERLINE_RATIONALE)) {
      expect(RATE_CLASS_TABLE.has(k), k).toBe(true);
      expect(line, k).toMatch(/^[A-Z_]+: \S/);
      expect(line, k).not.toMatch(/\n/);
      expect(line.split(':')[0], k).toBe(RATE_CLASS_TABLE.get(k)?.fieldClass);
    }
  });
});

describe('#9673 F9: the Subscription root', () => {
  it('the schema has none, so no root field sits outside the two the entrances charge', () => {
    const roots = new Set<string>();
    for (const d of parse(typeDefs).definitions) {
      if (d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION) roots.add(d.name.value);
      if (d.kind === Kind.SCHEMA_DEFINITION || d.kind === Kind.SCHEMA_EXTENSION) for (const op of d.operationTypes ?? []) roots.add(`schema.${op.operation}`);
    }
    expect(roots.has('Subscription')).toBe(false);
    expect(roots.has('schema.subscription')).toBe(false);
    expect(Object.keys(resolvers)).not.toContain('Subscription');
  });
});

describe('#9673 the wrapper changes only the charged fields', () => {
  it('a root field the table does not charge is the same function; one it charges is wrapped', () => {
    const wrapped = withRootFieldClassCharge(resolvers) as unknown as Record<string, Record<string, unknown>>;
    let kept = 0;
    let charged = 0;
    for (const type of ['Query', 'Mutation'] as const) {
      const before = (resolvers as unknown as Record<string, Record<string, unknown>>)[type]!;
      for (const [name, field] of Object.entries(before)) {
        if (RATE_CLASS_TABLE.get(`${type}.${name}`)?.status === 'charged') { expect(wrapped[type]![name], name).not.toBe(field); charged += 1; }
        else { expect(wrapped[type]![name], name).toBe(field); kept += 1; }
      }
    }
    // The MCP rows are charged by the tool gate, not this wrapper (#9613 added the first ones).
    expect(charged).toBe([...RATE_CLASS_TABLE].filter(([k, r]) => r.status === 'charged' && !k.startsWith('MCP.')).length);
    expect(kept).toBeGreaterThan(0);
  });
});

/**
 * The charged field names an MCP source reaches through the resolver map, read from its syntax. A root map is an expression that
 * ends in `Query` or `Mutation` (`resolvers.Mutation`, `Mutation`, `(resolvers as X).Query`), a module's own map (`nodeMutations`,
 * `edgeQueries`), or a `const` bound to one. A name is
 * reached when it is read from a root map: `M.createAppKey`, `M['createAppKey']`, or `const { createAppKey } = M`.
 * A variable, a helper or a tool description that shares a field's name (`edges`, `globalSearch`) is not a read of the map.
 *
 * Its limits: a name built at run time (`'create' + 'AppKey'`), a map passed through a function (a parameter, a returned value)
 * or assigned after its declaration (`M = resolvers.Mutation`), a map held in an object (`{ m: resolvers.Mutation }.m`), and a
 * call made through a helper module outside an `mcp/` folder, are not seen (#9781: the known limit stays; the forms it does see
 * are pinned in the self-test below). None exists today; a tool reaches a field's resolver directly in its
 * own file.
 */
function chargedReads(fileName: string, text: string, charged: ReadonlySet<string>): Read[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const aliases = new Set<string>();
  const strip = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) ? strip(e.expression) : e;
  const isRootMap = (e: ts.Expression): boolean => {
    const x = strip(e);
    // A module's own map (`nodeMutations`, `edgeQueries`) is the resolver map's source, so it counts as one (#9614).
    if (ts.isIdentifier(x)) return x.text === 'Query' || x.text === 'Mutation' || /[a-z](Queries|Mutations)$/.test(x.text) || aliases.has(x.text);
    if (ts.isPropertyAccessExpression(x)) return x.name.text === 'Query' || x.name.text === 'Mutation';
    if (ts.isElementAccessExpression(x)) return ts.isStringLiteralLike(x.argumentExpression) && /^(Query|Mutation)$/.test(x.argumentExpression.text);
    return false;
  };
  const reads: Read[] = [];
  /** The registration a node sits inside: `server.tool('amalit_x', …)` or, switched off, `off('amalit_x', …)`. */
  const registrationOf = (node: ts.Node): { tool: string; off: boolean } | null => {
    if (!ts.isCallExpression(node)) return null;
    const off = ts.isIdentifier(node.expression) && node.expression.text === 'off';
    const on = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'tool';
    const first = node.arguments[0];
    return (off || on) && first && ts.isStringLiteralLike(first) && first.text.startsWith('amalit_') ? { tool: first.text, off } : null;
  };
  let inside: { tool: string; off: boolean } | null = null;
  const hit = (name: string): void => { reads.push({ name, tool: inside?.tool ?? null, off: inside?.off ?? false }); };
  const visit = (node: ts.Node): void => {
    const outer = inside;
    inside = registrationOf(node) ?? inside;
    if (ts.isVariableDeclaration(node) && node.initializer && isRootMap(node.initializer)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName ?? el.name;
          if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && charged.has(key.text)) hit(key.text);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && charged.has(node.name.text) && isRootMap(node.expression)) hit(node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && charged.has(node.argumentExpression.text)
      && isRootMap(node.expression)) hit(node.argumentExpression.text);
    ts.forEachChild(node, visit);
    inside = outer;
  };
  visit(source);
  return reads;
}

/** One read of a charged field, and the tool registration it sits inside (none: a helper). */
interface Read { name: string; tool: string | null; off: boolean }
const chargedNamesReached = (fileName: string, text: string, charged: ReadonlySet<string>): string[] =>
  [...new Set(chargedReads(fileName, text, charged).map((r) => r.name))].sort();

describe('#9673 F12: an MCP tool that reaches a charged field, by any spelling, is charged by its own row, in the spellings the scanner reads', () => {
  const charged = new Set([...RATE_CLASS_TABLE].filter(([k, r]) => r.status === 'charged' && !k.startsWith('MCP.')).map(([k]) => k.split('.')[1]!));
  function mcpSources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'generated') mcpSources(p, out); continue; }
      // The folder is judged on the path below `src/`, so a checkout that sits under a directory named `mcp` does not turn every file into one.
      if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && relative(SRC, p).split(sep).includes('mcp')) out.push(p);
    }
    return out;
  }

  it('the check can fail: an alias, a destructured name, a bracket access and a direct call are each seen; a comment and a description are not', () => {
    const seen = (src: string) => chargedNamesReached('probe.ts', src, new Set(['createAppKey']));
    expect(seen('const M = resolvers.Mutation; await M.createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen('const { createAppKey } = resolvers.Mutation; await createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen("await resolvers.Mutation['createAppKey'](_, a, ctx);")).toEqual(['createAppKey']);
    expect(seen('await resolvers.Mutation.createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen("// createAppKey is GraphQL only\nserver.registerTool('x', { description: 'see createAppKey' }, h);")).toEqual([]);
    expect(seen('const createAppKey = 1; const edges = { createAppKey }; await lib.createAppKey(a);')).toEqual([]);
  });

  it('the forms the scanner reads beyond those (#9781): a renamed destructured name, an alias of an alias, a cast map, a map held by let', () => {
    const seen = (src: string) => chargedNamesReached('probe.ts', src, new Set(['createAppKey']));
    expect(seen('const { createAppKey: make } = resolvers.Mutation; await make(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen("const { 'createAppKey': make } = resolvers.Mutation; await make(_, a, ctx);")).toEqual(['createAppKey']);
    expect(seen('const A = resolvers.Mutation; const B = A; await B.createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen('await (resolvers as unknown as R).Mutation.createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
    expect(seen('let M = resolvers.Mutation; await M.createAppKey(_, a, ctx);')).toEqual(['createAppKey']);
  });

  // #9868: the module-map pattern is `/[a-z](Queries|Mutations)$/`: a lower-case letter, then the word, then the end. A name that lacks the
  // letter (`Mutations`), has the word in the middle (`allMutationsDone`) or is not capitalised (`mutations`) is no module's map.
  it('a name that only looks like a module map is not one (#9868)', () => {
    const seen = (src: string) => chargedNamesReached('probe.ts', src, new Set(['createAppKey']));
    expect(seen('const M = nodeMutations; await M.createAppKey(_, a, ctx);')).toEqual(['createAppKey']); // control: the pattern's own shape
    expect(seen('const M = Mutations; await M.createAppKey(_, a, ctx);')).toEqual([]);
    expect(seen('const M = allMutationsDone; await M.createAppKey(_, a, ctx);')).toEqual([]);
    expect(seen('const M = mutations; await M.createAppKey(_, a, ctx);')).toEqual([]);
    // The pattern is case-sensitive: a lower-case word after a letter, or a shouted one, is no module's map either (a case-insensitive pattern would pass these).
    expect(seen('const M = nodemutations; await M.createAppKey(_, a, ctx);')).toEqual([]);
    expect(seen('const M = nodeMUTATIONS; await M.createAppKey(_, a, ctx);')).toEqual([]);
    expect(seen('await nodeMutationsList.createAppKey(_, a, ctx);')).toEqual([]);
  });

  it('the known limit, pinned so a change to it is deliberate (#9781): these forms are not seen', () => {
    const seen = (src: string) => chargedNamesReached('probe.ts', src, new Set(['createAppKey']));
    expect(seen("await resolvers.Mutation['create' + 'AppKey'](_, a, ctx);")).toEqual([]);
    expect(seen('const h = { m: resolvers.Mutation }; await h.m.createAppKey(_, a, ctx);')).toEqual([]);
    expect(seen('function call(M: R) { return M.createAppKey(_, a, ctx); } call(resolvers.Mutation);')).toEqual([]);
    expect(seen('let M; M = resolvers.Mutation; await M.createAppKey(_, a, ctx);')).toEqual([]);
  });

  // #9614: write tools call write resolvers, which the table charges. The raw map is never wrapped, so such a tool is charged
  // once, by its own row, or not at all.
  it('a tool that reads a charged field from the resolver map has a charged row of its own, or is switched off', () => {
    const files = mcpSources(SRC);
    expect(files.some((f) => f.endsWith(join('composition', 'mcp', 'server.ts')))).toBe(true);
    const reads = files.flatMap((f) => chargedReads(f, readFileSync(f, 'utf8'), charged).map((r) => ({ ...r, file: f.slice(SRC.length) })));
    expect(reads.length).toBeGreaterThan(20);
    const uncharged = reads.filter((r) => r.tool !== null && !r.off && RATE_CLASS_TABLE.get(`MCP.${r.tool}`)?.status !== 'charged');
    expect(uncharged.map((r) => `${r.tool}: ${r.name}`)).toEqual([]);
    // #9613: the two team-chat search fields are called by one tool, `amalit_team_chat_search`, which is switched off (`off(`
    // registers nothing). Turning it on needs a row of its own: the inventory test fails for a tool with none. The exception is the
    // span of that one call, not the file (#9781): a read of a charged field anywhere else in `teamChatTools.ts` is a hit.
    // #9631: `amalit_resume_session` calls `resumeSession` and is switched off the same way (#3082), so it gets the same span-only exception.
    const switchedOff = [
      { file: join(SRC, 'composition/mcp/teamChatTools.ts'), tool: 'amalit_team_chat_search', reaches: ['channelMessageSearch', 'teamChatSearch'] },
      { file: join(SRC, 'composition/mcp/resumeAndCastTools.ts'), tool: 'amalit_resume_session', reaches: ['resumeSession'] },
    ];
    for (const o of switchedOff) {
      const text = readFileSync(o.file, 'utf8');
      const span = offCallSpan(text, o.tool);
      expect(span, `the off() call of ${o.tool}`).not.toBeNull();
      expect(chargedNamesReached(o.file, text.slice(span!.start, span!.end), charged)).toEqual(o.reaches);
    }
    // Calls outside any registration are shared helpers. Each is behind charged tools (the node, edge and app-memory writes) or
    // behind switched-off ones (team chat: `channelMessages` and `worker` serve only the `off(` reads). A new name here needs the same reading.
    expect([...new Set(reads.filter((r) => r.tool === null).map((r) => `${r.file}: ${r.name}`))].sort()).toEqual([
      'composition/mcp/teamChatTools.ts: advanceChannelReadState',
      'composition/mcp/teamChatTools.ts: channelMessages',
      'composition/mcp/teamChatTools.ts: createChannelMessage',
      'composition/mcp/teamChatTools.ts: worker',
      'modules/core/mcp/edgeWriters.ts: edge',
      'modules/core/mcp/nodeWriteTools.ts: createNode',
      'modules/core/mcp/nodeWriteTools.ts: updateNode',
    ]);
  });
});

/** The text range of the call \`off('<tool>', ...)\` in a source, or null: the one place a switched-off tool is registered. */
function offCallSpan(text: string, tool: string): { start: number; end: number } | null {
  const source = ts.createSourceFile('probe.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: { start: number; end: number } | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'off'
      && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === tool) found = { start: node.getStart(source), end: node.getEnd() };
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
