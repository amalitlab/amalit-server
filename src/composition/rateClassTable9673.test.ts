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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, Kind } from 'graphql';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { typeDefs } from './api/graphql/schema/typeDefs.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { BORDERLINE_RATIONALE, buildRateClassTable, RATE_CLASS_TABLE } from './rateClassTable.js';
import { withRootFieldClassCharge } from './rateClassCharge.js';

/** `src/`, from this file's own place (#9673, blind F11: never the process's working directory). */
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
  it('every rationale names a row of the table', () => {
    for (const k of Object.keys(BORDERLINE_RATIONALE)) expect(RATE_CLASS_TABLE.has(k), k).toBe(true);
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
    expect(charged).toBe([...RATE_CLASS_TABLE.values()].filter((r) => r.status === 'charged').length);
    expect(kept).toBeGreaterThan(0);
  });
});

/**
 * The charged field names an MCP source reaches, read from its syntax: an identifier or property name equal to one (`M.createAppKey`,
 * `const { createAppKey } = …`, `resolvers.Mutation.createAppKey`), or a string literal equal to one (`resolvers.Mutation['createAppKey']`).
 * Comments and longer strings (a tool description that mentions a field) are not read.
 *
 * Its limits: a name built at run time (`'create' + 'AppKey'`), and a call made through a helper module outside an `mcp/` folder,
 * are not seen. Neither exists today; a tool reaches a field's resolver directly in its own file.
 */
function chargedNamesReached(fileName: string, text: string, charged: ReadonlySet<string>): string[] {
  const hits = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && charged.has(node.text)) hits.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return [...hits].sort();
}

describe('#9673 F12: no MCP tool reaches a charged field, by any spelling', () => {
  const charged = new Set([...RATE_CLASS_TABLE].filter(([k, r]) => r.status === 'charged' && !k.startsWith('MCP.')).map(([k]) => k.split('.')[1]!));
  function mcpSources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'generated') mcpSources(p, out); continue; }
      if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && /(^|\/)mcp(\/|$)/.test(p)) out.push(p);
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
  });

  it('no MCP source names a field the table charges', () => {
    const files = mcpSources(SRC);
    expect(files.some((f) => f.endsWith(join('composition', 'mcp', 'server.ts')))).toBe(true);
    const hits = files.flatMap((f) => chargedNamesReached(f, readFileSync(f, 'utf8'), charged).map((n) => `${f.slice(SRC.length)}: ${n}`));
    expect(hits).toEqual([]);
  });
});
